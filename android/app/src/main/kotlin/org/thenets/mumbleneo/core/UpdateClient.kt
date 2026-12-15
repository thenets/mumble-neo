package org.thenets.mumbleneo.core

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL

/**
 * The updater's network side, in plain java.net so the JVM tests run it
 * against a local server: the channel check (manifest + signature, the
 * dist repo's docs/manifest.md steps 1-5) and the APK download (6-7).
 * Blocking: call it off the main thread.
 */
class UpdateClient(
    private val feed: UpdateFeed,
    private val installed: Installed,
    private val arch: String,
    private val retryDelayMs: Long = 3000,
    private val sleep: (Long) -> Unit = { Thread.sleep(it) },
) {
    sealed interface Check {
        /** The channel answered 404/410: nothing published there yet. */
        data object NoReleases : Check

        /** Network or server trouble: try again later. */
        data class Failed(val why: String) : Check

        /** A manifest that is not to be trusted or used (bad signature, wrong app, channel or package). */
        data class Rejected(val why: String) : Check

        data class Done(val outcome: UpdateCheck.Outcome, val build: Long) : Check
    }

    fun check(channel: UpdateChannel, latestBuild: Long = 0): Check {
        var result = checkOnce(channel, latestBuild)
        // A publish replaces the manifest and its signature close together:
        // a mismatch is retried once before it is reported.
        if (result is Check.Rejected && result.why == BAD_SIGNATURE) {
            sleep(retryDelayMs)
            result = checkOnce(channel, latestBuild)
        }
        return result
    }

    private fun checkOnce(channel: UpdateChannel, latestBuild: Long): Check {
        val manifest = try {
            get(feed.manifestUrl(channel), MAX_MANIFEST)
        } catch (e: IOException) {
            return Check.Failed("cannot reach ${host(feed.base)}: ${e.message ?: e.javaClass.simpleName}")
        }
        if (UpdateFeed.isUnpublished(manifest.status)) return Check.NoReleases
        if (manifest.status != 200) return Check.Failed("the server answered HTTP ${manifest.status}")
        val sig = try {
            get(feed.signatureUrl(channel), MAX_SIG)
        } catch (e: IOException) {
            return Check.Failed("cannot fetch the manifest's signature: ${e.message ?: e.javaClass.simpleName}")
        }
        if (sig.status != 200) return Check.Failed("the manifest's signature answered HTTP ${sig.status}")
        if (!UpdateVerify.manifest(manifest.body, String(sig.body, Charsets.US_ASCII), feed.key)) return Check.Rejected(BAD_SIGNATURE)
        return try {
            val m = UpdateManifest.parse(manifest.body, UpdateFeed.APP, channel.id)
            if (m.build <= 0) return Check.Rejected("the manifest has an invalid build number")
            if (m.build < latestBuild) {
                return Check.Rejected("the server offered build ${m.build}, older than the verified ${channel.label} build $latestBuild")
            }
            Check.Done(UpdateCheck.evaluate(m, installed, arch, feed.allowHttp), m.build)
        } catch (e: UpdateManifest.Invalid) {
            Check.Rejected(e.message ?: "invalid manifest")
        }
    }

    /**
     * Download the APK into dir as <versionCode>.apk and check it (size,
     * SHA-256, signature) before returning it. A partial file left by an
     * earlier attempt is resumed with a Range request when the server
     * honours it. Anything that does not check out is deleted and thrown.
     */
    fun download(
        apk: UpdateManifest.Artifact,
        dir: File,
        progress: (done: Long, total: Long) -> Unit = { _, _ -> },
        cancelled: () -> Boolean = { false },
    ): File {
        val scheme = apk.url.substringBefore("://", "").lowercase()
        if (scheme != "https" && !(feed.allowHttp && scheme == "http")) throw IOException("the APK's URL is not https")
        if (!dir.isDirectory && !dir.mkdirs()) throw IOException("cannot create $dir")
        // Only ever our own files in here: older downloads go.
        val name = "${apk.versionCode}.apk"
        dir.listFiles()?.forEach { f -> if (f.isFile && f.name != name && f.name != "$name.part") f.delete() }
        val done = File(dir, name)
        if (done.isFile) {
            if (UpdateVerify.fileProblem(done, apk, feed.key) == null) return done
            done.delete()
        }
        val part = File(dir, "$name.part")
        if (part.length() > apk.size) part.delete()
        var have = if (part.isFile) part.length() else 0L
        if (have < apk.size) {
            val c = open(apk.url)
            if (have > 0) c.setRequestProperty("Range", "bytes=$have-")
            try {
                val status = c.responseCode
                val append = when {
                    have > 0 && status == HttpURLConnection.HTTP_PARTIAL &&
                        c.getHeaderField("Content-Range")?.startsWith("bytes $have-") == true -> true
                    status == HttpURLConnection.HTTP_OK -> false
                    else -> throw IOException("the download answered HTTP $status")
                }
                if (!append) have = 0
                try {
                    RandomAccessFile(part, "rw").use { out ->
                        out.setLength(have)
                        out.seek(have)
                        c.inputStream.use { input -> copy(input, out, have, apk.size, progress, cancelled) }
                    }
                } catch (e: IOException) {
                    // A dropped connection keeps the part for the next try;
                    // a file that is not the artifact does not.
                    if (e.message == TOO_LARGE) part.delete()
                    throw e
                }
            } finally {
                c.disconnect()
            }
        }
        val problem = UpdateVerify.fileProblem(part, apk, feed.key)
        if (problem != null) {
            part.delete()
            throw IOException(problem)
        }
        if (!part.renameTo(done)) throw IOException("cannot move the download into place")
        return done
    }

    private fun copy(
        input: InputStream,
        out: RandomAccessFile,
        start: Long,
        total: Long,
        progress: (Long, Long) -> Unit,
        cancelled: () -> Boolean,
    ) {
        val buf = ByteArray(64 * 1024)
        var n = start
        progress(n, total)
        while (true) {
            if (cancelled()) throw IOException(CANCELLED)
            val r = input.read(buf)
            if (r < 0) break
            n += r
            if (n > total) throw IOException(TOO_LARGE)
            out.write(buf, 0, r)
            progress(n, total)
        }
    }

    private class Response(val status: Int, val body: ByteArray)

    private fun get(url: String, max: Int): Response {
        val c = open(url)
        try {
            val status = c.responseCode
            if (status != 200) return Response(status, ByteArray(0))
            val body = c.inputStream.use { readAtMost(it, max) } ?: throw IOException("$url is larger than $max bytes")
            return Response(status, body)
        } finally {
            c.disconnect()
        }
    }

    private fun open(url: String): HttpURLConnection {
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 15_000
        c.readTimeout = 30_000
        c.useCaches = false
        c.setRequestProperty("Cache-Control", "no-cache")
        c.setRequestProperty("Accept-Encoding", "identity")
        c.setRequestProperty("User-Agent", "mumble-neo-android/${installed.versionName}")
        // Redirects within the same scheme only (HttpURLConnection never
        // crosses http/https); every byte is checked against the signed
        // manifest anyway.
        c.instanceFollowRedirects = true
        return c
    }

    companion object {
        const val BAD_SIGNATURE = "the manifest's signature does not verify"
        const val CANCELLED = "cancelled"
        const val TOO_LARGE = "the download is larger than the manifest says"
        const val MAX_MANIFEST = 1 shl 20
        const val MAX_SIG = 1024

        private fun host(url: String): String = url.substringAfter("://").substringBefore('/')

        /** The whole stream if it is at most max bytes, else null. */
        fun readAtMost(input: InputStream, max: Int): ByteArray? {
            val buf = ByteArray(max + 1)
            var n = 0
            while (n < buf.size) {
                val r = input.read(buf, n, buf.size - n)
                if (r < 0) break
                n += r
            }
            return if (n > max) null else buf.copyOf(n)
        }
    }
}
