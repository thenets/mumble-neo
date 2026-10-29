package org.thenets.mumbleneo.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceSessionTest {
    /** A clock the test moves by hand. */
    private class FakeTime : VoiceSession.Scheduler {
        var now = 0L
        val timers = mutableListOf<Pair<Long, () -> Unit>>()
        override fun schedule(delayMs: Long, run: () -> Unit): VoiceSession.Cancel {
            val t = (now + delayMs) to run
            timers += t
            return VoiceSession.Cancel { timers.remove(t) }
        }

        fun advance(ms: Long) {
            now += ms
            timers.filter { it.first <= now }.forEach {
                timers.remove(it)
                it.second()
            }
        }
    }

    private class Log : VoiceSession.Effects {
        val events = mutableListOf<String>()
        override fun start(notice: VoiceNotice) {
            events += "start ${notice.text}"
        }

        override fun update(notice: VoiceNotice) {
            events += "update ${notice.text}${if (notice.badge > 0) " (${notice.badge})" else ""}"
        }

        override fun stop() {
            events += "stop"
        }
    }

    private val on = Status(connected = true)
    private val off = Status()

    private fun session(): Triple<VoiceSession, FakeTime, Log> {
        val t = FakeTime()
        val l = Log()
        val s = VoiceSession(t, l)
        s.setServer("s:8443")
        return Triple(s, t, l)
    }

    @Test
    fun startsOnConnectedAndFollowsTheStatus() {
        val (s, _, l) = session()
        s.onStatus(off) // the first status of a load: nothing running, nothing to do
        s.onStatus(on)
        s.onStatus(on) // StrictMode doubles: no change
        s.onStatus(on.copy(muted = true))
        s.onStatus(on.copy(muted = true, deafened = true))
        s.onStatus(on.copy(talking = true))
        assertEquals(
            listOf("start Connected", "update Connected · Muted", "update Connected · Deafened", "update Connected · Talking"),
            l.events,
        )
        assertTrue(s.isRunning)
        assertEquals("mumble-neo · s:8443", s.notice().title)
    }

    @Test
    fun disconnectStopsOnlyAfterTheGrace() {
        val (s, t, l) = session()
        s.onStatus(on)
        s.onStatus(off)
        s.onStatus(off) // a second false does not restart the grace
        assertTrue(s.isRunning)
        assertTrue(s.isReconnecting)
        t.advance(VoiceSession.GRACE_MS - 1)
        assertTrue(s.isRunning)
        t.advance(1)
        assertFalse(s.isRunning)
        assertEquals(listOf("start Connected", "update Reconnecting…", "stop"), l.events)
        assertEquals(0, t.timers.size)
    }

    @Test
    fun reconnectingWithinTheGraceKeepsTheService() {
        val (s, t, l) = session()
        s.onStatus(on)
        s.onStatus(off)
        t.advance(10_000)
        s.onStatus(on)
        t.advance(VoiceSession.GRACE_MS * 2)
        assertTrue(s.isRunning)
        assertFalse(s.isReconnecting)
        assertEquals(listOf("start Connected", "update Reconnecting…", "update Connected"), l.events)
    }

    @Test
    fun endStopsAtOnce() {
        val (s, t, l) = session()
        s.onStatus(on)
        s.onStatus(off)
        s.end()
        assertFalse(s.isRunning)
        assertEquals(0, t.timers.size)
        assertEquals(listOf("start Connected", "update Reconnecting…", "stop"), l.events)
        s.end() // nothing more
        assertEquals(3, l.events.size)
    }

    @Test
    fun anotherServerEndsTheSession() {
        val (s, _, l) = session()
        s.onStatus(on)
        s.setServer("other:1")
        assertFalse(s.isRunning)
        s.onStatus(on)
        assertEquals("mumble-neo · other:1", s.notice().title)
        assertEquals(listOf("start Connected", "stop", "start Connected"), l.events)
    }

    @Test
    fun badgeShowsWhileRunning() {
        val (s, _, l) = session()
        s.onBadge(2) // not running: remembered, nothing shown
        assertEquals(emptyList<String>(), l.events)
        s.onStatus(on)
        assertEquals(2, s.notice().badge)
        s.onBadge(2) // unchanged
        s.onBadge(5)
        s.onBadge(0)
        assertEquals(listOf("start Connected", "update Connected (5)", "update Connected"), l.events)
    }

    @Test
    fun noticeText() {
        assertEquals("Not connected", NoticeText.text(Status()))
        assertEquals("Connected", NoticeText.text(Status(connected = true)))
        assertEquals("Connected · Muted", NoticeText.text(Status(connected = true, muted = true, talking = true)))
        assertEquals("Connected · Deafened", NoticeText.text(Status(connected = true, muted = true, deafened = true)))
        assertEquals("Connected · Talking", NoticeText.text(Status(connected = true, talking = true)))
        assertEquals("Reconnecting…", NoticeText.text(Status(connected = true), reconnecting = true))
        assertEquals("mumble-neo", NoticeText.title(null))
    }
}
