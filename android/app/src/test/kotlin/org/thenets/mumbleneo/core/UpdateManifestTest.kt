package org.thenets.mumbleneo.core

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateManifestTest {
    private val v = UpdateVectors
    private val sample get() = v.bytes("sample-manifest.json")
    private val app = Installed("org.thenets.mumbleneo", 1000, "0.1.0")

    private fun edit(change: (JSONObject) -> Unit): ByteArray {
        val o = JSONObject(String(sample, Charsets.UTF_8))
        change(o)
        return o.toString().toByteArray()
    }

    private fun apkOf(o: JSONObject): JSONObject {
        val a = o.getJSONArray("artifacts")
        return (0 until a.length()).map { a.getJSONObject(it) }.first { it.getString("platform") == "android" }
    }

    @Test
    fun parsesTheDistToolsOutput() {
        val m = UpdateManifest.parse(sample, "mumble-neo", "beta")
        assertEquals("0.2.0", m.version)
        assertEquals(42L, m.build)
        assertEquals("Test vector for the Android updater.", m.notes)
        assertEquals(2, m.artifacts.size)
        val apk = UpdateManifest.pick(m.artifacts, "arm64")!!
        assertEquals("mumble-neo-0.2.0.apk", apk.name)
        assertEquals("org.thenets.mumbleneo", apk.androidPackage)
        assertEquals(2000L, apk.versionCode)
        assertEquals(444905L, apk.size)
        assertEquals("https://dist.example.test/mumble-neo/releases/0.2.0/mumble-neo-0.2.0.apk", apk.url)
        assertEquals(64, apk.signature.size)
    }

    @Test
    fun parsesTheRealBetaManifest() {
        val m = UpdateManifest.parse(v.bytes("beta-manifest.json"), "mumble-neo", "beta")
        assertEquals("0.1.0", m.version)
        assertEquals(8, m.artifacts.size)
        val apk = UpdateManifest.pick(m.artifacts, UpdateManifest.archOf("arm64-v8a"))!!
        assertEquals(1000L, apk.versionCode)
        // 0.1.0 installed: nothing newer. An older build: offered.
        assertEquals(UpdateCheck.Outcome.UpToDate("0.1.0"), UpdateCheck.evaluate(m, app, "arm64"))
        val old = UpdateCheck.evaluate(m, app.copy(versionCode = 999), "arm64")
        assertTrue(old is UpdateCheck.Outcome.Available)
    }

    @Test
    fun refusesOtherSchemasAppsAndChannels() {
        assertThrows(UpdateManifest.Invalid::class.java) { UpdateManifest.parse(sample, "mumble-neo", "stable") }
        assertThrows(UpdateManifest.Invalid::class.java) { UpdateManifest.parse(sample, "other-app", "beta") }
        assertThrows(UpdateManifest.Invalid::class.java) { UpdateManifest.parse(edit { it.put("schema", 2) }, "mumble-neo", "beta") }
        assertThrows(UpdateManifest.Invalid::class.java) { UpdateManifest.parse(edit { it.put("schema", "1") }, "mumble-neo", "beta") }
        assertThrows(UpdateManifest.Invalid::class.java) { UpdateManifest.parse(edit { it.remove("schema") }, "mumble-neo", "beta") }
        assertThrows(UpdateManifest.Invalid::class.java) { UpdateManifest.parse(edit { it.remove("artifacts") }, "mumble-neo", "beta") }
        assertThrows(UpdateManifest.Invalid::class.java) { UpdateManifest.parse(edit { it.remove("version") }, "mumble-neo", "beta") }
        assertThrows(UpdateManifest.Invalid::class.java) { UpdateManifest.parse("[1]".toByteArray(), "mumble-neo", "beta") }
        assertThrows(UpdateManifest.Invalid::class.java) { UpdateManifest.parse("{".toByteArray(), "mumble-neo", "beta") }
    }

    @Test
    fun ignoresUnknownFieldsAndSkipsArtifactsItCannotUse() {
        val m = UpdateManifest.parse(
            edit {
                it.put("critical", true)
                it.put("future", JSONObject().put("x", 1))
                apkOf(it).put("min_os", "15")
                it.getJSONArray("artifacts")
                    .put(JSONObject().put("platform", "android").put("kind", "aab").put("arch", "universal"))
                    .put(JSONObject().put("platform", "android").put("kind", "apk").put("sha256", "nothex"))
            },
            "mumble-neo", "beta",
        )
        assertEquals(2, m.artifacts.size)
        assertEquals("mumble-neo-0.2.0.apk", UpdateManifest.pick(m.artifacts, "universal")!!.name)
        // An Android artifact without its android object is not usable.
        val noAndroid = UpdateManifest.parse(edit { apkOf(it).remove("android") }, "mumble-neo", "beta")
        assertNull(UpdateManifest.pick(noAndroid.artifacts, "arm64"))
        assertEquals(UpdateCheck.Outcome.NoAndroid("0.2.0"), UpdateCheck.evaluate(noAndroid, app, "arm64"))
        val badSig = UpdateManifest.parse(edit { apkOf(it).put("signature", "AAAA") }, "mumble-neo", "beta")
        assertNull(UpdateManifest.pick(badSig.artifacts, "arm64"))
    }

    @Test
    fun picksTheExactArchThenUniversalThenTheFirst() {
        val base = UpdateManifest.parse(sample, "mumble-neo", "beta").artifacts.first { it.platform == "android" }
        val uni = base.copy(name = "uni")
        val arm = base.copy(arch = "arm64", name = "arm")
        val x86 = base.copy(arch = "x86_64", name = "x86")
        val uni2 = base.copy(name = "uni2")
        val list = listOf(uni, x86, arm, uni2, base.copy(platform = "linux", arch = "arm64", name = "linux"))
        assertEquals("arm", UpdateManifest.pick(list, "arm64")!!.name)
        assertEquals("x86", UpdateManifest.pick(list, "x86_64")!!.name)
        assertEquals("uni", UpdateManifest.pick(list, "universal")!!.name)
        assertEquals("uni", UpdateManifest.pick(listOf(x86, uni), "arm64")!!.name)
        assertNull(UpdateManifest.pick(listOf(x86), "arm64"))
        assertNull(UpdateManifest.pick(listOf(base.copy(kind = "aab")), "arm64"))
        assertEquals("arm64", UpdateManifest.archOf("arm64-v8a"))
        assertEquals("x86_64", UpdateManifest.archOf("x86_64"))
        assertEquals("universal", UpdateManifest.archOf("armeabi-v7a"))
        assertEquals("universal", UpdateManifest.archOf(null))
    }

    @Test
    fun comparesVersionCodesNotVersions() {
        val m = UpdateManifest.parse(sample, "mumble-neo", "beta")
        val newer = UpdateCheck.evaluate(m, app, "arm64") as UpdateCheck.Outcome.Available
        assertEquals("0.2.0", newer.version)
        assertEquals(2000L, newer.versionCode)
        assertEquals(UpdateCheck.Outcome.UpToDate("0.2.0"), UpdateCheck.evaluate(m, app.copy(versionCode = 2000), "arm64"))
        assertEquals(UpdateCheck.Outcome.UpToDate("0.2.0"), UpdateCheck.evaluate(m, app.copy(versionCode = 5000), "arm64"))
        // The manifest's build (42) is not what Android compares.
        assertTrue(UpdateCheck.evaluate(m, app.copy(versionCode = 100), "arm64") is UpdateCheck.Outcome.Available)
    }

    @Test
    fun refusesAnApkForAnotherPackageWhateverItsVersion() {
        val m = UpdateManifest.parse(sample, "mumble-neo", "beta")
        val e = assertThrows(UpdateManifest.Invalid::class.java) {
            UpdateCheck.evaluate(m, app.copy(packageName = "org.thenets.mumbleneo.debug"), "arm64")
        }
        assertTrue(e.message!!.contains("org.thenets.mumbleneo.debug"))
        val other = UpdateManifest.parse(edit { apkOf(it).getJSONObject("android").put("package", "com.evil") }, "mumble-neo", "beta")
        assertThrows(UpdateManifest.Invalid::class.java) { UpdateCheck.evaluate(other, app.copy(versionCode = 1), "arm64") }
    }

    @Test
    fun fetchesOnlyHttpsUnlessTheFeedIsALocalHttpOverride() {
        val http = UpdateManifest.parse(
            edit { apkOf(it).put("url", "http://10.0.2.2:8765/mumble-neo/releases/0.2.0/mumble-neo-0.2.0.apk") },
            "mumble-neo", "beta",
        )
        assertThrows(UpdateManifest.Invalid::class.java) { UpdateCheck.evaluate(http, app, "arm64") }
        assertTrue(UpdateCheck.evaluate(http, app, "arm64", allowHttp = true) is UpdateCheck.Outcome.Available)
        val ftp = UpdateManifest.parse(edit { apkOf(it).put("url", "ftp://x/y.apk") }, "mumble-neo", "beta")
        assertThrows(UpdateManifest.Invalid::class.java) { UpdateCheck.evaluate(ftp, app, "arm64", allowHttp = true) }
        val huge = UpdateManifest.parse(edit { apkOf(it).put("size", UpdateManifest.MAX_APK_BYTES + 1) }, "mumble-neo", "beta")
        assertThrows(UpdateManifest.Invalid::class.java) { UpdateCheck.evaluate(huge, app, "arm64") }
    }

    @Test
    fun notesAreBounded() {
        val m = UpdateManifest.parse(edit { it.put("notes", "x".repeat(10_000)) }, "mumble-neo", "beta")
        assertEquals(4000, m.notes.length)
        val none = UpdateManifest.parse(edit { it.remove("notes") }, "mumble-neo", "beta")
        assertEquals("", none.notes)
        assertEquals(JSONArray::class.java, JSONObject(String(sample)).get("artifacts").javaClass)
    }
}
