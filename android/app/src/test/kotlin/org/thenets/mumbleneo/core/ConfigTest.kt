package org.thenets.mumbleneo.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ConfigTest {
    private val fp = Trust.fingerprint("x".toByteArray())

    @Test
    fun touchKeepsMostRecentFirstAndSetsLast() {
        val c = Config().touch("a:1", 1).touch("b:2", 2).touch("a:1", 3)
        assertEquals(listOf("a:1", "b:2"), c.servers.map { it.address })
        assertEquals(3L, c.servers[0].lastUsed)
        assertEquals("a:1", c.last)
    }

    @Test
    fun atMostThirtyServers() {
        var c = Config()
        for (i in 1..40) c = c.touch("s$i:1", i.toLong())
        assertEquals(Config.MAX_SERVERS, c.servers.size)
        assertEquals("s40:1", c.servers.first().address)
    }

    @Test
    fun forgetDropsServerPinAndLast() {
        val c = Config().touch("a:1", 1).pin("a:1", fp).forget("a:1")
        assertEquals(emptyList<Config.Server>(), c.servers)
        assertNull(c.pins["a:1"])
        assertNull(c.last)
    }

    @Test
    fun switchServerClearsLastOnly() {
        val c = Config().touch("a:1", 1).clearLast()
        assertNull(c.last)
        assertEquals(1, c.servers.size)
    }

    @Test
    fun jsonRoundTripAndLenientReading() {
        val c = Config().touch("a:1", 5).pin("a:1", fp)
        assertEquals(c, Config.fromJson(c.toJson()))
        assertEquals(Config(), Config.fromJson(null))
        assertEquals(Config(), Config.fromJson("{broken"))
        val odd = Config.fromJson(
            """{"servers":[{"address":"HTTPS://A:1/"},{"address":"http://no"},{"x":1},{"address":"a:1"}],
               "last":"a:1","pins":{"a:1":"not a fingerprint","b:2":"$fp"}}""",
        )
        assertEquals(listOf("a:1"), odd.servers.map { it.address })
        assertEquals("a:1", odd.last)
        assertEquals(mapOf("b:2" to fp), odd.pins)
        assertNull(Config.fromJson("""{"last":null}""").last)
    }
}
