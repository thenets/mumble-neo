package org.thenets.mumbleneo

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.Binder
import org.thenets.mumbleneo.nativeclient.CallSession
import org.thenets.mumbleneo.nativeclient.Launch
import android.os.PowerManager
import android.util.Log
import org.thenets.mumbleneo.core.VoiceNotice

/** Bound for the window's lifetime and started in the foreground during a call. */
class VoiceService : Service() {
    private var wake: PowerManager.WakeLock? = null
    private var wifi: WifiManager.WifiLock? = null

    internal class LocalBinder(val session: CallSession) : Binder()
    private var call: CallSession? = null

    override fun onBind(intent: Intent): IBinder {
        val session = call ?: CallSession(this, Launch(intent, this)).also {
            call = it
            it.testMode.start()
        }
        return LocalBinder(session)
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        call?.disconnect()
        super.onTaskRemoved(rootIntent)
    }

    fun finishCall() {
        stopForeground(STOP_FOREGROUND_REMOVE)
        releaseLocks()
        stopSelf()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (call?.state?.value?.joined != true) { stopSelf(startId); return START_NOT_STICKY }
        val notice = intent?.let { readNotice(it) } ?: VoiceNotice("mumble-neo", "Connected", 0)
        val n = build(this, notice)
        val mic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        // The microphone type exists from Android 11, which is also when
        // background microphone use started to need it.
        val type = if (mic && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        } else {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        }
        try {
            startForeground(NOTIFICATION_ID, n, type)
        } catch (e: RuntimeException) {
            // ForegroundServiceStartNotAllowedException / SecurityException:
            // started from the background, or the permission was revoked.
            Log.w(TAG, "cannot run in the foreground: $e")
            finishCall()
            call?.promoted(false, false)
            return START_NOT_STICKY
        }
        acquireLocks()
        call?.promoted(true, mic)
        // A process restart has no live call: do not come back.
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        call?.close()
        call = null
        releaseLocks()
        super.onDestroy()
    }

    private fun releaseLocks() {
        wake?.takeIf { it.isHeld }?.release()
        wifi?.takeIf { it.isHeld }?.release()
        wake = null
        wifi = null
    }

    private fun acquireLocks() {
        if (wake == null) {
            wake = (getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "mumble-neo:voice")
                // A bound, so a lost stop never drains the battery for days.
                .apply { setReferenceCounted(false); acquire(WAKE_LOCK_MS) }
        }
        if (wifi == null) {
            wifi = (applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager)
                .createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "mumble-neo:voice")
                .apply { setReferenceCounted(false); acquire() }
        }
    }

    companion object {
        private const val TAG = "mumble-neo"
        const val CHANNEL_ID = "voice"
        private const val WAKE_LOCK_MS = 12 * 60 * 60 * 1000L
        const val NOTIFICATION_ID = 1
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_TEXT = "text"
        private const val EXTRA_BADGE = "badge"

        fun ensureChannel(context: Context) {
            val nm = context.getSystemService(NotificationManager::class.java)
            if (nm.getNotificationChannel(CHANNEL_ID) != null) return
            val ch = NotificationChannel(CHANNEL_ID, context.getString(R.string.channel_voice), NotificationManager.IMPORTANCE_LOW).apply {
                description = context.getString(R.string.channel_voice_description)
                setShowBadge(true)
                setSound(null, null)
                enableVibration(false)
            }
            nm.createNotificationChannel(ch)
        }

        /** Start (or restart) the service. Only from the foreground (Android 12+). */
        fun start(context: Context, notice: VoiceNotice): Boolean {
            ensureChannel(context)
            val i = Intent(context, VoiceService::class.java)
                .putExtra(EXTRA_TITLE, notice.title)
                .putExtra(EXTRA_TEXT, notice.text)
                .putExtra(EXTRA_BADGE, notice.badge)
            return try {
                context.startForegroundService(i)
                true
            } catch (e: RuntimeException) {
                Log.w(TAG, "cannot start the voice service: $e")
                false
            }
        }

        /** New text on the running service's notification. */
        fun update(context: Context, notice: VoiceNotice) {
            ensureChannel(context)
            val nm = context.getSystemService(NotificationManager::class.java)
            if (!nm.areNotificationsEnabled()) return
            try {
                nm.notify(NOTIFICATION_ID, build(context, notice))
            } catch (e: SecurityException) {
                Log.w(TAG, "cannot update the notification: $e")
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, VoiceService::class.java))
            // Also when the service could not start (from the background):
            // update() may have posted the notification on its own.
            context.getSystemService(NotificationManager::class.java).cancel(NOTIFICATION_ID)
        }

        private fun readNotice(i: Intent): VoiceNotice? {
            val title = i.getStringExtra(EXTRA_TITLE) ?: return null
            return VoiceNotice(title, i.getStringExtra(EXTRA_TEXT).orEmpty(), i.getIntExtra(EXTRA_BADGE, 0))
        }

        fun build(context: Context, notice: VoiceNotice): Notification {
            val open = PendingIntent.getActivity(
                context,
                0,
                Intent(context, MainActivity::class.java)
                    .setAction(Intent.ACTION_MAIN)
                    .addCategory(Intent.CATEGORY_LAUNCHER)
                    .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val text = if (notice.badge > 0) {
                context.resources.getQuantityString(R.plurals.notice_unread, notice.badge, notice.text, notice.badge)
            } else {
                notice.text
            }
            return Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_mic)
                .setContentTitle(notice.title)
                .setContentText(text)
                .setContentIntent(open)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setCategory(Notification.CATEGORY_CALL)
                .setNumber(notice.badge)
                .apply {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
                    }
                }
                .build()
        }
    }
}
