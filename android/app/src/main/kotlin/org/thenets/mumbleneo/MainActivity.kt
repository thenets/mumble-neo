package org.thenets.mumbleneo

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.provider.MediaStore
import android.text.format.DateUtils
import android.util.Log
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.inputmethod.EditorInfo
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedDispatcher
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.thenets.mumbleneo.core.Address
import org.thenets.mumbleneo.core.Bridge
import org.thenets.mumbleneo.core.BridgeScript
import org.thenets.mumbleneo.core.FileAccept
import org.thenets.mumbleneo.core.MediaAccess
import org.thenets.mumbleneo.core.Trust
import org.thenets.mumbleneo.core.VoiceNotice
import org.thenets.mumbleneo.core.VoiceSession
import java.util.concurrent.Executors

/**
 * The whole app: one activity that shows either the server picker (native
 * views) or the chosen server's own web client in a WebView. Like the
 * Tauri desktop app (desktop-tauri/src/main.rs) it bundles no web client: it loads
 * https://<server>/, so the UI is the one that server serves.
 *
 * What it adds to the page, and the walls around it:
 *   - trust on first use for a self-signed page certificate (onReceivedSslError, core/Trust.kt);
 *   - window.neoDesktop on the chosen origin only (core/BridgeScript.kt, core/Bridge.kt);
 *   - the foreground service that keeps a call alive in the background (VoiceService, core/VoiceSession.kt);
 *   - the microphone, file picking and saving files, for the chosen origin only;
 *   - top-level navigation only within the chosen origin; other links go to the system browser; no popups;
 *   - self-update from dist.thenets.org (Updater, core/Update*.kt), never cutting a call.
 */
class MainActivity : Activity() {
    private data class Notice(val error: Boolean, val text: String)

    private lateinit var store: ConfigStore
    private lateinit var root: FrameLayout
    private lateinit var picker: View
    private lateinit var web: WebView
    private lateinit var updater: Updater
    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()

    /** The chosen server's address; null while the picker shows. */
    private var chosen: String? = null
    private var notice: Notice? = null
    private var touched = false
    private var clearHistory = false
    private var askedNotifications = false

    private var script: ScriptHandler? = null
    private var listening = false

    // The page's microphone and camera asks: our origin only, after Android's own permission.
    private val media = MediaAccess(
        object : MediaAccess.Effects<PermissionRequest> {
            override fun resources(r: PermissionRequest) = r.resources.toList()
            override fun ours(r: PermissionRequest) = chosen != null && Address.addressOfUrl(r.origin.toString()) == chosen
            override fun held(permission: String) = checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
            override fun ask(permissions: List<String>) = requestPermissions(permissions.toTypedArray(), REQ_MEDIA)
            override fun grant(r: PermissionRequest, resources: List<String>) = r.grant(resources.toTypedArray())
            override fun deny(r: PermissionRequest) {
                Log.i(TAG, "permission refused: ${r.resources.joinToString()} for ${r.origin}")
                r.deny()
            }
        },
    )
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var fullscreen: View? = null
    private var fullscreenCallback: WebChromeClient.CustomViewCallback? = null

    // Trust on first use: one question per address and certificate at a time.
    private var asking: String? = null
    private var askDialog: AlertDialog? = null
    private val askWaiting = mutableListOf<SslErrorHandler>()
    private val deferred = mutableListOf<Triple<SslErrorHandler, String, String>>()
    private val vouches = mutableMapOf<String, Boolean>()
    private val vouching = mutableMapOf<String, MutableList<SslErrorHandler>>()
    private val warned = mutableSetOf<String>()

    private val voice = VoiceSession(
        scheduler = { delay, run ->
            val r = Runnable(run)
            main.postDelayed(r, delay)
            VoiceSession.Cancel { main.removeCallbacks(r) }
        },
        effects = object : VoiceSession.Effects {
            override fun start(notice: VoiceNotice) {
                VoiceService.start(this@MainActivity, notice)
            }

            override fun update(notice: VoiceNotice) = VoiceService.update(this@MainActivity, notice)
            override fun stop() {
                VoiceService.stop(this@MainActivity)
                // A held update waits for the call to end; not from inside VoiceSession.
                main.post { if (!isDestroyed) updater.sessionEnded() }
            }
        },
    )

