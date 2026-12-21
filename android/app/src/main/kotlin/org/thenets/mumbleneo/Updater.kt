package org.thenets.mumbleneo

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.text.format.DateUtils
import android.util.Log
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import org.thenets.mumbleneo.core.Installed
import org.thenets.mumbleneo.core.UpdateChannel
import org.thenets.mumbleneo.core.UpdateCheck
import org.thenets.mumbleneo.core.UpdateClient
import org.thenets.mumbleneo.core.UpdateFeed
import org.thenets.mumbleneo.core.UpdateManifest
import org.thenets.mumbleneo.core.UpdateOffers
import org.thenets.mumbleneo.core.UpdateSchedule
import org.thenets.mumbleneo.core.UpdateSettings
import org.thenets.mumbleneo.core.UpdateVerify
import org.thenets.mumbleneo.core.UpdaterSwitch
import java.io.File
import java.io.IOException
import java.lang.ref.WeakReference
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The self-updater (docs/android.md "Updates"): the decisions are core/'s
 * (UpdatePolicy.kt, UpdateManifest.kt, UpdateVerify.kt, UpdateClient.kt);
 * this runs them against the activity, the network and PackageInstaller.
 *
 *   - checks the channel's signed manifest while the app is in the
 *     foreground, at most daily (and on "Check now"); no background job;
 *   - offers a newer APK in a dialog; an update found by the automatic
 *     check during a call is held until the call ends (`busy`);
 *   - on Install: Android's "install unknown apps" permission for this app,
 *     then the download (resumed if a part is there), its size, SHA-256 and
 *     signature, then a PackageInstaller session; Android asks the user to
 *     confirm and replaces the running app.
 *
 * Off in debug builds unless launched with the extra neo.updater=true; a
 * debug build also reads neo.update_base and neo.update_key (UpdateFeed).
 */
