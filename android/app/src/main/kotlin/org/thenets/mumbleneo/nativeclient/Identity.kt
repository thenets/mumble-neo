package org.thenets.mumbleneo.nativeclient

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/** A P-256 identity whose private key stays with its signing provider. */
class Identity private constructor(spki: ByteArray, private val signer: (ByteArray) -> ByteArray) {
    private val publicKey = spki.copyOf()
    val spki: ByteArray get() = publicKey.copyOf()

    val fingerprint: String = MessageDigest.getInstance("SHA-256").digest(publicKey)
        .joinToString("") { byte -> (byte.toInt() and 0xff).toString(16).padStart(2, '0') }

    internal fun sign(message: ByteArray): ByteArray = signer(message).also {
        require(it.size == P1363_SIZE) { "Expected a 64-byte identity signature" }
    }

    companion object {
        private const val KEYSTORE = "AndroidKeyStore"
        private const val ALIAS = "mumble-neo-identity-v1"
        private const val CURVE = "secp256r1"
        private const val P1363_SIZE = 64

        /** Load the installed key, creating it on first use. Key access errors propagate. */
        @Synchronized
        fun load(): Identity {
            val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
            if (store.containsAlias(ALIAS)) {
                val entry = store.getEntry(ALIAS, null) as? KeyStore.PrivateKeyEntry
                    ?: error("Could not access the installed identity key")
                return identity(KeyPair(entry.certificate.publicKey, entry.privateKey))
            }

            val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE)
            generator.initialize(
                KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(ECGenParameterSpec(CURVE))
                    .setDigests(KeyProperties.DIGEST_SHA256)
                    .build(),
            )
            return identity(generator.generateKeyPair())
        }

        fun temporary(): Identity = identity(
            KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec(CURVE)) }
                .generateKeyPair(),
        )

        /** Use an existing signing provider, such as a user-authorized account recovery. */
        fun fromSigner(spki: ByteArray, sign: (ByteArray) -> ByteArray): Identity {
            require(spki.size == 91) { "Expected a P-256 SubjectPublicKeyInfo" }
            return Identity(spki, sign)
        }

        private fun identity(pair: KeyPair): Identity = fromSigner(pair.public.encoded) { message ->
            signDer(pair.private, message).toP1363()
        }

        private fun signDer(privateKey: PrivateKey, message: ByteArray): ByteArray =
            Signature.getInstance("SHA256withECDSA").run {
                initSign(privateKey)
                update(message)
                sign()
            }
    }
}

/** Convert a DER ECDSA signature from AndroidKeyStore to its two 32-byte scalars. */
internal fun ByteArray.toP1363(): ByteArray {
    require(size in 8..72 && this[0].toInt() == 0x30 && this[1].toInt() == size - 2) {
        "Invalid P-256 DER signature"
    }
    val raw = ByteArray(64)
    var cursor = 2
    for (offset in listOf(0, 32)) {
        require(cursor + 2 <= size && this[cursor].toInt() == 0x02) { "Invalid DER integer tag" }
        val length = this[cursor + 1].toInt() and 0xff
        cursor += 2
        require(length in 1..33 && cursor + length <= size && this[cursor] >= 0) {
            "Invalid DER integer length or sign"
        }
        val padding = if (length > 1 && this[cursor].toInt() == 0) {
            require(this[cursor + 1] < 0) { "Unexpected DER integer padding" }
            1
        } else {
            0
        }
        val scalarSize = length - padding
        require(scalarSize <= 32) { "DER integer exceeds P-256 field size" }
        copyInto(raw, offset + 32 - scalarSize, cursor + padding, cursor + length)
        cursor += length
    }
    require(cursor == size) { "Trailing DER signature data" }
    return raw
}
