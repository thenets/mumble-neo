package org.thenets.mumbleneo

import android.Manifest
import android.app.AlertDialog
import android.content.ComponentName
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.provider.Settings
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.lifecycle.Lifecycle
import org.thenets.mumbleneo.core.Address
import org.thenets.mumbleneo.nativeclient.CallSession
import org.thenets.mumbleneo.nativeclient.LegacyRecovery
import org.thenets.mumbleneo.nativeclient.ui.PhoneApp

/** The window can disappear and rebind while VoiceService owns the same live call. */
class MainActivity : ComponentActivity(), CallSession.Host {
    private var session: CallSession? = null
    private lateinit var updater: Updater
    private var recovery: LegacyRecovery? = null
    private var bound = false
    private var opened = false
    private val audio = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        session?.permissionsChanged()
    }
    private val camera = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        if (it) session?.startCamera() else session?.notice("Camera access was denied.")
    }
    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, binder: IBinder) {
            val call = (binder as VoiceService.LocalBinder).session
            session = call
            call.host = this@MainActivity
            call.offerUpdates(updater.available != null)
            call.visible(lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED), rotation())
            call.active(lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
            if (!opened) handle(intent)
            opened = true
            setContent {
                val state by call.state.collectAsState()
                PhoneApp(state, call)
            }
        }
        override fun onServiceDisconnected(name: ComponentName) { session = null }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        updater = Updater(this, busy = { session?.state?.value?.let { it.joining || it.joined } == true },
            server = { session?.state?.value?.address }, changed = { session?.offerUpdates(updater.available != null) },
            launch = intent)
        val service = Intent(this, VoiceService::class.java)
        if (BuildConfig.DEBUG) service.putExtras(intent)
        bound = bindService(service, connection, BIND_AUTO_CREATE)
    }

    private fun handle(intent: Intent) {
        val call = session ?: return
        if (intent.action == Intent.ACTION_APPLICATION_PREFERENCES) updater.showSettings()
        if (intent.action != Intent.ACTION_VIEW) return
        val address = Address.fromDeepLink(intent.dataString) ?: return
        val state = call.state.value
        if (!state.joined && !state.joining) call.prefill(address)
        else if (address != state.address) AlertDialog.Builder(this)
            .setTitle("Switch to $address?").setMessage("This ends your current call.")
            .setNegativeButton("Stay", null).setPositiveButton("Switch") { _, _ -> call.prefill(address) }.show()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handle(intent)
    }

    @Suppress("DEPRECATION")
    private fun rotation() = windowManager.defaultDisplay.rotation
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        session?.visible(lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED), rotation())
    }
    override fun onStart() { super.onStart(); session?.visible(true, rotation()) }
    override fun onResume() {
        super.onResume()
        session?.active(true)
        updater.resumed()
    }
    override fun onPause() {
        session?.active(false)
        updater.paused()
        super.onPause()
    }
    override fun onStop() { session?.visible(false, rotation()); super.onStop() }
    override fun onDestroy() {
        recovery?.close()
        session?.let { if (it.host === this) it.host = null }
        if (bound) unbindService(connection)
        updater.destroy()
        super.onDestroy()
    }

    override fun requestAudio() {
        val permissions = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
        }.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (permissions.isNotEmpty()) audio.launch(permissions.toTypedArray())
    }
    override fun requestCamera() { camera.launch(Manifest.permission.CAMERA) }
    override fun openPermissions() {
        startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
    }
    override fun recover(address: String, pin: String?, password: String, tokens: List<String>) {
        val call = session ?: return
        recovery?.close()
        recovery = LegacyRecovery(this, address, pin, { code, userId, name ->
            call.redeem(address, password, code, userId, name)
        }, { call.joinError(it) }, password, tokens).also { it.start() }
    }
    override fun ended() { window.decorView.post { if (!isDestroyed) updater.sessionEnded() } }
    override fun showUpdates() = updater.offerAvailable()
    override fun showNotices() {
        val notices = assets.open("THIRD_PARTY_NOTICES.txt").bufferedReader().use { it.readText() }
        val padding = (24 * resources.displayMetrics.density).toInt()
        val body = TextView(this).apply {
            text = notices
            setTextIsSelectable(true)
            setPadding(padding, 0, padding, padding)
        }
        AlertDialog.Builder(this).setTitle(R.string.picker_notices)
            .setView(ScrollView(this).apply { addView(body) })
            .setPositiveButton(android.R.string.ok, null).show()
    }
}
