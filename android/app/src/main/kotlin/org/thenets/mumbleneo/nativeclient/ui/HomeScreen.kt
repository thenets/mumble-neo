package org.thenets.mumbleneo.nativeclient.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Dns
import androidx.compose.material.icons.filled.Hearing
import androidx.compose.material.icons.filled.HeadsetOff
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.LockOpen
import androidx.compose.material.icons.filled.Link
import androidx.compose.material.icons.filled.FiberManualRecord
import androidx.compose.material.icons.automirrored.filled.ScreenShare
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.roundToInt
import org.thenets.mumbleneo.nativeclient.AppState
import org.thenets.mumbleneo.nativeclient.Channel
import org.thenets.mumbleneo.nativeclient.Member
import org.thenets.mumbleneo.nativeclient.PhoneActions

internal const val ClassicWarning = "Not end-to-end encrypted: someone here uses a classic Mumble client, so the server can hear this channel."
internal const val ClassicMember = "Uses a classic Mumble client. The server can hear what this person says and hears."

internal enum class Permission(val bit: Long) {
    Write(0x1), Moderate(0x10), MakeChannel(0x40), Link(0x80), Message(0x200), MakeTemporary(0x400),
    Listen(0x800), Kick(0x10000), Ban(0x20000), Register(0x40000), SelfRegister(0x80000), ResetContent(0x100000),
}

internal fun AppState.can(channel: Int, permission: Permission): Boolean {
    val root = channels.firstOrNull { it.parent == null }?.permissions?.takeIf { it != 0L } ?: 0x3f0e
    val mask = if (permission.bit >= 0x10000) root else channels.find { it.id == channel }?.permissions
        ?.takeIf { it != 0L } ?: root
    return mask and permission.bit == permission.bit
}

internal fun AppState.cameraPeers() = members.filter {
    it.session != session && it.channel == me?.channel && it.camera
}.sortedWith(memberOrder)

private val memberOrder = compareBy<Member> { it.name.lowercase() }.thenBy { it.session }

internal fun AppState.classicAudience(): List<Member> {
    val channel = me?.channel ?: return emptyList()
    val linked = channelAudience(channels, channel)
    return members.filter { it.session != session && it.classic && (it.channel in linked || it.listening.any(linked::contains)) }
        .sortedWith(memberOrder)
}

internal fun channelAudience(channels: List<Channel>, start: Int): Set<Int> {
    val known = channels.mapTo(hashSetOf()) { it.id }
    val links = mutableMapOf<Int, MutableSet<Int>>()
    channels.forEach { channel ->
        channel.links.filter(known::contains).forEach { other ->
            links.getOrPut(channel.id) { mutableSetOf() }.add(other)
            links.getOrPut(other) { mutableSetOf() }.add(channel.id)
        }
    }
    val visited = mutableSetOf(start)
    val pending = ArrayDeque(listOf(start))
    while (pending.isNotEmpty()) {
        links[pending.removeFirst()].orEmpty().forEach { id ->
            if (visited.add(id)) pending.addLast(id)
        }
    }
    return visited
}

internal fun channelTree(channels: List<Channel>): List<Pair<Channel, Int>> {
    val ordered = channels.sortedWith(compareBy<Channel> { it.position }.thenBy { it.name.lowercase() }.thenBy { it.id })
    val children = ordered.groupBy { it.parent }
    val visited = mutableSetOf<Int>()
    val ids = ordered.mapTo(hashSetOf()) { it.id }
    return buildList {
        fun append(channel: Channel, depth: Int) {
            if (!visited.add(channel.id)) return
            add(channel to depth)
            children[channel.id].orEmpty().forEach { append(it, depth + 1) }
        }
        ordered.filter { it.parent == null || it.parent !in ids }.forEach { append(it, 0) }
        ordered.forEach { append(it, 0) }
    }
}

@Composable
internal fun ChatBarButton(unread: Int, action: () -> Unit) {
    Box {
        IconButton(action, Modifier.testTag("open-chat")) {
            Icon(Icons.AutoMirrored.Filled.Chat, if (unread > 0) "Chat, $unread unread" else "Chat",
                tint = MaterialTheme.colorScheme.primary)
        }
        Box(Modifier.align(Alignment.TopEnd).padding(top = 2.dp)) { Badge(unread) }
    }
}

