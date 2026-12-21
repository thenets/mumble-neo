package org.thenets.mumbleneo.nativeclient

import com.google.protobuf.ByteString
import neo.v1.Neo
import libneo.v1.Libneo
import org.thenets.mumbleneo.core.Trust

internal val Member.peerKey get() = fingerprint.ifBlank { "session:$session" }

internal fun String.pinBytes(): ByteString {
    require(Trust.isFingerprint(this))
    return ByteString.copyFrom(split(':').map { it.toInt(16).toByte() }.toByteArray())
}

internal fun connectOptions(address: String, name: String, password: String, code: String, tokens: List<String>,
                            pin: String?, transport: Int = 0): Libneo.ConnectOptions {
    val builder = Libneo.ConnectOptions.newBuilder().setAddress(address).setUsername(name)
        .setPassword(password).addAllTokens(tokens).setE2Ee(true).setAutoReconnect(true).setTransportValue(transport)
    if (pin != null) builder.addPinnedCertSha256(pin.pinBytes())
    val normalized = code.uppercase().filterNot { it.isWhitespace() || it == '-' }
    if (normalized.matches(Regex("[ABCDEFGHJKMNPQRSTVWXYZ23456789]{10}"))) builder.linkCode = code.trim()
    else if (code.isNotBlank()) builder.adminToken = code.trim()
    return builder.build()
}

internal fun AppState.channel(delta: Neo.ChannelState): AppState {
    val id = delta.channelId
    val old = channels.firstOrNull { it.id == id } ?: Channel(id, "")
    val updated = old.copy(
        name = if (delta.hasName()) delta.name else old.name,
        parent = if (delta.hasParent()) delta.parent else old.parent,
        description = if (delta.hasDescription()) delta.description else old.description,
        position = if (delta.hasPosition()) delta.position else old.position,
        maxUsers = if (delta.hasMaxUsers()) delta.maxUsers else old.maxUsers,
        enterRestricted = if (delta.hasEnterRestricted()) delta.enterRestricted else old.enterRestricted,
        links = (if (delta.linksCount > 0) delta.linksList.toSet() else old.links)
            .plus(delta.linksAddList).minus(delta.linksRemoveList.toSet()),
        canEnter = if (delta.hasCanEnter()) delta.canEnter else old.canEnter,
    )
    return copy(channels = channels.filterNot { it.id == id } + updated)
}

internal fun AppState.member(d: Neo.UserState, local: (Member) -> Member = { it }): AppState {
    val existing = members.find { it.session == d.session }
    val old = existing ?: Member(d.session, "", 0)
    val updated = old.copy(
        name = if (d.hasName()) d.name else old.name,
        fingerprint = if (d.hasFingerprint()) d.fingerprint else old.fingerprint,
        userId = if (d.hasUserId()) d.userId.takeIf { it > 0 } else old.userId,
        channel = if (d.hasChannelId()) d.channelId else old.channel,
        selfMute = if (d.hasSelfMute()) d.selfMute else old.selfMute,
        selfDeaf = if (d.hasSelfDeaf()) d.selfDeaf else old.selfDeaf,
        mute = if (d.hasMute()) d.mute else old.mute,
        deaf = if (d.hasDeaf()) d.deaf else old.deaf,
        suppress = if (d.hasSuppress()) d.suppress else old.suppress,
        priority = if (d.hasPrioritySpeaker()) d.prioritySpeaker else old.priority,
        recording = if (d.hasRecording()) d.recording else old.recording,
        screenSharing = if (d.hasScreenShare()) d.screenShare.shareId != 0 else old.screenSharing,
        classic = if (d.hasBridged()) d.bridged else old.classic,
        camera = if (d.hasCamera()) d.camera.shareId != 0 else old.camera,
        comment = when { d.hasComment() -> d.comment; d.hasCommentHash() -> ""; else -> old.comment },
        avatar = if (d.hasAvatarHash()) null else old.avatar,
        listening = (if (d.listeningCount > 0) d.listeningList.toSet() else old.listening)
            .plus(d.listeningAddList).minus(d.listeningRemoveList.toSet()),
    )
    val user = if (existing == null || updated.fingerprint != old.fingerprint) local(updated) else updated
    return copy(members = members.filterNot { it.session == d.session } + user)
}

internal fun AppState.append(line: ChatLine, reading: String?): AppState {
    val bump = !line.mine && !line.system && reading != line.peer
    return copy(messages = (messages + line).takeLast(1000),
        unread = if (bump) unread + (line.peer to (1 + (unread[line.peer] ?: 0))) else unread)
}

internal fun AppState.restore(previous: AppState, comment: String?): List<Neo.UserStateChange> {
    val before = previous.me ?: return emptyList()
    val now = me ?: return emptyList()
    return buildList {
        if (before.selfMute != now.selfMute || before.selfDeaf != now.selfDeaf)
            add(Neo.UserStateChange.newBuilder().setSelfMute(before.selfMute).setSelfDeaf(before.selfDeaf).build())
        (before.listening - now.listening).forEach { id ->
            val old = previous.channels.find { it.id == id } ?: return@forEach
            if (channels.any { it.id == id && it.parent == old.parent && it.name == old.name })
                add(Neo.UserStateChange.newBuilder().addListeningAdd(id).build())
        }
        if (comment != null && now.comment != comment) add(Neo.UserStateChange.newBuilder().setComment(comment).build())
        if (before.channel != now.channel && channels.any { it.id == before.channel })
            add(Neo.UserStateChange.newBuilder().setChannelId(before.channel).build())
    }
}

internal fun AppState.resolve(target: VoiceTarget): Neo.VoiceTargetSet {
    val builder = Neo.VoiceTargetSet.newBuilder().setId(target.id)
    val destination = Neo.VoiceTargetSet.Target.newBuilder()
    when {
        target.fingerprint.isNotEmpty() -> {
            val match = members.find { it.fingerprint == target.fingerprint } ?: return builder.build()
            destination.addSessions(match.session)
        }
        target.channel != null && channels.any { it.id == target.channel } -> destination.channelId = target.channel
        else -> return builder.build()
    }
    return builder.addTargets(destination).build()
}
