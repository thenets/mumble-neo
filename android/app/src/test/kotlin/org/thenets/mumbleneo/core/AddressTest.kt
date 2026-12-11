package org.thenets.mumbleneo.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// The same cases as the Tauri desktop app's address rules (desktop-tauri/src/address.rs).
class AddressTest {
    @Test
    fun normalizesWhatThePickerAndLinksGive() {
        assertEquals("voice.example.com:8443", Address.normalize("voice.example.com:8443"))
        assertEquals("voice.example.com:8443", Address.normalize("  https://voice.example.com:8443/x?y#z "))
        assertEquals("voice.example.com:8443", Address.normalize("HTTPS://Voice.Example.COM:8443"))
        assertEquals("voice.example.com:8443", Address.normalize("mumble-neo://voice.example.com:8443"))
        assertEquals("voice.example.com:8443", Address.normalize("mumble-neo:voice.example.com:8443"))
        assertEquals("voice.example.com", Address.normalize("voice.example.com"))
        assertEquals("voice.example.com", Address.normalize("voice.example.com:443"))
        assertEquals("192.168.1.10:8443", Address.normalize("192.168.1.10:8443"))
        assertEquals("[::1]:8443", Address.normalize("[::1]:8443"))
        assertEquals("xn--bcher-kva.example:8443", Address.normalize("bücher.example:8443"))
    }

    @Test
    fun refusesWhatIsNotAnAddress() {
        assertNull(Address.normalize(""))
        assertNull(Address.normalize("   "))
        assertNull(Address.normalize(null))
        assertNull(Address.normalize("http://voice.example.com:8443"))
        assertNull(Address.normalize("file:///etc/passwd"))
        assertNull(Address.normalize("javascript://x"))
        assertNull(Address.normalize("user:pw@voice.example.com"))
        assertNull(Address.normalize("https://user@voice.example.com"))
        assertNull(Address.normalize("voice example.com"))
        assertNull(Address.normalize("voice.example.com:99999"))
        assertNull(Address.normalize("voice.example.com:0"))
        assertNull(Address.normalize("https://"))
        assertNull(Address.normalize("a..b"))
    }

    @Test
    fun originsAndPages() {
        assertEquals("https://voice.example.com:8443", Address.originOf("voice.example.com:8443"))
        assertEquals("https://voice.example.com/", Address.pageOf("voice.example.com"))
    }

    @Test
    fun sameOriginIsSchemeHostAndPort() {
        val a = "voice.example.com:8443"
        assertTrue(Address.sameOrigin("https://voice.example.com:8443/", a))
        assertTrue(Address.sameOrigin("https://VOICE.example.com:8443/api/v1/info", a))
        assertFalse(Address.sameOrigin("https://voice.example.com/", a))
        assertFalse(Address.sameOrigin("https://voice.example.com:8444/", a))
        assertFalse(Address.sameOrigin("http://voice.example.com:8443/", a))
        assertFalse(Address.sameOrigin("wss://voice.example.com:8443/", a))
        assertFalse(Address.sameOrigin("https://evil.example:8443/?voice.example.com:8443", a))
        assertFalse(Address.sameOrigin("https://voice.example.com:8443@evil.example/", a))
        assertFalse(Address.sameOrigin("blob:https://voice.example.com:8443/uuid", a))
        assertFalse(Address.sameOrigin("about:blank", a))
        assertFalse(Address.sameOrigin(null, a))
        assertFalse(Address.sameOrigin("https://voice.example.com:8443/", null))
        // 443 is the default either way.
        assertTrue(Address.sameOrigin("https://voice.example.com:443/", "voice.example.com"))
        assertTrue(Address.sameOrigin("https://voice.example.com", "voice.example.com"))
    }

    @Test
    fun deepLinks() {
        assertEquals("voice.example.com:8443", Address.fromDeepLink("mumble-neo://voice.example.com:8443"))
        assertEquals("voice.example.com:8443", Address.fromDeepLink("MUMBLE-NEO://voice.example.com:8443/"))
        assertNull(Address.fromDeepLink("https://voice.example.com:8443"))
        assertNull(Address.fromDeepLink("mumble-neo://"))
        assertNull(Address.fromDeepLink("mumble-neo://http://x"))
        assertNull(Address.fromDeepLink(null))
    }
}
