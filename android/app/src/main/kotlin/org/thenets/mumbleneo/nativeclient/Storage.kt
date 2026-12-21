package org.thenets.mumbleneo.nativeclient

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.serialization.json.Json
import org.thenets.mumbleneo.ConfigStore
import org.thenets.mumbleneo.core.Address
import org.thenets.mumbleneo.core.Config

/** Keep the original server and pin store intact across the in-place upgrade. */
internal class Storage(context: Context, private val ephemeral: Boolean) {
    private val prefs = context.getSharedPreferences("native-v1", Context.MODE_PRIVATE)
    private val store = if (ephemeral) null else ConfigStore(context)
    private val json = Json { ignoreUnknownKeys = true }
    var config = store?.config ?: Config()
        private set

    init {
        if (!ephemeral && !prefs.contains("upgraded")) {
            prefs.edit().putBoolean("upgraded", config.servers.isNotEmpty() ||
                context.getDir("webview", Context.MODE_PRIVATE).resolve("Default").exists()).apply()
        }
    }

    fun change(transform: (Config) -> Config) {
        val next = transform(config)
        store?.update { next }
        config = next
    }

    fun recovery(address: String): Pair<Int, String>? {
        if (ephemeral) return null
        val id = prefs.getInt("linking:$address", 0)
        return if (id > 0) id to text("linking-name:$address") else null
    }

    // A killed process can have spent the code already. Remember only which
    // account to check with the native key on the next explicit recovery.
    fun beginRecovery(address: String, id: Int, name: String) =
        !ephemeral && prefs.edit().putInt("linking:$address", id)
            .putString("linking-name:$address", name).commit()

    fun clearRecovery(address: String) {
        if (!ephemeral) prefs.edit().remove("linking:$address").remove("linking-name:$address").apply()
    }

    fun initial() = AppState(
        recovered = if (ephemeral) emptySet() else prefs.getStringSet("recovered", emptySet()).orEmpty().toSet(),
        address = text("address").ifBlank { config.last.orEmpty() },
        defaultAddress = text("address"),
        name = text("name"),
        recent = config.servers.map { it.address },
        recentNames = config.servers.associate { it.address to text("name:${it.address}") },
        remember = ephemeral || prefs.getBoolean("remember", true),
        hasLegacy = !ephemeral && prefs.getBoolean("upgraded", false),
        settings = runCatching { json.decodeFromString<Settings>(text("settings")) }.getOrDefault(Settings()),
    )

    fun text(key: String) = if (ephemeral) "" else prefs.getString(key, "").orEmpty()

    fun saveSettings(value: Settings) {
        if (!ephemeral) prefs.edit().putString("settings", json.encodeToString(value)).apply()
    }

    fun profile(name: String, address: String, remember: Boolean) {
        if (ephemeral) return
        val edit = prefs.edit().putString("name", name).putString("address", address).putBoolean("remember", remember)
        if (!remember) prefs.all.keys.filter { it.startsWith("password:") }.forEach(edit::remove)
        edit.apply()
    }

    fun joined(name: String, address: String, password: String, remember: Boolean, userId: Int?) {
        change { it.touch(address, System.currentTimeMillis()) }
        if (ephemeral) return
        profile(name, address, remember)
        val edit = prefs.edit().putString("name:$address", name)
        if (userId != null && recovery(address)?.first == userId) {
            edit.remove("linking:$address").remove("linking-name:$address")
                .putStringSet("recovered", prefs.getStringSet("recovered", emptySet()).orEmpty() + address)
        }
        // Flush profile and recovery metadata before exposing the joined account.
        check(edit.commit())
        if (remember) secret("password:$address", password)
    }

    fun forget(address: String) {
        change { it.forget(address) }
        if (ephemeral) return
        val edit = prefs.edit().remove("password:$address").remove("tokens:$address").remove("name:$address")
        edit.remove("linking:$address").remove("linking-name:$address")
            .putStringSet("recovered", prefs.getStringSet("recovered", emptySet()).orEmpty() - address)
        if (text("address") == address) edit.remove("address")
        edit.apply()
    }

    fun password(address: String) = Address.normalize(address)?.let { readSecret("password:$it") }.orEmpty()
    fun tokens(address: String) = readSecret("tokens:$address").lines().filter(String::isNotBlank)
    fun tokens(address: String, values: List<String>) = secret("tokens:$address", values.joinToString("\n"))

    fun local(address: String, member: Member): Member {
        if (ephemeral || member.fingerprint.isEmpty()) return member
        val key = "$address:${member.fingerprint}"
        return member.copy(volume = prefs.getFloat("volume:$key", 1f), localMute = prefs.getBoolean("mute:$key", false))
    }

    fun saveLocal(address: String, member: Member) {
        if (ephemeral || member.fingerprint.isEmpty()) return
        val key = "$address:${member.fingerprint}"
        prefs.edit().putFloat("volume:$key", member.volume).putBoolean("mute:$key", member.localMute).apply()
    }

    private val key: SecretKey by lazy {
        val alias = "mumble-neo-credentials-v1"
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        ks.getKey(alias, null) as? SecretKey ?: KeyGenerator.getInstance("AES", "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
        }.generateKey()
    }

    private fun secret(label: String, value: String) {
        if (ephemeral) return
        if (value.isEmpty()) {
            prefs.edit().remove(label).apply()
            return
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(label.toByteArray())
        val bytes = cipher.iv + cipher.doFinal(value.toByteArray())
        prefs.edit().putString(label, Base64.encodeToString(bytes, Base64.NO_WRAP)).apply()
    }

    private fun readSecret(label: String): String {
        val encoded = text(label)
        if (encoded.isEmpty()) return ""
        return runCatching {
            val bytes = Base64.decode(encoded, Base64.DEFAULT)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
            cipher.updateAAD(label.toByteArray())
            cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString()
        }.getOrDefault("")
    }
}
