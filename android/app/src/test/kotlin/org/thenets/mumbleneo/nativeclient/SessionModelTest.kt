package org.thenets.mumbleneo.nativeclient

import neo.v1.Neo
import org.junit.Assert.*
import org.junit.Test

class SessionModelTest {
    private val self = Member(1, "Lee", 2, "self", listening = setOf(1, 3), selfMute = true)
    private val peer = Member(2, "Ana", 2, "peer", volume = 0.5f, localMute = true)
    private val call = AppState(session = 1, joined = true, members = listOf(self, peer),
        channels = listOf(Channel(0, "Root"), Channel(1, "One", 0), Channel(2, "Two", 0), Channel(3, "Three", 0)))

    @Test fun pinsAndAccountCodes() {
        val bytes = ByteArray(32) { (it + 128).toByte() }
        val pin = bytes.joinToString(":") { "%02X".format(it) }
        val opts = connectOptions("example.org", "Lee", "pass", " abcde-fghj2 ", listOf("private"), pin)
        assertArrayEquals(bytes, opts.getPinnedCertSha256(0).toByteArray())
        assertTrue(opts.e2Ee && opts.autoReconnect)
        assertEquals("abcde-fghj2", opts.linkCode)
        assertEquals("", opts.adminToken)
        assertEquals(listOf("private"), opts.tokensList)
        assertThrows(IllegalArgumentException::class.java) { "01:02".pinBytes() }
        val admin = connectOptions("example.org", "Lee", "", " 0123456789 ", emptyList(), null)
        assertEquals("", admin.linkCode)
        assertEquals("0123456789", admin.adminToken)
        assertEquals(0, admin.pinnedCertSha256Count)
    }

    @Test fun memberDeltasKeepUnspecifiedFieldsAndLocalControls() {
        val updated = call.member(Neo.UserState.newBuilder().setSession(2).setMute(true).build())
        assertEquals(peer.copy(mute = true), updated.members.single { it.session == 2 })
        val change = Neo.UserState.newBuilder().setSession(1).addListeningAdd(0)
            .addListeningRemove(1).setSelfMute(false).build()
        assertEquals(self.copy(selfMute = false, listening = setOf(0, 3)), updated.member(change).me)
    }

    @Test fun channelDeltasKeepExistingNamesAndPermissions() {
        val first = call.channel(Neo.ChannelState.newBuilder().setChannelId(1).addLinks(2).build())
        val changed = first.channel(Neo.ChannelState.newBuilder().setChannelId(1).addLinksRemove(2)
            .addLinksAdd(3).setCanEnter(false).build())
        assertEquals(Channel(1, "One", 0, links = setOf(3), canEnter = false), changed.channels.single { it.id == 1 })
    }

    @Test fun unreadIsConversationSpecific() {
        val room = ChatLine("Ana", "Hello", 123)
        val dm = room.copy(peer = "peer")
        val result = call.append(dm, "").append(room, "").append(room, null)
            .append(dm, "peer").append(dm.copy(mine = true), null).append(room.copy(system = true), null)
        assertEquals(mapOf("peer" to 1, "" to 1), result.unread)
        assertEquals(6, result.messages.size)
    }

    @Test fun reconnectRestoresIndependentlyAndSkipsReusedChannelIds() {
        val fresh = call.copy(session = 7, members = listOf(Member(7, "Lee", 0, "self")),
            channels = call.channels.dropLast(1) + Channel(3, "Other", 0))
        val changes = fresh.restore(call, "Back")
        assertEquals(4, changes.size)
        assertTrue(changes.single { it.hasSelfMute() }.selfMute)
        assertEquals(listOf(1), changes.flatMap { it.listeningAddList })
        assertEquals(2, changes.single { it.hasChannelId() }.channelId)
        assertEquals("Back", changes.single { it.hasComment() }.comment)
        assertTrue(call.restore(call, null).isEmpty())
    }

    @Test fun whisperFollowsFingerprintAndCannotFallBackToRoom() {
        val target = VoiceTarget(4, "Ana", "peer")
        val moved = call.copy(members = listOf(self, peer.copy(session = 10)))
        assertEquals(listOf(10), moved.resolve(target).getTargets(0).sessionsList)
        assertEquals(0, call.copy(members = listOf(self)).resolve(target).targetsCount)
        assertEquals(2, call.resolve(VoiceTarget(3, "Two", channel = 2)).getTargets(0).channelId)
        assertEquals(0, call.resolve(VoiceTarget(3, "Gone", channel = 99)).targetsCount)
    }
}