@Composable
internal fun HomeScreen(
    state: AppState,
    actions: PhoneActions,
    openChat: () -> Unit,
    openCameras: () -> Unit,
    openMember: (Int) -> Unit,
    message: (Member) -> Unit,
    dialog: (Overlay) -> Unit,
    shout: (Channel) -> Unit,
    focusCamera: (Int) -> Unit,
) {
    val tree = remember(state.channels) { channelTree(state.channels) }
    val cameras = state.cameraPeers()
    val channelMembers = remember(state.members) { state.members.groupBy { it.channel } }
    val listeners = remember(state.members) {
        state.members.flatMap { user ->
            user.listening.filterNot { it == user.channel }.map { it to user }
        }.groupBy({ it.first }, { it.second })
    }
    val last = state.messages.lastOrNull { !it.system } ?: state.messages.lastOrNull()
    LazyColumn(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
        contentPadding = androidx.compose.foundation.layout.PaddingValues(top = 10.dp, bottom = 12.dp),
    ) {
        item {
            Group {
                EntryRow("Chat", last?.let {
                    val text = markdown(it.text).text.replace('\n', ' ')
                    if (it.system) text else "${it.sender}: $text"
                } ?: "No messages yet", Icons.AutoMirrored.Filled.Chat, openChat) {
                    Badge(state.unread.values.sum())
                }
                if (cameras.isNotEmpty()) {
                    GroupDivider(60)
                    val names = cameras.map { it.name }
                    val summary = when (names.size) {
                        1 -> names.single()
                        2 -> names.joinToString(" and ")
                        3 -> "${names[0]}, ${names[1]} and ${names[2]}"
                        else -> "${names[0]}, ${names[1]} and ${names.size - 2} others"
                    }
                    EntryRow("Cameras", summary, Icons.Default.Videocam, openCameras, Modifier.testTag("open-cameras-row")) {
                        Text("${names.size}", style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
        }
        if (state.classicAudience().isNotEmpty()) item {
            GroupRow(ClassicWarning, Modifier.clip(GroupShape).background(Warning.copy(alpha = 0.14f)),
                icon = Icons.Default.LockOpen, onClick = { dialog(Overlay.Classic) })
        }
        if (tree.isNotEmpty()) item {
            Group("Channels") {
                tree.forEachIndexed { index, (channel, depth) ->
                    if (index > 0) GroupDivider(13)
                    val people = channelMembers[channel.id].orEmpty().sortedWith(memberOrder)
                    ChannelRow(state, channel, depth, people.size, actions, dialog, shout)
                    people.forEach { user ->
                        GroupDivider(40 + 12 * depth.coerceAtMost(5))
                        RosterMember(state, user, depth, actions, openMember, message, dialog, focusCamera)
                    }
                    listeners[channel.id].orEmpty().sortedWith(memberOrder).forEach { user ->
                            GroupDivider()
                            GroupRow(user.name, Modifier.padding(start = (12 * depth.coerceAtMost(5) + 14).dp),
                                subtitle = if (user.session == state.session) "You are listening" else "Listening",
                                icon = Icons.Default.Hearing,
                                onClick = if (user.session == state.session) ({ actions.listen(channel.id) }) else null)
                        }
                }
            }
        }
    }
}

@Composable
private fun EntryRow(title: String, summary: String, icon: ImageVector, action: () -> Unit,
    modifier: Modifier = Modifier, trailing: @Composable () -> Unit) {
    Row(modifier.fillMaxWidth().clickable(role = Role.Button, onClick = action).heightIn(min = 57.dp)
        .padding(horizontal = 13.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(36.dp).clip(RoundedCornerShape(9.dp)).background(Accent.copy(alpha = 0.15f)),
            contentAlignment = Alignment.Center) {
            Icon(icon, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.primary)
        }
        Column(Modifier.weight(1f)) {
            Text(title, fontWeight = FontWeight.SemiBold)
            Text(summary, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        trailing()
        Icon(Icons.Default.ChevronRight, null, Modifier.size(17.dp),
            tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun ChannelRow(state: AppState, channel: Channel, depth: Int, count: Int,
    actions: PhoneActions, dialog: (Overlay) -> Unit, shout: (Channel) -> Unit) {
    var menu by remember(channel.id) { mutableStateOf(false) }
    val here = channel.id == state.me?.channel
    val listening = state.me?.listening?.contains(channel.id) == true
    val root = channel.parent == null
    Box {
        Row(Modifier.fillMaxWidth().background(if (here) Accent.copy(alpha = 0.15f) else Color.Transparent)
            .combinedClickable(role = Role.Button, onLongClickLabel = "Channel options",
                onLongClick = { menu = true }, onClick = { if (channel.canEnter && !here) actions.move(channel.id) })
            .semantics { selected = here }.heightIn(min = 43.dp)
            .padding(start = (13 + 16 * (depth - 1).coerceIn(0, 4)).dp, end = 13.dp, top = 8.dp, bottom = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            val color = if (here) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant
            Icon(if (root) Icons.Default.Dns else Icons.AutoMirrored.Filled.VolumeUp, null, Modifier.size(21.dp), tint = color)
            Text((if (root) state.title() else channel.name).ifBlank { channel.name },
                Modifier.weight(1f, fill = false), color = if (here) color else MaterialTheme.colorScheme.onSurface,
                fontWeight = if (root || here) FontWeight.SemiBold else FontWeight.Normal,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (listening) Icon(Icons.Default.Hearing, "Listening", Modifier.size(16.dp), tint = color)
            if (!channel.canEnter || channel.enterRestricted) Icon(Icons.Default.Lock,
                if (channel.canEnter) "Entering is restricted" else "You may not enter", Modifier.size(14.dp), tint = color)
            if (channel.links.isNotEmpty()) Icon(Icons.Default.Link, "Linked", Modifier.size(14.dp), tint = color)
            Box(Modifier.weight(1f))
            Badge(state.unread["channel:${channel.id}"] ?: if (here) state.unread[""] ?: 0 else 0)
            if (channel.maxUsers > 0 || (!here && count > 0)) {
                Text(if (channel.maxUsers > 0) "$count/${channel.maxUsers}" else count.toString(),
                    style = MaterialTheme.typography.labelMedium, color = color)
            }
        }
        DropdownMenu(menu, { menu = false }) {
            fun perform(action: () -> Unit) { menu = false; action() }
            MenuItem(if (here) "You are here" else "Join channel", channel.canEnter && !here) { perform { actions.move(channel.id) } }
            MenuItem(if (listening) "Stop listening" else "Listen to channel", listening ||
                (!here && state.can(channel.id, Permission.Listen))) { perform { actions.listen(channel.id) } }
            MenuItem("Create subchannel…", state.can(channel.id, Permission.MakeChannel) ||
                state.can(channel.id, Permission.MakeTemporary)) { perform { dialog(Overlay.Deferred("Creating channels")) } }
            MenuItem("Edit channel…", state.can(channel.id, Permission.Write)) { perform { dialog(Overlay.Deferred("Editing channels")) } }
            MenuItem("Link channels…", state.can(channel.id, Permission.Link)) { perform { dialog(Overlay.Deferred("Linking channels")) } }
            MenuItem("Access control…", state.can(channel.id, Permission.Write)) { perform { dialog(Overlay.Deferred("Access control")) } }
            if (root) {
                MenuItem("Server info…") { perform { dialog(Overlay.ServerInfo) } }
                MenuItem("Encryption details…") { perform { dialog(Overlay.Encryption) } }
                if (state.can(channel.id, Permission.Register)) {
                    MenuItem("Registered users…") { perform { dialog(Overlay.Deferred("The registered users list")) } }
                }
                if (state.can(channel.id, Permission.Ban)) {
                    MenuItem("Ban list…") { perform { dialog(Overlay.Deferred("The ban list")) } }
                }
            } else {
                MenuItem("Remove channel", state.can(channel.id, Permission.Write)) { perform { dialog(Overlay.RemoveChannel(channel.id)) } }
            }
            MenuItem("Shout to Channel") { perform { shout(channel) } }
        }
    }
}

@Composable
internal fun MenuItem(title: String, enabled: Boolean = true, action: () -> Unit) =
    DropdownMenuItem(text = { Text(title) }, onClick = action, enabled = enabled)

@Composable
private fun RosterMember(state: AppState, user: Member, depth: Int, actions: PhoneActions,
    openMember: (Int) -> Unit, message: (Member) -> Unit, dialog: (Overlay) -> Unit, focusCamera: (Int) -> Unit) {
    var menu by remember(user.session) { mutableStateOf(false) }
    val own = user.session == state.session
    val talking = if (own) state.talking else user.talking
    val canModerate = state.can(user.channel, Permission.Moderate)
    Box {
        Row(
            Modifier.fillMaxWidth().testTag("member-${user.name}").combinedClickable(
                role = Role.Button, onLongClickLabel = "Member options", onLongClick = { menu = true },
                onClick = { openMember(user.session) },
            ).heightIn(min = 46.dp).padding(start = (18 + 16 * depth.coerceIn(0, 4)).dp, end = 13.dp,
                top = 5.dp, bottom = 5.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Avatar(user, talking, 30)
            Text(user.name, color = if (own) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                fontWeight = if (own) FontWeight.SemiBold else FontWeight.Normal, maxLines = 1,
                overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
            if (own) Text("(you)", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (user.classic) Text("Classic", Modifier.clip(CircleShape).background(Warning.copy(alpha = 0.15f))
                .padding(horizontal = 5.dp, vertical = 1.dp), style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
            Box(Modifier.weight(1f))
            if (!own) Badge(state.unread[user.chatKey()] ?: 0)
            if (user.localMute) Icon(Icons.Default.HeadsetOff, "Muted for you", Modifier.size(14.dp), tint = Danger)
            else if (user.volume != 1f) Text("${(user.volume * 100).roundToInt()}%",
                style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            val camera = when {
                own && user.camera -> actions::camera
                user.camera && user.channel == state.me?.channel -> ({ focusCamera(user.session) })
                else -> null
            }
            UserGlyphs(user, camera)
        }
        DropdownMenu(menu, { menu = false }) {
            fun perform(action: () -> Unit) { menu = false; action() }
            if (own) {
                MenuItem("Edit comment…") { perform { dialog(Overlay.EditComment) } }
                MenuItem("Change avatar…") { perform { dialog(Overlay.Avatar) } }
                MenuItem(if (user.userId == null) "Register" else "Registered", user.userId == null &&
                    (state.can(user.channel, Permission.SelfRegister) || state.can(user.channel, Permission.Register))) {
                    perform(actions::register)
                }
                MenuItem("Identity and linked devices…") { perform { dialog(Overlay.Identity) } }
            } else {
                MenuItem("Send direct message", state.can(user.channel, Permission.Message)) { perform { message(user) } }
                MenuItem("Local volume…") { perform { openMember(user.session) } }
                MenuItem(if (user.mute) "Unmute" else "Mute", canModerate) { perform { actions.moderate(user.session, "mute") } }
                MenuItem(if (user.deaf) "Undeafen" else "Deafen", canModerate) { perform { actions.moderate(user.session, "deaf") } }
            }
            if (!own || user.suppress) {
                MenuItem(if (user.suppress) "Unsuppress" else "Suppress", canModerate) {
                    perform { actions.moderate(user.session, "suppress") }
                }
            }
            MenuItem(if (user.priority) "Clear priority speaker" else "Priority speaker", canModerate) {
                perform { actions.moderate(user.session, "priority") }
            }
            if (!own) {
                MenuItem("Register", user.userId == null && state.can(user.channel, Permission.Register)) {
                    perform { actions.moderate(user.session, "register") }
                }
                if (user.comment.isNotEmpty()) MenuItem("View comment…") { perform { dialog(Overlay.ReadComment(user.session)) } }
                if (state.can(user.channel, Permission.ResetContent)) {
                    MenuItem("Reset comment", user.comment.isNotEmpty()) { perform { actions.moderate(user.session, "resetComment") } }
                    MenuItem("Reset avatar", user.avatar != null) { perform { actions.moderate(user.session, "resetAvatar") } }
                }
                MenuItem("Kick…", state.can(user.channel, Permission.Kick)) { perform { dialog(Overlay.Deferred("Kicking")) } }
                MenuItem("Ban…", state.can(user.channel, Permission.Ban)) { perform { dialog(Overlay.Deferred("Banning")) } }
            }
            MenuItem("Information…") { perform { dialog(Overlay.UserInfo(user.session)) } }
        }
    }
}

private val palette = listOf(0xff5865f2, 0xff3ba55d, 0xfffaa61a, 0xffed4245, 0xffeb459e, 0xff9b59b6,
    0xff1abc9c, 0xffe67e22, 0xff3498db, 0xfff1c40f, 0xff16a085, 0xffc0392b)

internal fun initials(name: String) = name.split(' ', '_', '-', '.')
    .filter { it.isNotEmpty() }.take(2).joinToString("") { word ->
        String(Character.toChars(word.codePointAt(0)))
    }.uppercase().ifBlank { "?" }

@Composable
internal fun Avatar(user: Member, talking: Boolean, diameter: Int) {
    val index = if (user.fingerprint.isBlank()) user.session.toUInt()
        else user.fingerprint.encodeToByteArray().fold(0u) { hash, byte -> hash * 31u + byte.toUByte().toUInt() }
    val color = Color(palette[(index % palette.size.toUInt()).toInt()])
    val ring = when (user.talkContext) {
        "whisper" -> Accent
        "shout" -> Warning
        else -> Speaking
    }
    Box(Modifier.size((diameter + 4).dp)
        .then(if (talking) Modifier.border(2.dp, ring, CircleShape).semantics {
            stateDescription = when (user.talkContext) {
                "whisper" -> "Whispering"
                "shout" -> "Shouting"
                else -> "Talking"
            }
        } else Modifier)
        .padding(2.dp).clip(CircleShape)
        .background(Brush.verticalGradient(listOf(lerp(color, Color.White, 0.14f), color))),
        contentAlignment = Alignment.Center) {
        val image = user.avatar
        if (image != null) Image(image.asImageBitmap(), null, Modifier.size(diameter.dp), contentScale = ContentScale.Crop)
        else Text(initials(user.name), color = Color.White, fontSize = (diameter * 0.41f).sp,
            fontWeight = FontWeight.SemiBold)
    }
}

@Composable
internal fun UserGlyphs(user: Member, showCamera: (() -> Unit)? = null) {
    val secondary = MaterialTheme.colorScheme.onSurfaceVariant
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        if (user.classic) Icon(Icons.Default.LockOpen, ClassicMember, Modifier.size(14.dp), tint = Warning)
        if (user.priority) Icon(Icons.Default.Star, "Priority speaker", Modifier.size(14.dp), tint = secondary)
        if (user.recording) Icon(Icons.Default.FiberManualRecord, "Recording", Modifier.size(14.dp), tint = Danger)
        if (user.screenSharing) Icon(Icons.AutoMirrored.Filled.ScreenShare, "Sharing their screen", Modifier.size(14.dp),
            tint = MaterialTheme.colorScheme.primary)
        if (user.camera) Icon(Icons.Default.Videocam, if (showCamera == null) "Camera on" else "Camera for ${user.name}",
            Modifier.size(if (showCamera == null) 14.dp else 22.dp).then(
                if (showCamera == null) Modifier else Modifier.clickable(role = Role.Button, onClick = showCamera)
            ), tint = MaterialTheme.colorScheme.primary)
        if (user.mute || user.suppress) Icon(Icons.Default.MicOff, if (user.suppress) "Suppressed" else "Muted by an admin",
            Modifier.size(14.dp), tint = Danger)
        if (user.deaf) Icon(Icons.Default.HeadsetOff, "Deafened by an admin", Modifier.size(14.dp), tint = Danger)
        if (user.selfDeaf) Icon(Icons.Default.HeadsetOff, "Deafened", Modifier.size(14.dp), tint = secondary)
        else if (user.selfMute) Icon(Icons.Default.MicOff, "Muted", Modifier.size(14.dp), tint = secondary)
    }
}
