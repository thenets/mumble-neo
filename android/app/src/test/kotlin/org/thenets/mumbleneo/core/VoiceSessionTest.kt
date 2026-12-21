package org.thenets.mumbleneo.core

import org.junit.Assert.assertEquals
import org.junit.Test

class VoiceSessionTest {
    @Test fun notificationReflectsCallState() {
        val talking = Status(connected = true, talking = true)
        assertEquals("Not connected", NoticeText.text(Status()))
        assertEquals("Connected", NoticeText.text(Status(connected = true)))
        assertEquals("Connected · Talking", NoticeText.text(talking))
        assertEquals("Connected · Muted", NoticeText.text(talking.copy(muted = true)))
        assertEquals("Connected · Deafened", NoticeText.text(talking.copy(muted = true, deafened = true)))
        assertEquals("Reconnecting…", NoticeText.text(talking, reconnecting = true))
        assertEquals("mumble-neo · example.org", NoticeText.title("example.org"))
    }
}