    // --- lifecycle -------------------------------------------------------------------

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = ConfigStore(this)
        VoiceService.ensureChannel(this)
        updater = Updater(this, busy = { voice.isRunning }, server = { chosen }, changed = { renderUpdates() }, launch = intent)
        root = FrameLayout(this)
        setContentView(root)
        edgeToEdge()
        picker = layoutInflater.inflate(R.layout.picker, root, false)
        root.addView(picker)
        createWebView()
        setUpPicker()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { back() }
        }

        val first = deepLink(intent) ?: store.config.last
        if (first != null) openServer(first) else showPicker(null)
        if (intent?.action == Intent.ACTION_APPLICATION_PREFERENCES) updater.showSettings()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        deepLink(intent)?.let { openServer(it) }
        if (intent.action == Intent.ACTION_APPLICATION_PREFERENCES) updater.showSettings()
    }

    override fun onPause() {
        super.onPause()
        // A call keeps running with the app in the background: only an idle
        // page is paused (WebView.onPause never pauses JavaScript, and
        // pauseTimers, which would, is never called).
        if (!voice.isRunning) web.onPause()
        updater.paused()
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
        updater.resumed()
    }

    // The camera is foreground-only: once the app is no longer visible (not on
    // onPause, which Android's own permission dialog and split screen also
    // cause) the page turns it off, as if its button were pressed. Voice goes
    // on. Android would cut a background app's camera anyway; this ends it
    // cleanly, with the page's button off.
    override fun onStop() {
        super.onStop()
        if (chosen != null && !isChangingConfigurations) web.evaluateJavascript(BridgeScript.BACKGROUND, null)
    }

    override fun onDestroy() {
        updater.destroy()
        voice.end()
        removeBridge()
        askDialog?.dismiss()
        main.removeCallbacksAndMessages(null)
        io.shutdown()
        root.removeView(web)
        web.destroy()
        super.onDestroy()
    }

    // Android 13+ delivers Back to the OnBackInvokedDispatcher callback
    // (onCreate); before that it is the key.
    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (keyCode == KeyEvent.KEYCODE_BACK && Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            back()
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    private fun back() {
        if (fullscreen != null) {
            fullscreenCallback?.onCustomViewHidden()
            hideFullscreen()
            return
        }
        if (chosen == null) {
            finish()
            return
        }
        val list = web.copyBackForwardList()
        val prev = if (list.currentIndex > 0) list.getItemAtIndex(list.currentIndex - 1) else null
        if (web.canGoBack() && prev != null && Address.sameOrigin(prev.url, chosen)) {
            web.goBack()
        } else {
            // Never end the call from Back: the app goes behind, the call stays.
            moveTaskToBack(true)
        }
    }

    private fun edgeToEdge() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        // Android 15+ draws edge to edge anyway; 11-14 do it with this.
        @Suppress("DEPRECATION")
        window.setDecorFitsSystemWindows(false)
        root.setOnApplyWindowInsetsListener { v, insets ->
            val i = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
            if (fullscreen == null) v.setPadding(i.left, i.top, i.right, i.bottom) else v.setPadding(0, 0, 0, 0)
            WindowInsets.CONSUMED
        }
    }

    private fun deepLink(i: Intent?): String? {
        if (i?.action != Intent.ACTION_VIEW) return null
        return Address.fromDeepLink(i.dataString)
    }

    // --- the picker --------------------------------------------------------------------

    private fun setUpPicker() {
        val input = picker.findViewById<EditText>(R.id.address)
        picker.findViewById<Button>(R.id.open).setOnClickListener { openTyped() }
        input.setOnEditorActionListener { _, action, event ->
            val enter = event != null && event.keyCode == KeyEvent.KEYCODE_ENTER && event.action == KeyEvent.ACTION_DOWN
            if (action == EditorInfo.IME_ACTION_GO || enter) {
                openTyped()
                true
            } else {
                false
            }
        }
        picker.findViewById<TextView>(R.id.version).text = getString(R.string.picker_version, BuildConfig.VERSION_NAME)
        picker.findViewById<Button>(R.id.updates).setOnClickListener { updater.offerAvailable() }
        picker.findViewById<Button>(R.id.notices).setOnClickListener { showNotices() }
    }

    private fun showNotices() {
        val notices = assets.open("THIRD_PARTY_NOTICES.txt").bufferedReader().use { it.readText() }
        val padding = (24 * resources.displayMetrics.density).toInt()
        val body = TextView(this).apply {
            text = notices
            setTextIsSelectable(true)
            setPadding(padding, 0, padding, padding)
        }
        AlertDialog.Builder(this)
            .setTitle(R.string.picker_notices)
            .setView(ScrollView(this).apply { addView(body) })
            .setPositiveButton(android.R.string.ok, null)
            .show()
    }

    private fun renderUpdates() {
        picker.findViewById<Button>(R.id.updates).setText(
            if (updater.available != null) R.string.picker_update_available else R.string.picker_updates,
        )
    }

    private fun openTyped() {
        val input = picker.findViewById<EditText>(R.id.address)
        val error = picker.findViewById<TextView>(R.id.error)
        val address = Address.normalize(input.text.toString())
        if (address == null) {
            error.setText(R.string.picker_bad_address)
            error.visibility = View.VISIBLE
            return
        }
        error.visibility = View.GONE
        notice = null
        openServer(address)
    }

    private fun renderPicker() {
        val c = store.config
        val noticeView = picker.findViewById<TextView>(R.id.notice)
        val n = notice
        noticeView.visibility = if (n == null) View.GONE else View.VISIBLE
        if (n != null) {
            noticeView.text = n.text
            noticeView.setBackgroundResource(if (n.error) R.drawable.notice_error else R.drawable.notice_info)
            noticeView.setTextColor(getColor(if (n.error) R.color.error_fg else R.color.info_fg))
        }
        val input = picker.findViewById<EditText>(R.id.address)
        if (input.text.isNullOrEmpty() && c.servers.isNotEmpty()) input.setText(c.servers[0].address)
        val list = picker.findViewById<LinearLayout>(R.id.servers)
        list.removeAllViews()
        for (s in c.servers) {
            val row = layoutInflater.inflate(R.layout.server_row, list, false)
            row.findViewById<TextView>(R.id.server_address).text = s.address
            val when_ = DateUtils.getRelativeTimeSpanString(s.lastUsed, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS)
            row.findViewById<TextView>(R.id.server_detail).text =
                if (c.pins.containsKey(s.address)) getString(R.string.picker_pinned, when_) else when_
            row.findViewById<View>(R.id.server_open).apply {
                contentDescription = getString(R.string.picker_open_server, s.address)
                setOnClickListener { notice = null; openServer(s.address) }
            }
            row.findViewById<Button>(R.id.server_forget).apply {
                contentDescription = getString(R.string.picker_forget_server, s.address)
                setOnClickListener {
                    store.update { it.forget(s.address) }
                    // The WebView may still hold a "proceed" for that certificate.
                    web.clearSslPreferences()
                    if (input.text.toString() == s.address) input.setText("")
                    if (notice?.text?.contains(s.address) == true) notice = null
                    renderPicker()
                }
            }
            list.addView(row)
        }
        picker.findViewById<View>(R.id.recent).visibility = if (c.servers.isEmpty()) View.GONE else View.VISIBLE
        renderUpdates()
    }

    private fun showPicker(n: Notice?) {
        leaveServer()
        notice = n
        chosen = null
        web.visibility = View.GONE
        picker.visibility = View.VISIBLE
        // Unload the server's page: its audio, its connection.
        clearHistory = true
        web.loadUrl("about:blank")
        renderPicker()
    }

    private fun switchServer() {
        store.update { it.clearLast() }
        showPicker(null)
    }

    // --- a server ------------------------------------------------------------------------

    private fun openServer(address: String) {
        leaveServer()
        chosen = address
        touched = false
        clearHistory = true
        voice.setServer(address)
        // A clean slate for certificate decisions: a pin forgotten or a "no"
        // answered before is asked again.
        web.clearSslPreferences()
        installBridge(address)
        picker.visibility = View.GONE
        web.visibility = View.VISIBLE
        web.loadUrl(Address.pageOf(address))
        web.requestFocus()
        askNotifications()
    }

    /** What a server's page set up in the app ends with it. */
    private fun leaveServer() {
        voice.end()
        voice.setServer(null)
        removeBridge()
        media.clear()
        askDialog?.dismiss()
        askDialog = null
        askWaiting.forEach { it.cancel() }
        askWaiting.clear()
        deferred.forEach { it.first.cancel() }
        deferred.clear()
        asking = null
    }

    private fun installBridge(address: String) {
        removeBridge()
        val rules = setOf(Address.originOf(address))
        try {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                WebViewCompat.addWebMessageListener(web, Bridge.CHANNEL, rules) { _, message, sourceOrigin, isMainFrame, reply ->
                    // The channel exists on this origin only; check the sender anyway.
                    val here = chosen
                    if (here == null || !isMainFrame || Address.addressOfUrl(sourceOrigin.toString()) != here) return@addWebMessageListener
                    onBridge(Bridge.parse(message.data)) { reply.postMessage(it) }
                }
                listening = true
            }
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                script = WebViewCompat.addDocumentStartJavaScript(web, BridgeScript.source(BuildConfig.VERSION_NAME), rules)
            }
        } catch (e: IllegalArgumentException) {
            // An origin the WebView will not take as a rule: no bridge, the page works as in a browser.
            Log.w(TAG, "no bridge for $address: $e")
            removeBridge()
        }
        if (!listening || script == null) Log.w(TAG, "this WebView has no document-start scripts or web message listeners: no window.neoDesktop")
    }

    private fun removeBridge() {
        script?.remove()
        script = null
        if (listening && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.removeWebMessageListener(web, Bridge.CHANNEL)
            listening = false
        }
    }

    private fun onBridge(c: Bridge.Command, reply: (String) -> Unit) {
        when (c) {
            is Bridge.Command.Badge -> voice.onBadge(c.count)
            is Bridge.Command.SetStatus -> {
                voice.onStatus(c.status)
                // While a call runs the renderer must not be the first thing Android kills.
                web.setRendererPriorityPolicy(
                    if (voice.isRunning) WebView.RENDERER_PRIORITY_IMPORTANT else WebView.RENDERER_PRIORITY_BOUND,
                    !voice.isRunning,
                )
            }
            Bridge.Command.SwitchServer -> switchServer()
            is Bridge.Command.PushToTalkKey -> reply(c.reply)
            is Bridge.Command.Save -> save(c)
            is Bridge.Command.SaveFailed -> toast(getString(R.string.save_failed, c.name))
            is Bridge.Command.Invalid -> Log.w(TAG, "bridge: ${c.why}")
        }
    }

    // --- the WebView -------------------------------------------------------------------------

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView() {
        web = WebView(this)
        web.layoutParams = FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        web.visibility = View.GONE
        root.addView(web)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        web.settings.apply {
            javaScriptEnabled = true
            // localStorage; IndexedDB (the identity key) is always on, in the
            // app's persistent WebView profile.
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = false
            setGeolocationEnabled(false)
            setSupportZoom(false)
            userAgentString = "$userAgentString mumble-neo-android/${BuildConfig.VERSION_NAME}"
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false)
        web.webViewClient = Client()
        web.webChromeClient = Chrome()
        web.setDownloadListener { url, _, contentDisposition, mimeType, _ ->
            // The page's own script saves <a download> clicks; this is for
            // anything else that ends in a download.
            val name = Bridge.safeFileName(URLUtil.guessFileName(url, contentDisposition, mimeType), mimeType ?: "")
            if (url.startsWith("blob:") || url.startsWith("data:") || Address.sameOrigin(url, chosen)) {
                web.evaluateJavascript(BridgeScript.saveUrl(url, name), null)
            } else {
                openExternal(url)
            }
        }
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            if (Address.sameOrigin(url, chosen)) return false
            Log.i(TAG, "navigation blocked: $url")
            if (request.isForMainFrame && request.hasGesture()) openExternal(url)
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            touched = touched && Address.sameOrigin(url, chosen)
        }

        override fun onPageFinished(view: WebView, url: String?) {
            if (clearHistory) {
                clearHistory = false
                view.clearHistory()
            }
            val here = chosen ?: return
            if (!touched && Address.sameOrigin(url, here)) {
                touched = true
                store.update { it.touch(here, System.currentTimeMillis()) }
                notice = null
            }
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            val here = chosen ?: return
            if (!request.isForMainFrame || !Address.sameOrigin(request.url.toString(), here)) return
            showPicker(notice ?: Notice(true, getString(R.string.load_failed, here, error.description, error.errorCode)))
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            sslError(handler, error)
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.w(TAG, "the page's renderer went away (crash: ${detail.didCrash()})")
            val was = chosen
            voice.end()
            removeBridge()
            root.removeView(web)
            web.destroy()
            createWebView()
            chosen = null
            showPicker(Notice(true, getString(R.string.renderer_gone, was ?: "")))
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) = media.request(request)

        override fun onPermissionRequestCanceled(request: PermissionRequest) = media.canceled(request)

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            if (!Address.sameOrigin(view.url, chosen)) return false
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            val types = FileAccept.mimeTypes(params.acceptTypes) { MimeTypeMap.getSingleton().getMimeTypeFromExtension(it) }
            val i = Intent(Intent.ACTION_GET_CONTENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(if (types.size == 1) types[0] else "*/*")
                .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
            if (types.size > 1) i.putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
            return try {
                @Suppress("DEPRECATION")
                startActivityForResult(i, REQ_FILE)
                true
            } catch (_: ActivityNotFoundException) {
                fileCallback = null
                false
            }
        }

        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
            // No popups. A link that wants a new window (target=_blank,
            // window.open) goes to the system browser, or, on this origin, is
            // saved (the browser would not trust the server's certificate).
            if (!isUserGesture) return false
            val probe = WebView(this@MainActivity)
            var done = false
            fun handle(url: String?) {
                if (done || url == null || url == "about:blank") return
                done = true
                if (url.startsWith("blob:") || Address.sameOrigin(url, chosen)) {
                    web.evaluateJavascript(BridgeScript.saveUrl(url, Bridge.safeFileName(URLUtil.guessFileName(url, null, null))), null)
                } else {
                    openExternal(url)
                }
                main.post { probe.destroy() }
            }
            probe.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean {
                    handle(r.url.toString())
                    return true
                }

                override fun onPageStarted(v: WebView, url: String?, favicon: Bitmap?) {
                    v.stopLoading()
                    handle(url)
                }

                override fun onRenderProcessGone(v: WebView, detail: RenderProcessGoneDetail): Boolean {
                    done = true
                    v.destroy()
                    return true
                }
            }
            (resultMsg.obj as WebView.WebViewTransport).webView = probe
            resultMsg.sendToTarget()
            main.postDelayed({ if (!done) { done = true; probe.destroy() } }, 10_000)
            return true
        }

        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            if (fullscreen != null) {
                callback.onCustomViewHidden()
                return
            }
            fullscreen = view
            fullscreenCallback = callback
            root.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            root.setPadding(0, 0, 0, 0)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                window.insetsController?.apply {
                    hide(WindowInsets.Type.systemBars())
                    systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                }
            }
        }

        override fun onHideCustomView() = hideFullscreen()
    }

    private fun hideFullscreen() {
        val v = fullscreen ?: return
        root.removeView(v)
        fullscreen = null
        fullscreenCallback = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) window.insetsController?.show(WindowInsets.Type.systemBars())
        root.requestApplyInsets()
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_FILE) return
        val cb = fileCallback ?: return
        fileCallback = null
        if (resultCode != RESULT_OK || data == null) {
            cb.onReceiveValue(null)
            return
        }
        val uris = mutableListOf<Uri>()
        data.clipData?.let { clip -> for (i in 0 until clip.itemCount) uris += clip.getItemAt(i).uri }
        if (uris.isEmpty()) data.data?.let { uris += it }
        cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        // MediaAccess reads the outcome back with checkSelfPermission.
        if (requestCode == REQ_MEDIA) media.answered()
    }

    private fun askNotifications() {
        if (askedNotifications || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        askedNotifications = true
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFY)
        }
    }

    // --- certificates (trust on first use) ------------------------------------------------------

    private fun sslError(handler: SslErrorHandler, error: SslError) {
        val here = chosen
        if (here == null || !Trust.concerns(error.url, here)) {
            handler.cancel()
            return
        }
        val cert = error.certificate.x509Certificate
        if (cert == null) {
            handler.cancel()
            return
        }
        val fp = try {
            Trust.fingerprint(cert.encoded)
        } catch (_: Exception) {
            handler.cancel()
            return
        }
        decide(handler, here, fp, error.primaryError)
    }

    private fun decide(handler: SslErrorHandler, address: String, fp: String, why: Int) {
        val key = "$address $fp"
        // While the user is answering about one certificate of this server,
        // the others (its QUIC one) wait for that answer.
        val open = asking
        if (open != null && open != key && open.startsWith("$address ")) {
            deferred += Triple(handler, address, fp)
            return
        }
        val pinned = store.config.pins[address]
        when (Trust.decide(pinned, fp)) {
            Trust.Decision.ACCEPT -> handler.proceed()
            Trust.Decision.CHANGED -> vouch(handler, address, pinned!!, fp)
            Trust.Decision.ASK -> {
                askWaiting += handler
                if (asking == key) return
                asking = key
                askDialog = AlertDialog.Builder(this)
                    .setTitle(R.string.tofu_title)
                    .setMessage(getString(R.string.tofu_message, address, fp, sslWhy(why)))
                    .setCancelable(false)
                    .setPositiveButton(R.string.tofu_trust) { _, _ -> answered(address, fp, true) }
                    .setNegativeButton(R.string.tofu_cancel) { _, _ -> answered(address, fp, false) }
                    .show()
            }
        }
    }

    private fun answered(address: String, fp: String, yes: Boolean) {
        askDialog = null
        asking = null
        val ok = yes && chosen == address
        if (yes) store.update { it.pin(address, fp) }
        val waiting = askWaiting.toList()
        askWaiting.clear()
        waiting.forEach { if (ok) it.proceed() else it.cancel() }
        val later = deferred.toList()
        deferred.clear()
        if (!ok) {
            later.forEach { it.first.cancel() }
            if (chosen == address) showPicker(Notice(false, getString(R.string.tofu_declined, address)))
            return
        }
        later.forEach { (h, a, f) -> decide(h, a, f, SslError.SSL_UNTRUSTED) }
    }

    /** A different certificate on a pinned server: its QUIC one if the server vouches for it, else refused. */
    private fun vouch(handler: SslErrorHandler, address: String, pinned: String, fp: String) {
        val key = "$address $fp"
        vouches[key]?.let { ok ->
            if (ok) handler.proceed() else refuse(handler, address, pinned, fp)
            return
        }
        val list = vouching.getOrPut(key) { mutableListOf() }
        list += handler
        if (list.size > 1) return
        io.execute {
            val ok = Trust.vouched(PinnedInfo.certHashes(address, pinned), fp)
            main.post {
                if (ok) vouches[key] = true
                val hs = vouching.remove(key).orEmpty()
                hs.forEach { if (ok && chosen == address) it.proceed() else refuse(it, address, pinned, fp) }
            }
        }
    }

    private fun refuse(handler: SslErrorHandler, address: String, pinned: String, seen: String) {
        handler.cancel()
        val key = "$address $seen"
        if (key in warned || isFinishing) return
        warned += key
        Log.w(TAG, "certificate changed for $address: trusted $pinned, presented $seen")
        if (chosen == address) showPicker(Notice(true, Trust.changedNotice(address, pinned, seen)))
        AlertDialog.Builder(this)
            .setTitle(R.string.changed_title)
            .setMessage(getString(R.string.changed_message, address, pinned, seen))
            .setPositiveButton(android.R.string.ok, null)
            .show()
    }

    private fun sslWhy(code: Int): String = getString(
        when (code) {
            SslError.SSL_UNTRUSTED -> R.string.ssl_untrusted
            SslError.SSL_IDMISMATCH -> R.string.ssl_idmismatch
            SslError.SSL_EXPIRED -> R.string.ssl_expired
            SslError.SSL_NOTYETVALID -> R.string.ssl_notyetvalid
            SslError.SSL_DATE_INVALID -> R.string.ssl_date_invalid
            else -> R.string.ssl_invalid
        },
    )

    // --- files and links ---------------------------------------------------------------------------

    private fun save(c: Bridge.Command.Save) {
        io.execute {
            val ok = try {
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, c.name)
                    put(MediaStore.MediaColumns.MIME_TYPE, c.mime)
                    put(MediaStore.MediaColumns.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/$SAVE_DIR")
                    put(MediaStore.MediaColumns.IS_PENDING, 1)
                }
                val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: error("no Downloads")
                try {
                    contentResolver.openOutputStream(uri)!!.use { it.write(c.bytes) }
                    values.clear()
                    values.put(MediaStore.MediaColumns.IS_PENDING, 0)
                    contentResolver.update(uri, values, null, null)
                } catch (e: Exception) {
                    contentResolver.delete(uri, null, null)
                    throw e
                }
                true
            } catch (e: Exception) {
                Log.w(TAG, "cannot save ${c.name}: $e")
                false
            }
            main.post { toast(if (ok) getString(R.string.saved, SAVE_DIR, c.name) else getString(R.string.save_failed, c.name)) }
        }
    }

    private fun openExternal(url: String) {
        val u = Uri.parse(url)
        if (u.scheme !in setOf("https", "http", "mailto")) {
            toast(getString(R.string.link_unsupported))
            return
        }
        try {
            startActivity(Intent(Intent.ACTION_VIEW, u).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            toast(getString(R.string.link_no_app))
        }
    }

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

    private companion object {
        const val TAG = "mumble-neo"
        const val REQ_MEDIA = 1
        const val REQ_FILE = 2
        const val REQ_NOTIFY = 3
        const val SAVE_DIR = "mumble-neo"
    }
}
