package org.thenets.mumbleneo.core

import com.sun.net.httpserver.HttpServer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

/** UpdateClient against a local HTTP server (the JDK's), with the dist-made vector. */
class UpdateClientTest {
    private val v = UpdateVectors
    private lateinit var server: HttpServer
    private lateinit var dir: File
    private val files = mutableMapOf<String, ByteArray>()
    private val hits = mutableMapOf<String, AtomicInteger>()
    private val ranges = mutableListOf<String?>()

    /** Serve a different body on the first n requests of a path. */
    private val firstBodies = mutableMapOf<String, ArrayDeque<ByteArray>>()
    private var honourRange = true
    private var status: Int? = null

    private val app = Installed("org.thenets.mumbleneo", 1000, "0.1.0")
    private val base get() = "http://127.0.0.1:${server.address.port}"
    private val feed get() = UpdateFeed("$base/mumble-neo", v.sampleKey, overridden = true)
    private val sleeps = mutableListOf<Long>()
    private fun client() = UpdateClient(feed, app, "arm64", retryDelayMs = 3000, sleep = { sleeps += it })

    @Before
    fun up() {
        dir = Files.createTempDirectory("updclient").toFile()
        server = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0)
        server.createContext("/") { ex ->
            val path = ex.requestURI.path
            hits.getOrPut(path) { AtomicInteger() }.incrementAndGet()
            val forced = status
            val body = firstBodies[path]?.removeFirstOrNull() ?: files[path]
            if (forced != null || body == null) {
                ex.sendResponseHeaders(forced ?: 404, -1)
                ex.close()
                return@createContext
            }
            val range = ex.requestHeaders.getFirst("Range")
            ranges += range
            val from = Regex("^bytes=(\\d+)-$").matchEntire(range ?: "")?.groupValues?.get(1)?.toInt()
            if (honourRange && from != null && from < body.size) {
                ex.responseHeaders.add("Content-Range", "bytes $from-${body.size - 1}/${body.size}")
                ex.sendResponseHeaders(206, (body.size - from).toLong())
                ex.responseBody.use { it.write(body, from, body.size - from) }
            } else {
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
        }
        server.start()
    }

    @After
    fun down() {
        server.stop(0)
        dir.deleteRecursively()
    }

    private fun publishSample() {
        files["/mumble-neo/beta/manifest.json"] = v.bytes("sample-manifest.json")
        files["/mumble-neo/beta/manifest.json.sig"] = v.bytes("sample-manifest.json.sig")
    }

    @Test
    fun aReplayedSignedManifestIsRejectedForItsChannel() {
        publishSample()
        val checked = client().check(UpdateChannel.BETA) as UpdateClient.Check.Done
        val settings = UpdateSettings().rememberBuild(UpdateChannel.BETA, checked.build + 1)
        val reloaded = UpdateSettings.fromJson(settings.toJson()).forInstalled(2000)
        assertEquals(0L, reloaded.latestBuild(UpdateChannel.STABLE))
        val result = client().check(UpdateChannel.BETA, reloaded.latestBuild(UpdateChannel.BETA))
        assertTrue(result.toString(), result is UpdateClient.Check.Rejected && "older than" in result.why)
        assertTrue(client().check(UpdateChannel.BETA, checked.build) is UpdateClient.Check.Done)
        assertTrue(sleeps.isEmpty())
    }

    @Test
    fun anUnpublishedChannelIsNoReleases() {
        assertEquals(UpdateClient.Check.NoReleases, client().check(UpdateChannel.STABLE))
        status = 410
        assertEquals(UpdateClient.Check.NoReleases, client().check(UpdateChannel.STABLE))
    }

    @Test
    fun aServerErrorOrNoServerIsAFailure() {
        status = 503
        assertTrue(client().check(UpdateChannel.BETA) is UpdateClient.Check.Failed)
        status = null
        publishSample()
        files.remove("/mumble-neo/beta/manifest.json.sig")
        assertTrue(client().check(UpdateChannel.BETA) is UpdateClient.Check.Failed)
        server.stop(0)
        val r = client().check(UpdateChannel.BETA)
        assertTrue(r.toString(), r is UpdateClient.Check.Failed)
    }

    @Test
    fun aSignedManifestWithANewerApkIsAnUpdate() {
        publishSample()
        val r = client().check(UpdateChannel.BETA) as UpdateClient.Check.Done
        val a = r.outcome as UpdateCheck.Outcome.Available
        assertEquals(2000L, a.versionCode)
        assertEquals("0.2.0", a.version)
        assertTrue(sleeps.isEmpty())
    }

    @Test
    fun aBadSignatureIsRetriedOnceThenRefused() {
        publishSample()
        files["/mumble-neo/beta/manifest.json.sig"] = v.bytes("beta-manifest.json.sig")
        val r = client().check(UpdateChannel.BETA)
        assertEquals(UpdateClient.Check.Rejected(UpdateClient.BAD_SIGNATURE), r)
        assertEquals(2, hits["/mumble-neo/beta/manifest.json"]!!.get())
        assertEquals(listOf(3000L), sleeps)
    }

    @Test
    fun aManifestCaughtMidPublishPassesOnTheRetry() {
        publishSample()
        // The first read sees the new manifest with the old signature.
        firstBodies["/mumble-neo/beta/manifest.json.sig"] = ArrayDeque(listOf(v.bytes("beta-manifest.json.sig")))
        val r = client().check(UpdateChannel.BETA)
        assertTrue(r.toString(), r is UpdateClient.Check.Done)
        assertEquals(listOf(3000L), sleeps)
    }

