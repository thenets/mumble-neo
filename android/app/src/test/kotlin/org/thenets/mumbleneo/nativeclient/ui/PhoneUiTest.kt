package org.thenets.mumbleneo.nativeclient.ui

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.thenets.mumbleneo.nativeclient.Channel

class PhoneUiTest {
    @Test
    fun credentialsBindToTheNormalizedServerAndPort() {
        assertEquals("voice.example.com", credentialServer("https://Voice.Example.com:443/path"))
        assertEquals("voice.example.com:8443", credentialServer("voice.example.com:8443"))
    }

    @Test
    fun overflowCapsUnreadBadge() {
        assertNull(badgeText(0))
        assertEquals("99", badgeText(99))
        assertEquals("99+", badgeText(100))
    }

    @Test
    fun rosterOrdersSiblingsAndKeepsChildrenAtTheirActualDepth() {
        val channels = listOf(
            Channel(3, "AFK", 2),
            Channel(4, "Music", 0, position = 2),
            Channel(0, "Root"),
            Channel(2, "Gaming", 0, position = 1),
            Channel(1, "Lobby", 0),
        )
        assertEquals(listOf(0 to 0, 1 to 1, 2 to 1, 3 to 2, 4 to 1),
            channelTree(channels).map { (channel, depth) -> channel.id to depth })
    }

    @Test
    fun partiallySyncedAndCyclicChannelsAppearOnce() {
        val channels = listOf(Channel(6, "Orphan", 100), Channel(1, "Alpha", 2), Channel(2, "Beta", 1))
        assertEquals(listOf(6 to 0, 1 to 0, 2 to 1),
            channelTree(channels).map { (channel, depth) -> channel.id to depth })
    }

    @Test
    fun linkedChannelAudienceIncludesReverseAndTransitiveLinks() {
        val channels = listOf(Channel(1, "Lobby"), Channel(2, "Music", links = setOf(1)),
            Channel(3, "Gaming", links = setOf(2)), Channel(4, "AFK"))
        assertEquals(setOf(1, 2, 3), channelAudience(channels, 1))
    }

    @Test
    fun mentionUsesCaretAndIgnoresEmailAddresses() {
        assertEquals("Alice", mentionQuery(TextFieldValue("Hello @Alice later", selection = TextRange(12))))
        assertNull(mentionQuery(TextFieldValue("me@example.com", selection = TextRange(14))))
        assertNull(mentionQuery(TextFieldValue("@Alice", selection = TextRange(1, 6))))
    }

    @Test
    fun lossUsesTheSumOfLostAndReceivedPackets() {
        assertEquals(2f, packetLoss(2, 98), 0.001f)
        assertEquals(0f, packetLoss(0, 0), 0.001f)
    }

    @Test
    fun markdownPreviewKeepsLinkTextAndDropsInlineSyntax() {
        assertEquals("Try the instructions or use make dev.",
            markdown("Try **the [instructions](https://voice.example.com)** or use `make dev`.").text)
    }
}