class Updater(
    private val activity: Activity,
    /** A call is up (or reconnecting): installing would cut it. */
    private val busy: () -> Boolean,
    /** The server the call is on, for the warning. */
    private val server: () -> String?,
    /** The picker shows "Update available" from this. */
    private val changed: () -> Unit,
    launch: Intent?,
) {
    private val prefs = activity.getSharedPreferences("mumble-neo", Context.MODE_PRIVATE)
    private val main = Handler(Looper.getMainLooper())
    private val work = Executors.newSingleThreadExecutor()
    private val offers = UpdateOffers()
    private val testBuilds = mutableMapOf<UpdateChannel, Long>()

    val status: UpdaterSwitch = UpdaterSwitch.decide(
        BuildConfig.DEBUG,
        if (launch?.hasExtra(EXTRA_ENABLE) == true) launch.getBooleanExtra(EXTRA_ENABLE, false) else null,
    )
    private val feed: UpdateFeed = UpdateFeed.resolve(
        BuildConfig.DEBUG,
        launch?.getStringExtra(EXTRA_BASE),
        launch?.getStringExtra(EXTRA_KEY),
    )

    var settings: UpdateSettings = UpdateSettings.fromJson(prefs.getString(KEY, null))
        private set

    /** The newest update found and not installed (the picker's "Update available"). */
    var available: UpdateCheck.Outcome.Available? = null
        private set

    private var resumed = false
    private var checking = false
    private var downloading: AtomicBoolean? = null
    private var progressDialog: AlertDialog? = null
    private var settingsDialog: AlertDialog? = null
    private var offerDialog: AlertDialog? = null

    /** Waiting for the user to come back from "install unknown apps". */
    private var awaitingPermission: UpdateCheck.Outcome.Available? = null

    /** Android's confirmation, arrived while the activity was not in front. */
    private var pendingConfirm: Intent? = null

    private val tick = object : Runnable {
        override fun run() {
            maybeCheck()
            main.postDelayed(this, UpdateSchedule.TICK_MS)
        }
    }

    init {
        current = WeakReference(this)
        val fresh = settings.forInstalled(installed.versionCode)
        if (fresh != settings) save(fresh)
        if (status.isOn) Log.i(TAG, "on, ${feed.base} (${settings.channel.id})${if (feed.overridden) ", debug override" else ""}")
        else Log.i(TAG, "off in this debug build (adb shell am start … --ez $EXTRA_ENABLE true turns it on)")
    }

    private val installed: Installed
        get() {
            val info = activity.packageManager.getPackageInfo(activity.packageName, 0)
            return Installed(activity.packageName, info.longVersionCode, info.versionName ?: "")
        }

    private val arch: String get() = UpdateManifest.archOf(Build.SUPPORTED_ABIS.firstOrNull())

    // --- the activity's lifecycle -------------------------------------------------------------

    fun resumed() {
        resumed = true
        pendingConfirm?.let {
            pendingConfirm = null
            confirm(it)
        }
        awaitingPermission?.let { u ->
            awaitingPermission = null
            if (canInstall()) download(u) else toast(activity.getString(R.string.update_not_allowed))
        }
        main.removeCallbacks(tick)
        main.post(tick)
    }

    fun paused() {
        resumed = false
        main.removeCallbacks(tick)
    }

    fun destroy() {
        main.removeCallbacksAndMessages(null)
        downloading?.set(true)
        listOf(progressDialog, settingsDialog, offerDialog).forEach { it?.dismiss() }
        work.shutdown()
        if (current?.get() === this) current = null
    }

    /** The call ended (VoiceService stopped): a held update is offered now. */
    fun sessionEnded() {
        if (busy()) return
        offers.idle()?.let { offer(it, warn = false) }
    }

    // --- checking ---------------------------------------------------------------------------------

    private fun maybeCheck() {
        if (!status.isOn || checking || !resumed) return
        if (UpdateSchedule.due(settings, System.currentTimeMillis())) check(UpdateOffers.Trigger.AUTOMATIC)
    }

    private fun check(trigger: UpdateOffers.Trigger) {
        if (!status.isOn || checking) return
        checking = true
        renderSettings()
        val channel = settings.channel
        val latestBuild = if (feed.overridden) testBuilds[channel] ?: 0 else settings.latestBuild(channel)
        val me = installed
        work.execute {
            val result = UpdateClient(feed, me, arch).check(channel, latestBuild)
            main.post { checked(channel, trigger, result) }
        }
    }

    private fun checked(channel: UpdateChannel, trigger: UpdateOffers.Trigger, result: UpdateClient.Check) {
        checking = false
        val verified = result as? UpdateClient.Check.Done
        var updated = settings
        if (verified != null) {
            if (feed.overridden) {
                testBuilds[channel] = verified.build
            } else {
                updated = updated.rememberBuild(channel, verified.build)
            }
        }
        if (channel != settings.channel) {
            if (updated != settings) save(updated)
            renderSettings()
            return
        }
        val manual = trigger == UpdateOffers.Trigger.MANUAL
        val text = when (result) {
            UpdateClient.Check.NoReleases -> activity.getString(R.string.update_no_releases, channel.label)
            is UpdateClient.Check.Failed -> activity.getString(R.string.update_failed_check, result.why)
            is UpdateClient.Check.Rejected -> activity.getString(R.string.update_rejected, result.why)
            is UpdateClient.Check.Done -> when (val o = result.outcome) {
                is UpdateCheck.Outcome.UpToDate -> activity.getString(R.string.update_up_to_date, o.version)
                is UpdateCheck.Outcome.NoAndroid -> activity.getString(R.string.update_no_android, o.version)
                is UpdateCheck.Outcome.Available -> activity.getString(R.string.update_found, o.version)
            }
        }
        Log.i(TAG, "check ($channel, ${trigger.name.lowercase()}): $text")
        save(updated.copy(lastCheck = System.currentTimeMillis(), lastResult = text, checkedWith = installed.versionCode))
        val found = verified?.outcome as? UpdateCheck.Outcome.Available
        available = found
        changed()
        renderSettings()
        if (found != null) {
            val now = offers.found(found, trigger, busy(), settings.skipped)
            if (now != null) {
                settingsDialog?.dismiss()
                offer(now, warn = UpdateOffers.warnsOfDisconnect(busy()))
            } else if (offers.held != null) {
                Log.i(TAG, "update ${found.version} held until the call ends")
            }
        } else if (manual && settingsDialog?.isShowing != true) {
            toast(text)
        }
    }

    private fun save(s: UpdateSettings) {
        settings = s
        prefs.edit().putString(KEY, s.toJson()).apply()
    }

    // --- the settings dialog --------------------------------------------------------------------------

    /** Updates: channel, automatic check, last check, Check now (the picker's button, and App info's gear). */
    @SuppressLint("InflateParams")
    fun showSettings() {
        if (activity.isFinishing) return
        settingsDialog?.dismiss()
        val view = activity.layoutInflater.inflate(R.layout.updates, null)
        val me = installed
        view.findViewById<TextView>(R.id.update_installed).text =
            activity.getString(R.string.update_installed, me.versionName, me.versionCode)
        val group = view.findViewById<RadioGroup>(R.id.update_channel)
        group.check(if (settings.channel == UpdateChannel.BETA) R.id.update_beta else R.id.update_stable)
        group.setOnCheckedChangeListener { _, id ->
            val ch = if (id == R.id.update_beta) UpdateChannel.BETA else UpdateChannel.STABLE
            if (ch != settings.channel) {
                // Another channel's verdict says nothing about this one.
                save(settings.copy(channel = ch, lastCheck = 0, lastResult = ""))
                available = null
                changed()
                renderSettings()
            }
        }
        view.findViewById<RadioButton>(R.id.update_stable).text = UpdateChannel.STABLE.label
        view.findViewById<RadioButton>(R.id.update_beta).text = UpdateChannel.BETA.label
        val auto = view.findViewById<Switch>(R.id.update_automatic)
        auto.isChecked = settings.automatic
        auto.setOnCheckedChangeListener { _, on -> save(settings.copy(automatic = on)) }
        val d = AlertDialog.Builder(activity)
            .setTitle(R.string.update_title)
            .setView(view)
            .setPositiveButton(R.string.update_check_now, null)
            .setNegativeButton(R.string.update_close, null)
            .create()
        d.setOnShowListener {
            // Check now keeps the dialog open: the result shows in it.
            d.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener { check(UpdateOffers.Trigger.MANUAL) }
            renderSettings()
        }
        d.setOnDismissListener { if (settingsDialog === d) settingsDialog = null }
        settingsDialog = d
        d.show()
    }

    private fun renderSettings() {
        val d = settingsDialog ?: return
        if (!d.isShowing) return
        val last = d.findViewById<TextView>(R.id.update_last) ?: return
        val s = settings
        last.text = if (s.lastCheck <= 0) {
            activity.getString(R.string.update_last_never)
        } else {
            activity.getString(
                R.string.update_last,
                DateUtils.getRelativeTimeSpanString(s.lastCheck, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS),
            )
        }
        val result = d.findViewById<TextView>(R.id.update_result)
        result.text = if (checking) activity.getString(R.string.update_checking) else s.lastResult
        result.visibility = if (checking || s.lastResult.isNotEmpty()) View.VISIBLE else View.GONE
        val off = d.findViewById<TextView>(R.id.update_off)
        off.visibility = if (status.isOn && !feed.overridden) View.GONE else View.VISIBLE
        off.text = if (!status.isOn) activity.getString(R.string.update_off_debug, EXTRA_ENABLE) else activity.getString(R.string.update_override, feed.base)
        d.getButton(AlertDialog.BUTTON_POSITIVE)?.isEnabled = status.isOn && !checking
        for (id in listOf(R.id.update_stable, R.id.update_beta, R.id.update_automatic)) {
            d.findViewById<View>(id).isEnabled = status.isOn
        }
    }

    // --- offering and installing ----------------------------------------------------------------------------

    /** The picker's "Update available": offer the known update again. */
    fun offerAvailable() {
        val a = available ?: return showSettings()
        offer(a, warn = UpdateOffers.warnsOfDisconnect(busy()))
    }

    private fun offer(u: UpdateCheck.Outcome.Available, warn: Boolean) {
        if (activity.isFinishing) return
        offerDialog?.dismiss()
        val me = installed
        val text = StringBuilder(activity.getString(R.string.update_offer, u.version, me.versionName))
        if (u.notes.isNotBlank()) text.append("\n\n").append(u.notes.trim())
        if (warn) text.append("\n\n").append(activity.getString(R.string.update_offer_call, server() ?: activity.getString(R.string.update_the_server)))
        else text.append("\n\n").append(activity.getString(R.string.update_offer_restart))
        offerDialog = AlertDialog.Builder(activity)
            .setTitle(R.string.update_offer_title)
            .setMessage(text)
            .setPositiveButton(R.string.update_install) { _, _ -> install(u) }
            .setNegativeButton(R.string.update_later, null)
            .setNeutralButton(R.string.update_skip) { _, _ ->
                save(settings.copy(skipped = u.versionCode))
                Log.i(TAG, "skipping ${u.version} (${u.versionCode})")
            }
            .setOnDismissListener { offerDialog = null }
            .show()
    }

    private fun canInstall(): Boolean = activity.packageManager.canRequestPackageInstalls()

    private fun install(u: UpdateCheck.Outcome.Available) {
        if (canInstall()) {
            download(u)
            return
        }
        // Android 8+: each app that installs others needs the user's
        // "Install unknown apps" for it, once.
        AlertDialog.Builder(activity)
            .setTitle(R.string.update_permission_title)
            .setMessage(R.string.update_permission_message)
            .setPositiveButton(R.string.update_permission_open) { _, _ ->
                awaitingPermission = u
                try {
                    activity.startActivity(
                        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")),
                    )
                } catch (_: ActivityNotFoundException) {
                    awaitingPermission = null
                    toast(activity.getString(R.string.update_not_allowed))
                }
            }
            .setNegativeButton(R.string.update_later, null)
            .show()
    }

    @SuppressLint("SetTextI18n")
    private fun download(u: UpdateCheck.Outcome.Available) {
        if (downloading != null) return
        val cancel = AtomicBoolean(false)
        downloading = cancel
        val pad = (20 * activity.resources.displayMetrics.density).toInt()
        val bar = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal).apply { max = 1000 }
        val label = TextView(activity)
        val box = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad / 2, pad, 0)
            addView(bar)
            addView(label)
        }
        progressDialog = AlertDialog.Builder(activity)
            .setTitle(activity.getString(R.string.update_downloading, u.version))
            .setView(box)
            .setCancelable(false)
            .setNegativeButton(R.string.update_cancel) { _, _ -> cancel.set(true) }
            .show()
        val dir = File(activity.cacheDir, "updates")
        val me = installed
        work.execute {
            val result = try {
                val file = UpdateClient(feed, me, arch).download(
                    u.apk, dir,
                    progress = { done, total ->
                        main.post {
                            bar.progress = (done * 1000 / total.coerceAtLeast(1)).toInt()
                            label.text = "${android.text.format.Formatter.formatShortFileSize(activity, done)} / " +
                                android.text.format.Formatter.formatShortFileSize(activity, total)
                        }
                    },
                    cancelled = { cancel.get() },
                )
                commit(file, u)
                null
            } catch (e: IOException) {
                e
            } catch (e: RuntimeException) {
                // PackageInstaller refusing the session (SecurityException, IllegalStateException).
                e
            }
            main.post {
                downloading = null
                progressDialog?.dismiss()
                progressDialog = null
                when {
                    result == null -> Log.i(TAG, "${u.version} handed to the installer")
                    result.message == UpdateClient.CANCELLED -> Log.i(TAG, "download cancelled")
                    else -> {
                        Log.w(TAG, "update failed: $result")
                        failed(activity.getString(R.string.update_download_failed, result.message ?: result.javaClass.simpleName))
                    }
                }
            }
        }
    }

    /**
     * Stream the checked APK into a PackageInstaller session, hashing it
     * again as it goes (the file is ours, but nothing unverified is ever
     * committed), and commit. Android then asks the user
     * (STATUS_PENDING_USER_ACTION, UpdateReceiver).
     */
    // commit(), on this worker thread: the marker must be on disk before the
    // installer kills the process.
    @SuppressLint("ApplySharedPref")
    private fun commit(file: File, u: UpdateCheck.Outcome.Available) {
        val pi = activity.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(activity.packageName)
            setSize(file.length())
            setInstallReason(PackageManager.INSTALL_REASON_USER)
            setOriginatingUri(Uri.parse(u.apk.url))
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) setPackageSource(PackageInstaller.PACKAGE_SOURCE_OTHER)
        }
        val id = pi.createSession(params)
        val session = pi.openSession(id)
        try {
            val md = MessageDigest.getInstance("SHA-256")
            session.openWrite("base.apk", 0, file.length()).use { out ->
                file.inputStream().use { input ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        md.update(buf, 0, n)
                        out.write(buf, 0, n)
                    }
                }
                session.fsync(out)
            }
            val sha = UpdateVerify.hex(md.digest())
            if (sha != u.apk.sha256) throw IOException("the APK changed after it was checked")
            prefs.edit().putLong(KEY_INSTALLING, u.versionCode).commit()
            val status = PendingIntent.getBroadcast(
                activity, id,
                Intent(activity, UpdateReceiver::class.java).setAction(UpdateReceiver.ACTION_STATUS),
                // Mutable: the installer adds the status extras (required from API 35).
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
            )
            session.commit(status.intentSender)
            session.close()
        } catch (e: Exception) {
            session.abandon()
            throw e
        }
    }

    /** UpdateReceiver: Android wants the user to confirm the install. */
    internal fun confirm(intent: Intent) {
        if (!resumed) {
            // Launch it when the user is back in the app, not over another one.
            pendingConfirm = intent
            return
        }
        try {
            activity.startActivity(intent)
        } catch (e: ActivityNotFoundException) {
            failed(activity.getString(R.string.update_install_failed, e.message ?: ""))
        }
    }

    internal fun failed(text: String) {
        prefs.edit().remove(KEY_INSTALLING).apply()
        if (activity.isFinishing) return
        AlertDialog.Builder(activity)
            .setTitle(R.string.update_failed_title)
            .setMessage(text)
            .setPositiveButton(android.R.string.ok, null)
            .show()
    }

    private fun toast(text: String) = Toast.makeText(activity, text, Toast.LENGTH_LONG).show()

    companion object {
        private const val TAG = "mumble-neo: updater"
        private const val KEY = "updates"
        /** The versionCode handed to the installer, for the "updated" notification. */
        const val KEY_INSTALLING = "updates.installing"
        const val EXTRA_ENABLE = "neo.updater"
        const val EXTRA_BASE = "neo.update_base"
        const val EXTRA_KEY = "neo.update_key"
        const val CHANNEL_ID = "updates"
        private const val NOTIFY_UPDATED = 2

        /** The live updater (the activity's), for UpdateReceiver. */
        @Volatile
        internal var current: WeakReference<Updater>? = null

        /** After the app replaced itself: say so, since Android does not reopen it. */
        fun notifyUpdated(context: Context) {
            val prefs = context.getSharedPreferences("mumble-neo", Context.MODE_PRIVATE)
            val expected = prefs.getLong(KEY_INSTALLING, 0)
            prefs.edit().remove(KEY_INSTALLING).apply()
            if (expected <= 0) return
            val info = context.packageManager.getPackageInfo(context.packageName, 0)
            if (info.longVersionCode < expected) return
            val nm = context.getSystemService(NotificationManager::class.java)
            if (!nm.areNotificationsEnabled()) return
            if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL_ID, context.getString(R.string.channel_updates), NotificationManager.IMPORTANCE_LOW).apply {
                        setSound(null, null)
                        enableVibration(false)
                    },
                )
            }
            val open = PendingIntent.getActivity(
                context, 0,
                Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val n = Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_mic)
                .setContentTitle(context.getString(R.string.update_done_title))
                .setContentText(context.getString(R.string.update_done_text, info.versionName ?: ""))
                .setContentIntent(open)
                .setAutoCancel(true)
                .build()
            try {
                nm.notify(NOTIFY_UPDATED, n)
            } catch (e: SecurityException) {
                Log.w(TAG, "cannot notify: $e")
            }
        }
    }
}
