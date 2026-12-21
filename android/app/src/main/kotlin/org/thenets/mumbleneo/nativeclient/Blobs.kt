package org.thenets.mumbleneo.nativeclient

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import com.google.protobuf.ByteString
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.*
import libneo.v1.Libneo
import neo.v1.Neo

/** Bind asynchronous transfers to both the session and the currently advertised hash. */
internal class Blobs(
    private val context: Context,
    private val scope: CoroutineScope,
    private val cacheEnabled: Boolean,
    private val core: () -> NativeCore?,
    private val error: (String) -> Unit,
    private val update: (Int, (Member) -> Member) -> Unit,
) {
    private data class Slot(val session: Int, val avatar: Boolean)
    private val wanted = mutableMapOf<Slot, ByteString>()
    private val pending = mutableSetOf<ByteString>()
    private val loading = mutableSetOf<ByteString>()
    private val transfers = mutableMapOf<Long, ByteString>()
    private val cache = File(context.cacheDir, "blobs")
    private var epoch = 0

    fun reset() {
        epoch++
        wanted.clear()
        pending.clear()
        loading.clear()
        transfers.clear()
    }

    fun remove(session: Int) { wanted.keys.removeAll { it.session == session } }

    fun track(user: Neo.UserState, ready: Boolean) {
        fun trackHash(avatar: Boolean, hash: ByteString) {
            val slot = Slot(user.session, avatar)
            wanted.remove(slot)
            if (hash.size() == 32) {
                wanted[slot] = hash
                pending.add(hash)
            }
        }
        if (user.hasAvatarHash()) trackHash(true, user.avatarHash)
        if (user.hasComment() || user.hasCommentHash()) trackHash(false, user.commentHash)
        if (ready) requestPending()
    }

    fun requestPending() {
        val current = epoch
        for (hash in pending) {
            if (!loading.add(hash)) continue
            scope.launch {
                val bytes = if (!cacheEnabled) null else withContext(Dispatchers.IO) {
                    runCatching { file(hash).takeIf { it.length() in 1..MAX_BYTES }?.readBytes() }.getOrNull()
                }
                if (current != epoch) return@launch
                if (bytes != null && valid(bytes, hash)) deliver(hash, bytes)
                else {
                    val id = core()?.blobGet(hash.toByteArray()) ?: -1L
                    if (id > 0) transfers[id] = hash else loading.remove(hash)
                }
            }
        }
        pending.clear()
    }

    private fun file(hash: ByteString) = File(cache, hash.toByteArray().joinToString("") { "%02x".format(it) })
    private fun valid(bytes: ByteArray, hash: ByteString) = bytes.size <= MAX_BYTES &&
        MessageDigest.getInstance("SHA-256").digest(bytes).contentEquals(hash.toByteArray())

    fun event(event: Libneo.BlobEvent) {
        if (!event.hasDone() && !event.hasError()) return
        val hash = transfers.remove(event.id)
        if (hash != null) loading.remove(hash)
        if (event.hasError()) {
            if (hash == null && !event.error.cancelled) error(event.error.message)
            return
        }
        if (hash == null) return
        val data = event.done.data.toByteArray()
        if (!valid(data, hash)) return
        deliver(hash, data)
        if (!cacheEnabled) return
        scope.launch(Dispatchers.IO) {
            runCatching {
                cache.mkdirs()
                file(hash).writeBytes(data)
                val files = cache.listFiles().orEmpty()
                var size = files.sumOf { it.length() }
                if (size > 64L * 1024 * 1024) {
                    for (old in files.sortedBy { it.lastModified() }) {
                        val length = old.length()
                        if (old.delete()) size -= length
                        if (size < 48L * 1024 * 1024) break
                    }
                }
            }
        }
    }

    private fun deliver(hash: ByteString, data: ByteArray) {
        val current = epoch
        scope.launch {
            val image = if (wanted.any { it.key.avatar && it.value == hash }) withContext(Dispatchers.Default) {
                runCatching { decode(data) }.getOrNull()
            } else null
            if (current != epoch) return@launch
            loading.remove(hash)
            wanted.filterValues { it == hash }.keys.forEach { slot ->
                update(slot.session) { if (slot.avatar) it.copy(avatar = image) else it.copy(comment = data.decodeToString()) }
            }
        }
    }

    fun uploadAvatar(uri: Uri) {
        val current = epoch
        scope.launch {
            val encoded = runCatching { withContext(Dispatchers.IO) {
                val input = context.contentResolver.openInputStream(uri) ?: throw IllegalArgumentException("No image data")
                val bytes = input.use {
                    val out = ByteArrayOutputStream()
                    val buf = ByteArray(16384)
                    while (true) {
                        val n = it.read(buf)
                        if (n < 0) break
                        require(out.size() + n <= 24 * 1024 * 1024)
                        out.write(buf, 0, n)
                    }
                    out.toByteArray()
                }
                val bitmap = requireNotNull(decode(bytes))
                val side = minOf(bitmap.width, bitmap.height)
                val square = Bitmap.createBitmap(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side)
                val scaled = Bitmap.createScaledBitmap(square, minOf(256, side), minOf(256, side), true)
                ByteArrayOutputStream().apply { check(scaled.compress(Bitmap.CompressFormat.PNG, 100, this)) }.toByteArray()
            } }.getOrNull()
            if (epoch != current) return@launch
            if (encoded == null) return@launch error("Could not read that image.")
            val put = Libneo.BlobPut.newBuilder().setPurpose(Neo.BlobPurpose.BLOB_PURPOSE_AVATAR).setMime("image/png").build()
            if ((core()?.blobPut(put.toByteArray(), encoded) ?: -1L) <= 0) error("Could not upload the avatar.")
        }
    }

    private fun decode(data: ByteArray): Bitmap? {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(data, 0, data.size, options)
        if (options.outWidth <= 0 || options.outHeight <= 0) return null
        while (maxOf(options.outWidth, options.outHeight) / options.inSampleSize.coerceAtLeast(1) > 768)
            options.inSampleSize = options.inSampleSize.coerceAtLeast(1) * 2
        options.inJustDecodeBounds = false
        return BitmapFactory.decodeByteArray(data, 0, data.size, options)
    }

    private companion object { const val MAX_BYTES = 8L * 1024 * 1024 }
}
