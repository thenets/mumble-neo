package org.thenets.mumbleneo

import android.annotation.SuppressLint
import android.content.Context
import org.thenets.mumbleneo.core.Config

/** Config (core/Config.kt) in the app's private SharedPreferences, as one JSON string. */
class ConfigStore(context: Context) {
    private val prefs = context.getSharedPreferences("mumble-neo", Context.MODE_PRIVATE)

    var config: Config = Config.fromJson(prefs.getString(KEY, null))
        private set

    @SuppressLint("ApplySharedPref")
    fun update(change: (Config) -> Config) {
        config = change(config)
        // commit(): a pin must be on disk before the page that relies on it goes on.
        prefs.edit().putString(KEY, config.toJson()).commit()
    }

    private companion object {
        const val KEY = "config"
    }
}
