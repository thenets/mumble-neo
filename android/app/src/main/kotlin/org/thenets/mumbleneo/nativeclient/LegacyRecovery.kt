package org.thenets.mumbleneo.nativeclient

import android.app.Activity
import android.app.AlertDialog
import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import libneo.v1.Libneo
import neo.v1.Neo
import org.json.JSONObject
import org.json.JSONTokener
import org.thenets.mumbleneo.core.Address
import org.thenets.mumbleneo.core.Trust
import java.io.ByteArrayInputStream
import java.util.Base64
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit

/** One user-confirmed account recovery in the old WebView profile. Call from the main thread. */
class LegacyRecovery(
    private val activity: Activity,
    address: String,
    private val pin: String?,
    private val onCode: (code: String, expectedUserId: Int, name: String) -> Unit,
    private val onFailure: (String) -> Unit,
    private val password: String = "",
    private val tokens: List<String> = emptyList(),
) : AutoCloseable {
    private val address = Address.normalize(address)
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor {
        Thread(it, "Neo account recovery").apply { isDaemon = true }
    }
    private val timeout = Runnable { fail("Account recovery timed out.") }
    private var dialog: AlertDialog? = null
    private var webView: WebView? = null
    private var signing: CompletableFuture<ByteArray>? = null
    private var started = false
    private var closed = false
    private var spkiFingerprint = ""
    private var reading = false
    private var ownRecord: Neo.UserState? = null
    private var syncSession = 0
    private var accountConfirmed = false
    private var linkRequest = 0L
    // Accessed only on worker.
    private var core: NativeCore? = null

    fun start() {
        if (started || closed) return
        started = true
        val server = address ?: return fail("Enter a valid server address to recover its account.")
        if (pin != null && !Trust.isFingerprint(pin)) return fail("The saved server certificate pin is invalid.")
        showProgress("Looking for your previous account on $server.")
        main.postDelayed(timeout, 60_000)
        try {
            val view = WebView(activity)
            webView = view
            // Chromium can suspend IndexedDB in detached WebViews. Keep a non-interactive
            // window for the duration of the two signing callbacks.
            view.importantForAccessibility = android.view.View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            view.isFocusable = false
            view.alpha = 0f
            activity.addContentView(view, android.view.ViewGroup.LayoutParams(1, 1))
            view.settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                blockNetworkLoads = true
                blockNetworkImage = true
                allowFileAccess = false
                allowContentAccess = false
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(false)
                mediaPlaybackRequiresUserGesture = true
            }
            view.setDownloadListener { _, _, _, _, _ -> }
            view.webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) = request.deny()
            }
            val page = Address.pageOf(server) + "neo-recovery-" + java.util.UUID.randomUUID()
            view.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
                    if (request.isForMainFrame && request.url.toString() == page) {
                        WebResourceResponse("text/html", "UTF-8", ByteArrayInputStream(recoveryPage.toByteArray()))
                    } else WebResourceResponse(
                        "text/plain", "utf-8", 403, "Blocked", emptyMap(),
                        ByteArrayInputStream(byteArrayOf()),
                    )

                override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                    if (!Address.sameOrigin(url, server)) fail("The previous account page left its server origin.")
                }

                override fun onPageFinished(view: WebView, url: String) {
                    if (closed || !Address.sameOrigin(url, server)) return
                    // Only run the app-owned script in the local document. A Chromium
                    // network error page can also trigger onPageFinished with this URL.
                    if (reading) return
                    reading = true
                    view.evaluateJavascript(recoveryScript) { loaded ->
                        if (!closed && loaded != "true") fail(when (loaded) {
                            "false" -> "WebView did not show the local account page."
                            else -> "WebView could not run the local account script."
                        })
                    }
                    poll(view, "window.recoveryIdentity", 20_000) { status ->
                        if (spkiFingerprint.isNotEmpty()) return@poll
                        val spki = decode(status, 91)
                        if (spki == null) fail(when (status) {
                            null -> "The old account store did not respond. Try again."
                            "insecure" -> "WebView could not open a secure local account page."
                            "unavailable" -> "WebView cannot access this account store."
                            "denied" -> "WebView could not read the old account store."
                            "invalid" -> "The stored key format is unsupported. Use a code from another device."
                            else -> "No previous account key was found. Use a code from another device or ask your server operator."
                        })
                        else authenticate(server, spki)
                    }
                }

                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    fail("The previous account page closed unexpectedly.")
                    return true
                }
            }
            view.loadUrl(page)
        } catch (_: Exception) {
            fail("Could not open the previous account profile.")
        }
    }

    private fun authenticate(server: String, spki: ByteArray) {
        val identity = Identity.fromSigner(spki, ::sign)
        spkiFingerprint = identity.fingerprint
        showProgress("Checking your previous account on $server.")
        val options = Libneo.ConnectOptions.newBuilder()
            .setAddress(server)
            .setUsername("Account recovery")
            .setPassword(password)
            .addAllTokens(tokens)
            .setE2Ee(true)
            .apply { if (pin != null) addPinnedCertSha256(pin.pinBytes()) }
            .build()
        worker.execute {
            try {
                val client = NativeCore(activity.applicationContext, identity, object : NativeCore.Listener {
                    override fun onEvent(kind: Int, data: ByteArray) {
                        // Order a fast link reply after the worker publishes its request ID.
                        try {
                            worker.execute { main.post { event(kind, data) } }
                        } catch (_: RejectedExecutionException) {
                            // Recovery closed while this event was in flight.
                        }
                    }
                }, cameraEnabled = false)
                core = client
                val result = client.connect(options.toByteArray())
                if (result != 0) main.post { fail("Could not sign in with the previous account.") }
            } catch (_: Exception) {
                main.post { fail("Could not open the account recovery connection.") }
            }
        }
    }

    private fun event(kind: Int, data: ByteArray) {
        if (closed) return
        try {
            when (kind) {
                Libneo.EventKind.EVENT_KIND_STATUS_VALUE -> {
                    val status = Libneo.Status.parseFrom(data)
                    when (status.phase) {
                        Libneo.Phase.PHASE_CONNECTED -> confirmAccount(status.session)
                        Libneo.Phase.PHASE_FAILED -> fail(when {
                            status.hasUntrustedCert() && status.untrustedCert.pinMismatch ->
                                "The server certificate changed. Recovery stopped."
                            status.hasUntrustedCert() ->
                                "This server's certificate has no saved trust. Verify the server and retry recovery."
                            status.errorCode == "wrong-password" -> "Enter the server password and retry recovery."
                            else -> "Could not sign in with the previous account."
                        })
                        else -> Unit
                    }
                }
                Libneo.EventKind.EVENT_KIND_SERVER_MESSAGE_VALUE -> {
                    val message = Neo.ServerMessage.parseFrom(data)
                    when (message.msgCase) {
                        Neo.ServerMessage.MsgCase.USER_STATE -> {
                            val user = message.userState
                            if (user.hasFingerprint() && user.fingerprint == spkiFingerprint) ownRecord = user
                        }
                        Neo.ServerMessage.MsgCase.SERVER_SYNC -> syncSession = message.serverSync.session
                        Neo.ServerMessage.MsgCase.KEY_LINK_CODE -> {
                            if (linkRequest > 0 && message.req.toLong() == linkRequest) receiveCode(message.keyLinkCode)
                        }
                        Neo.ServerMessage.MsgCase.RESULT -> {
                            if (linkRequest > 0 && message.req.toLong() == linkRequest) {
                                fail("The server refused to create a link code.")
                            }
                        }
                        else -> Unit
                    }
                }
            }
        } catch (_: Exception) {
            fail("The server sent an invalid account recovery response.")
        }
    }

    private fun confirmAccount(session: Int) {
        val found = ownRecord
        if (found == null || session == 0 || session != syncSession ||
            found.session != session || found.userId == 0 || found.name.isBlank()
        ) {
            fail("This previous key has no registered account on this server.")
            return
        }
        main.removeCallbacks(timeout)
        showDialog(
            "Link previous account?",
            "Link ${found.name} on $address to this installation? The native app will use a new device fingerprint.",
            "Link account",
            ::requestLink,
        )
    }

    private fun requestLink() {
        accountConfirmed = true
        showProgress("Linking your previous account.")
        main.postDelayed(timeout, 10_000)
        val request = Neo.ClientMessage.newBuilder().setKeyLinkCreate(Neo.KeyLinkCreate.getDefaultInstance()).build()
        worker.execute {
            val id = core?.send(request.toByteArray()) ?: -1
            main.post {
                linkRequest = id
                if (id <= 0) fail("Could not request a link code.")
            }
        }
    }

    private fun receiveCode(result: Neo.KeyLinkCode) {
        val account = ownRecord
        if (!accountConfirmed || account == null || result.code.isBlank() ||
            result.expiresUnix <= System.currentTimeMillis() / 1000L
        ) {
            fail("The server returned an invalid account link code.")
            return
        }
        linkRequest = 0
        worker.execute {
            core?.disconnect()
            main.post {
                if (!closed) {
                    close()
                    onCode(result.code, account.userId, account.name)
                }
            }
        }
    }

    private fun sign(message: ByteArray): ByteArray {
        require(message.size <= 4096)
        val future = CompletableFuture<ByteArray>()
        val encoded = JSONObject.quote(Base64.getEncoder().encodeToString(message))
        main.post {
            val view = webView
            if (closed || view == null) {
                future.completeExceptionally(IllegalStateException("No previous account page"))
            } else {
                signing = future
                view.evaluateJavascript("window.recoverySign($encoded)") {
                    poll(view, "window.recoverySignature", 3_000) { value ->
                        signing = null
                        val signature = decode(value, 64)
                        if (signature == null) {
                            future.completeExceptionally(IllegalStateException("Previous account key could not sign"))
                        } else {
                            future.complete(signature)
                        }
                    }
                }
            }
        }
        return future.get(4, TimeUnit.SECONDS)
    }

    private fun poll(view: WebView, expression: String, timeoutMs: Long, done: (String?) -> Unit) {
        val deadline = SystemClock.uptimeMillis() + timeoutMs
        fun check() {
            if (closed || webView !== view) return
            view.evaluateJavascript(expression) { json ->
                if (closed || webView !== view) return@evaluateJavascript
                val value = runCatching { JSONTokener(json).nextValue() as? String }.getOrNull()
                when {
                    value != null -> done(value)
                    SystemClock.uptimeMillis() >= deadline -> done(null)
                    else -> main.postDelayed({ check() }, 30)
                }
            }
        }
        check()
    }

    private fun decode(value: String?, length: Int): ByteArray? {
        if (value == null || value.length != (length + 2) / 3 * 4) return null
        return runCatching { Base64.getDecoder().decode(value) }.getOrNull()?.takeIf { it.size == length }
    }

    private fun showProgress(message: String) = showDialog("Recover previous account", message)

    private fun showDialog(title: String, message: String, action: String? = null, onAction: () -> Unit = {}) {
        dialog?.dismiss()
        dialog = AlertDialog.Builder(activity)
            .setTitle(title)
            .setMessage(message)
            .setNegativeButton("Cancel") { _, _ -> fail("Account recovery cancelled.") }
            .setOnCancelListener { fail("Account recovery cancelled.") }
            .apply {
                if (action != null) setPositiveButton(action) { _, _ -> onAction() }
            }
            .show()
    }

    private fun fail(message: String) {
        if (closed) return
        close()
        onFailure(message)
    }

    override fun close() {
        if (closed) return
        closed = true
        main.removeCallbacks(timeout)
        signing?.completeExceptionally(IllegalStateException("Account recovery closed"))
        signing = null
        dialog?.dismiss()
        dialog = null
        (webView?.parent as? android.view.ViewGroup)?.removeView(webView)
        webView?.destroy()
        webView = null
        worker.execute {
            core?.close()
            core = null
        }
        worker.shutdown()
    }

    private companion object {
        val recoveryPage = """
            <!doctype html><html><head><meta charset="utf-8">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'">
            </head><body id="neo-local-recovery"></body></html>
        """.trimIndent()
        val recoveryScript = """
            (() => {
              'use strict';
              if (document.body?.id !== 'neo-local-recovery') return false;
              let key;
              const encode = bytes => btoa(String.fromCharCode(...bytes));
              if (isSecureContext && window.crypto?.subtle && window.indexedDB) {
                const open = indexedDB.open('mumble-neo');
                open.onupgradeneeded = () => open.transaction.abort();
                open.onerror = () => { window.recoveryIdentity = open.error?.name === 'AbortError' ? '' : 'denied'; };
                open.onsuccess = () => {
                  const db = open.result;
                  if (!db.objectStoreNames.contains('identity')) {
                    db.close();
                    window.recoveryIdentity = '';
                    return;
                  }
                  const tx = db.transaction('identity', 'readonly');
                  const get = tx.objectStore('identity').get('default');
                  tx.oncomplete = tx.onabort = () => db.close();
                  get.onerror = () => { window.recoveryIdentity = 'denied'; };
                  get.onsuccess = () => {
                    const stored = get.result;
                    if (stored?.privateKey?.type === 'private' && stored.privateKey.extractable === false &&
                        stored.privateKey.algorithm?.name === 'ECDSA' && stored.privateKey.algorithm?.namedCurve === 'P-256' &&
                        stored.spki instanceof Uint8Array && stored.spki.length === 91) {
                      key = stored.privateKey;
                      window.recoveryIdentity = encode(stored.spki);
                    } else {
                      window.recoveryIdentity = stored ? 'invalid' : '';
                    }
                  };
                };
              } else {
                window.recoveryIdentity = isSecureContext ? 'unavailable' : 'insecure';
              }
              window.recoverySign = async encoded => {
                window.recoverySignature = null;
                try {
                  const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
                  const signature = await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, key, bytes);
                  window.recoverySignature = encode(new Uint8Array(signature));
                } catch (_) {
                  window.recoverySignature = '';
                }
              };
              return true;
            })()
        """.trimIndent()
    }
}
