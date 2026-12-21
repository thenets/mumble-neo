package org.thenets.mumbleneo.nativeclient.ui

import org.junit.Assert.*
import org.junit.Test
import org.thenets.mumbleneo.nativeclient.AppState
import org.thenets.mumbleneo.nativeclient.Member
import org.thenets.mumbleneo.nativeclient.Settings
import org.thenets.mumbleneo.nativeclient.VoiceTarget

class DockPlanTest {
    private val me = Member(1, "Alex", 1)
    private fun call(user: Member = me, mode: String = "vad", targets: List<VoiceTarget> = emptyList()) =
        AppState(session = 1, members = listOf(user), settings = Settings(micMode = mode, targets = targets))

    @Test fun modeSelectsTheCentreControl() {
        assertFalse(call().dockPlan(0, false, false).push)
        for (mode in listOf("ptt", "ptt-mute")) {
            val dock = call(mode = mode).dockPlan(0, false, false)
            assertTrue(dock.push)
            assertEquals("Hold to talk", dock.hint)
        }
    }

    @Test fun deafenAndServerRestrictionsOverrideTheModeHint() {
        fun hint(user: Member) = call(user).dockPlan(0, false, false).hint
        assertEquals("Voice activity", hint(me))
        assertEquals("Muted", hint(me.copy(selfMute = true)))
        assertEquals("Deafened", hint(me.copy(selfMute = true, selfDeaf = true)))
        assertEquals("You may not speak here", hint(me.copy(suppress = true)))
        assertEquals("Muted by an admin", hint(me.copy(mute = true)))
    }

    @Test fun targetSelectionAndCompactLayouts() {
        val session = call(targets = listOf(VoiceTarget(1, "Alice", "a"), VoiceTarget(4, "Shout", channel = 2)))
        assertNull(call().dockPlan(0, false, false).target)
        assertEquals(4, session.dockPlan(4, false, false).target?.id)
        assertEquals(1, session.dockPlan(9, false, false).target?.id)
        assertTrue(session.dockPlan(1, false, false).full)
        assertFalse(session.dockPlan(1, true, false).full)
        assertFalse(session.dockPlan(1, false, true).full)
    }

    @Test fun onlyTheVisibleConversationIsRead() {
        assertEquals("", visibleConversation(true, "chat", "", false))
        assertEquals("a", visibleConversation(true, "chat", "a", false))
        assertNull(visibleConversation(true, "chat", "a", true))
        assertNull(visibleConversation(false, "chat", "a", false))
        assertNull(visibleConversation(true, "settings", "a", false))
    }
}