    @Test
    fun theManifestMustBeForThisChannelAndPackage() {
        // The beta manifest served as stable: signed, but for another channel.
        files["/mumble-neo/stable/manifest.json"] = v.bytes("sample-manifest.json")
        files["/mumble-neo/stable/manifest.json.sig"] = v.bytes("sample-manifest.json.sig")
        val r = client().check(UpdateChannel.STABLE)
        assertTrue(r.toString(), r is UpdateClient.Check.Rejected && r.why.contains("channel"))
        assertEquals(1, hits["/mumble-neo/stable/manifest.json"]!!.get())

        publishSample()
        val debug = UpdateClient(feed, app.copy(packageName = "org.thenets.mumbleneo.debug"), "arm64", sleep = {})
        val d = debug.check(UpdateChannel.BETA)
        assertTrue(d.toString(), d is UpdateClient.Check.Rejected && d.why.contains("org.thenets.mumbleneo.debug"))
    }

    @Test
    fun anOversizedManifestIsAFailure() {
        files["/mumble-neo/beta/manifest.json"] = ByteArray(UpdateClient.MAX_MANIFEST + 1)
        files["/mumble-neo/beta/manifest.json.sig"] = v.bytes("sample-manifest.json.sig")
        assertTrue(client().check(UpdateChannel.BETA) is UpdateClient.Check.Failed)
    }

    /** The 44-byte zip of the vector, as if it were the APK (its signature is the dist tool's). */
    private fun artifact(): UpdateManifest.Artifact {
        val zip = UpdateManifest.parse(v.bytes("sample-manifest.json"), "mumble-neo", "beta").artifacts.first { it.platform == "windows" }
        files["/r/app.apk"] = v.bytes("sample-artifact.zip")
        return zip.copy(platform = "android", kind = "apk", url = "$base/r/app.apk", androidPackage = app.packageName, versionCode = 2000)
    }

    @Test
    fun downloadsAndChecksTheApk() {
        val a = artifact()
        val seen = mutableListOf<Long>()
        File(dir, "1500.apk").writeText("an older download")
        val f = client().download(a, dir, progress = { done, total -> seen += done; assertEquals(44L, total) })
        assertEquals("2000.apk", f.name)
        assertArrayEquals(v.bytes("sample-artifact.zip"), f.readBytes())
        assertEquals(44L, seen.last())
        assertFalse(File(dir, "1500.apk").exists())
        // Already there and good: not fetched again.
        client().download(a, dir)
        assertEquals(1, hits["/r/app.apk"]!!.get())
    }

    @Test
    fun resumesAPartialDownload() {
        val a = artifact()
        File(dir, "2000.apk.part").writeBytes(v.bytes("sample-artifact.zip").copyOf(20))
        val f = client().download(a, dir)
        assertArrayEquals(v.bytes("sample-artifact.zip"), f.readBytes())
        assertEquals(listOf<String?>("bytes=20-"), ranges)
    }

    @Test
    fun startsOverWhenTheServerIgnoresTheRange() {
        honourRange = false
        val a = artifact()
        File(dir, "2000.apk.part").writeBytes(ByteArray(20) { 7 })
        val f = client().download(a, dir)
        assertArrayEquals(v.bytes("sample-artifact.zip"), f.readBytes())
    }

    @Test
    fun aDownloadThatDoesNotMatchIsDeletedAndRefused() {
        val a = artifact()
        val wrong = v.bytes("sample-artifact.zip").copyOf()
        wrong[0] = (wrong[0] + 1).toByte()
        files["/r/app.apk"] = wrong
        val e = assertThrows(IOException::class.java) { client().download(a, dir) }
        assertTrue(e.message!!.contains("SHA-256"))
        assertEquals(0, dir.listFiles()!!.size)

        // A stale partial file with wrong bytes: resumed, fails the hash, deleted;
        // the next try starts clean and succeeds.
        files["/r/app.apk"] = v.bytes("sample-artifact.zip")
        File(dir, "2000.apk.part").writeBytes(ByteArray(20) { 9 })
        assertThrows(IOException::class.java) { client().download(a, dir) }
        assertFalse(File(dir, "2000.apk.part").exists())
        assertArrayEquals(v.bytes("sample-artifact.zip"), client().download(a, dir).readBytes())

        // Longer than the manifest says.
        File(dir, "2000.apk").delete()
        files["/r/app.apk"] = v.bytes("sample-artifact.zip") + byteArrayOf(1, 2)
        assertThrows(IOException::class.java) { client().download(a, dir) }
        assertEquals(0, dir.listFiles()!!.size)
    }

    @Test
    fun refusesAPlainHttpApkFromTheRealFeed() {
        val a = artifact()
        val c = UpdateClient(UpdateFeed("https://dist.thenets.org/mumble-neo", v.siteKey, false), app, "arm64")
        assertThrows(IOException::class.java) { c.download(a, dir) }
        assertEquals(null, hits["/r/app.apk"])
    }

    @Test
    fun canBeCancelled() {
        val a = artifact()
        val e = assertThrows(IOException::class.java) { client().download(a, dir, cancelled = { true }) }
        assertEquals(UpdateClient.CANCELLED, e.message)
    }
}
