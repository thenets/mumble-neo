package org.thenets.mumbleneo

import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.util.Log

/**
 * The self-updater's broadcasts (Updater.kt). Not exported: only the
 * PackageInstaller session's PendingIntent (ours) and the system reach it.
 *
 *   ACTION_STATUS               the session's status: Android's confirmation
 *                               to show, or why the install did not happen
 *   MY_PACKAGE_REPLACED         the app was just replaced by an update it
 *                               installed: a notification says so (Android
 *                               does not reopen the app)
 */
class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_MY_PACKAGE_REPLACED -> Updater.notifyUpdated(context)
            ACTION_STATUS -> status(context, intent)
        }
    }

    private fun status(context: Context, intent: Intent) {
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE).orEmpty()
        val updater = Updater.current?.get()
        Log.i(TAG, "install status $status $message")
        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirm = extraIntent(intent) ?: return
                if (updater != null) {
                    updater.confirm(confirm)
                } else {
                    // No activity: the user left; Android shows it if it may.
                    try {
                        context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    } catch (e: ActivityNotFoundException) {
                        Log.w(TAG, "cannot show the install confirmation: $e")
                    }
                }
            }
            PackageInstaller.STATUS_SUCCESS -> Unit
            PackageInstaller.STATUS_FAILURE_ABORTED -> {
                // The user said no (or a verifier stopped it: targeting API
                // 37 that comes with an explanation to show).
                context.getSharedPreferences("mumble-neo", Context.MODE_PRIVATE).edit().remove(Updater.KEY_INSTALLING).apply()
                val explain = extraIntent(intent)
                if (explain != null && updater != null) updater.confirm(explain)
            }
            else -> updater?.failed(context.getString(R.string.update_install_failed, describe(context, status, message)))
        }
    }

    private fun describe(context: Context, status: Int, message: String): String = when (status) {
        PackageInstaller.STATUS_FAILURE_CONFLICT, PackageInstaller.STATUS_FAILURE_INCOMPATIBLE ->
            context.getString(R.string.update_install_conflict, message)
        PackageInstaller.STATUS_FAILURE_STORAGE -> context.getString(R.string.update_install_storage)
        else -> message.ifEmpty { "status $status" }
    }

    private fun extraIntent(intent: Intent): Intent? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(Intent.EXTRA_INTENT)
        }

    companion object {
        const val ACTION_STATUS = "org.thenets.mumbleneo.UPDATE_STATUS"
        private const val TAG = "mumble-neo: updater"
    }
}
