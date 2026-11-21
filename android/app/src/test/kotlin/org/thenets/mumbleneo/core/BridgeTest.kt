package org.thenets.mumbleneo.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class BridgeTest {
    private fun invalid(raw: String?) = assertTrue(raw.toString(), Bridge.parse(raw) is Bridge.Command.Invalid)

    @Test
    fun badge() {
        assertEquals(Bridge.Command.Badge(3), Bridge.parse("""{"m":"badge","a":3}"""))
        assertEquals(Bridge.Command.Badge(0), Bridge.parse("""{"m":"badge","a":-5}"""))
        assertEquals(Bridge.Command.Badge(2), Bridge.parse("""{"m":"badge","a":2.9}"""))
        assertEquals(Bridge.Command.Badge(Bridge.MAX_BADGE), Bridge.parse("""{"m":"badge","a":1e12}"""))
        invalid("""{"m":"badge","a":"3"}""")
        invalid("""{"m":"badge"}""")
    }

    @Test
    fun statusTakesOnlyRealBooleans() {
        assertEquals(
            Bridge.Command.SetStatus(Status(connected = true, muted = true)),
            Bridge.parse("""{"m":"status","a":{"connected":true,"muted":true,"deafened":"yes","talking":1}}"""),
        )
        assertEquals(Bridge.Command.SetStatus(Status()), Bridge.parse("""{"m":"status","a":{}}"""))
        invalid("""{"m":"status","a":true}""")
    }

    @Test
    fun switchServerAndJunk() {
        assertEquals(Bridge.Command.SwitchServer, Bridge.parse("""{"m":"switchServer"}"""))
        invalid(null)
        invalid("")
        invalid("not json")
        invalid("[1,2]")
        invalid("""{"m":"eval","a":"alert(1)"}""")
        invalid("""{"a":1}""")
    }

    @Test
    fun pushToTalkKeyOnlyOffSucceeds() {
        fun result(raw: String): JSONObject {
            val c = Bridge.parse(raw) as Bridge.Command.PushToTalkKey
            val r = JSONObject(c.reply)
            assertEquals(c.id, r.getLong("id"))
            return r.getJSONObject("result")
        }
        val off = result("""{"id":1,"m":"pttKey","a":null}""")
        assertTrue(off.getBoolean("ok"))
        assertFalse(off.has("error"))

        val key = result("""{"id":2,"m":"pttKey","a":"F8"}""")
        assertFalse(key.getBoolean("ok"))
        assertEquals("Global push-to-talk keys are not available on Android", key.getString("error"))

        val bad = result("""{"id":3,"m":"pttKey","a":42}""")
        assertFalse(bad.getBoolean("ok"))
        assertEquals("the key must be a string or null", bad.getString("error"))

        val none = result("""{"id":4,"m":"pttKey"}""")
        assertFalse(none.getBoolean("ok"))

        invalid("""{"m":"pttKey","a":null}""")
    }

    @Test
    fun save() {
        val data = Base64.getEncoder().encodeToString(byteArrayOf(1, 2, 3))
        val c = Bridge.parse("""{"m":"save","a":{"name":"cat.png","type":"image/png","data":"$data"}}""")
        assertEquals(Bridge.Command.Save("cat.png", "image/png", byteArrayOf(1, 2, 3)), c)

        val odd = Bridge.parse("""{"m":"save","a":{"name":"../../etc/x","type":"<b>","data":"$data"}}""") as Bridge.Command.Save
        assertEquals(".._.._etc_x".trim('.'), odd.name)
        assertEquals("application/octet-stream", odd.mime)

        assertEquals(Bridge.Command.SaveFailed("x.webm"), Bridge.parse("""{"m":"save","a":{"name":"x.webm","error":true}}"""))
        invalid("""{"m":"save","a":{"name":"x","data":"%%%"}}""")
        invalid("""{"m":"save","a":{"name":"x"}}""")
        invalid("""{"m":"save"}""")
    }

    @Test
    fun safeFileNames() {
        assertEquals("a_b_c.png", Bridge.safeFileName("a/b\\c.png"))
        assertEquals("mumble-neo-download.png", Bridge.safeFileName("", "image/png"))
        assertEquals("mumble-neo-download", Bridge.safeFileName("...", ""))
        assertEquals("x_y", Bridge.safeFileName("x\u0000y"))
        val long = Bridge.safeFileName("a".repeat(300) + ".jpeg")
        assertEquals(120, long.length)
        assertTrue(long.endsWith(".jpeg"))
    }

    @Test
    fun scriptCarriesTheContract() {
        val js = BridgeScript.source("1.2.3")
        assertTrue(js.contains("version: \"1.2.3\""))
        assertTrue(js.contains("platform: 'android'"))
        for (m in listOf("onPushToTalk", "setPushToTalkKey", "setBadge", "setStatus", "switchServer", "onBackground")) assertTrue(m, js.contains("$m("))
        // The background call names the function the shim defines.
        assertTrue(js.contains("'__neoAndroidBackground'"))
        assertTrue(BridgeScript.BACKGROUND.contains("window.__neoAndroidBackground && window.__neoAndroidBackground()"))
        assertTrue(js.contains("globalThis.${Bridge.CHANNEL}"))
        assertTrue(js.contains("window !== window.top"))
        // A version string cannot break out of the literal.
        assertTrue(BridgeScript.source("1\"; alert(1); \"").contains("version: \"1\\\"; alert(1); \\\"\""))
        assertTrue(BridgeScript.saveUrl("blob:https://s/x'\"", "a\".png").contains("\"blob:https://s/x'\\\"\""))
    }

    @Test
    fun fileAccept() {
        val ext = mapOf("png" to "image/png", "jpg" to "image/jpeg")
        assertEquals(listOf("image/*"), FileAccept.mimeTypes(arrayOf("image/*")) { ext[it] })
        assertEquals(listOf("image/png", "image/jpeg"), FileAccept.mimeTypes(arrayOf(".png,.jpg", "image/png")) { ext[it] })
        assertEquals(listOf("*/*"), FileAccept.mimeTypes(arrayOf(".xyz")) { ext[it] })
        assertEquals(listOf("*/*"), FileAccept.mimeTypes(arrayOf("")) { ext[it] })
        assertEquals(listOf("*/*"), FileAccept.mimeTypes(null) { ext[it] })
    }
}
