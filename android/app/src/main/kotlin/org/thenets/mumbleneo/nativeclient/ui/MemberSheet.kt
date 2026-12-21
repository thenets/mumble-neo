package org.thenets.mumbleneo.nativeclient.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.os.PersistableBundle
import android.widget.Toast

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.filled.Badge
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.LockOpen
import androidx.compose.material.icons.filled.NoAccounts
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.RecordVoiceOver
import androidx.compose.material.icons.filled.RemoveCircleOutline
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.thenets.mumbleneo.nativeclient.AppState
import org.thenets.mumbleneo.nativeclient.Member
import org.thenets.mumbleneo.nativeclient.PhoneActions
import org.thenets.mumbleneo.nativeclient.VoiceTarget
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlin.math.roundToInt

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun MemberSheet(
    state: AppState, id: Int, actions: PhoneActions, dismiss: () -> Unit, message: (Member) -> Unit,
    whisper: (Member) -> Unit, dialog: (Overlay) -> Unit,
) {
    val user = state.members.find { it.session == id }
    ModalBottomSheet(onDismissRequest = dismiss, containerColor = MaterialTheme.colorScheme.background) {
        if (user == null) {
            EmptyState(Icons.Default.NoAccounts, "They left", "This person is no longer on the server.",
                Modifier.fillMaxWidth())
            TextButton(dismiss, Modifier.align(Alignment.End)) { Text("Done") }
            return@ModalBottomSheet
        }
        val own = user.session == state.session
        val channel = state.channels.find { it.id == user.channel }
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            TextButton(dismiss, Modifier.align(Alignment.End).testTag("member-done")) { Text("Done") }
            Row(Modifier.padding(horizontal = 6.dp), horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Avatar(user, if (own) state.talking else user.talking, 56)
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(user.name + if (own) " (you)" else "", style = MaterialTheme.typography.headlineSmall,
                        fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    val kind = if (user.userId == null) "Guest" else "Registered"
                    val place = channel?.let { if (it.parent == null) state.title().ifBlank { it.name } else it.name }
                    Text(if (place == null) kind else "$kind · in $place",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    UserGlyphs(user)
                }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (own) {
                    CardAction("Edit Comment", Icons.Default.Edit, "member-edit-comment") { dialog(Overlay.EditComment) }
                    CardAction("Change Avatar", Icons.Default.Person, "member-change-avatar") { dialog(Overlay.Avatar) }
                } else {
                    CardAction("Message", Icons.AutoMirrored.Filled.Chat, "member-message") { message(user) }
                    if (user.fingerprint.isNotBlank()) CardAction("Whisper", Icons.Default.RecordVoiceOver, "member-whisper") {
                        whisper(user)
                    }
                }
                CardAction("Info", Icons.Default.Info, "member-info") { dialog(Overlay.UserInfo(id)) }
            }
            if (user.classic) Group { GroupRow(ClassicMember, icon = Icons.Default.LockOpen) }
            if (user.comment.isNotBlank()) Group("Comment") {
                Text(markdown(user.comment), Modifier.fillMaxWidth().clickable {
                    dialog(if (own) Overlay.EditComment else Overlay.ReadComment(id))
                }.padding(13.dp), maxLines = 8, overflow = TextOverflow.Ellipsis)
            }
            if (!own) Group("What You Hear", "Only on this device. ${user.name} is not told.") {
                val volume = user.volume * 100
                SliderRow("Volume", volume, 0f..200f, 5f, "${volume.roundToInt()}%") { actions.local(id, it / 100f, user.localMute) }
                GroupDivider()
                SwitchRow("Mute locally", user.localMute) { actions.local(id, user.volume, it) }
                if (user.volume != 1f) {
                    GroupDivider()
                    GroupRow("Reset volume", onClick = { actions.local(id, 1f, user.localMute) })
                }
            } else Group {
                if (user.userId == null && (state.can(user.channel, Permission.SelfRegister) || state.can(user.channel, Permission.Register))) {
                    GroupRow("Register", icon = Icons.Default.Badge, onClick = actions::register)
                    GroupDivider()
                }
                GroupRow("Identity and linked devices", arrow = true, onClick = { dialog(Overlay.Identity) })
            }
            if (user.fingerprint.isNotBlank()) Group("Identity") { Fingerprint("Fingerprint", user.fingerprint) }
        }
    }
}

@Composable
private fun RowScope.CardAction(title: String, icon: ImageVector, tag: String, action: () -> Unit) {
    Column(Modifier.weight(1f).testTag(tag).clip(GroupShape).background(MaterialTheme.colorScheme.surface)
        .clickable(role = Role.Button, onClick = action).heightIn(min = 66.dp).padding(horizontal = 4.dp, vertical = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically)) {
        val color = MaterialTheme.colorScheme.primary
        Icon(icon, null, Modifier.size(21.dp), tint = color)
        Text(title, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = color,
            textAlign = TextAlign.Center, maxLines = 2)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun DialogContent(route: Overlay, state: AppState, actions: PhoneActions, active: Boolean, dismiss: () -> Unit,
    navigate: (Overlay) -> Unit) {
    when (route) {
        is Overlay.RemoveChannel -> {
            val title = state.channels.firstOrNull { it.id == route.id }?.name.orEmpty()
            AlertDialog(onDismissRequest = dismiss, title = { Text("Remove $title?") },
                text = { Text("The channel will be removed from the server.") },
                confirmButton = { TextButton({ actions.removeChannel(route.id); dismiss() }) {
                    Text("Remove", color = MaterialTheme.colorScheme.error)
                } }, dismissButton = { TextButton(dismiss) { Text("Cancel") } })
        }
        is Overlay.Deferred -> AlertDialog(onDismissRequest = dismiss, title = { Text("Mumble Neo") },
            text = { Text(if (route.name.endsWith('.')) route.name else "${route.name} will be available in a later milestone.") },
            confirmButton = { TextButton(dismiss) { Text("Done") } })
        Overlay.EditComment -> {
            var draft by remember { mutableStateOf(state.me?.comment.orEmpty()) }
            AlertDialog(onDismissRequest = dismiss, title = { Text("Edit Comment") }, text = {
                OutlinedTextField(draft, { draft = it }, Modifier.fillMaxWidth().testTag("comment-editor"),
                    minLines = 3, maxLines = 8, placeholder = { Text("Comment") })
            }, confirmButton = { TextButton({ actions.comment(draft); dismiss() }) { Text("Save") } },
                dismissButton = { TextButton(dismiss) { Text("Cancel") } })
        }
        Overlay.Avatar -> {
            val pick = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) {
                if (it != null) { actions.avatar(it); dismiss() }
            }
            var remove by remember { mutableStateOf(false) }
            DetailSheet("Change Avatar", dismiss) {
                state.me?.let { user ->
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) { Avatar(user, false, 84) }
                }
                Group {
                    GroupRow("Choose Photo…", arrow = true, onClick = { pick.launch("image/*") })
                    if (state.me?.avatar != null) {
                        GroupDivider()
                        GroupRow("Remove Avatar", onClick = { remove = true })
                    }
                }
            }
            if (remove) AlertDialog(onDismissRequest = { remove = false }, title = { Text("Remove avatar?") },
                confirmButton = { TextButton({ actions.avatar(null); dismiss() }) { Text("Remove") } },
                dismissButton = { TextButton({ remove = false }) { Text("Cancel") } })
        }
        is Overlay.ReadComment -> {
            val person = state.members.find { it.session == route.id }
            DetailSheet("Comment", dismiss) {
                SelectionContainer { Text(markdown(person?.comment.orEmpty()), Modifier.padding(7.dp)) }
            }
        }
        is Overlay.UserInfo -> {
            val person = state.members.find { it.session == route.id }
            LaunchedEffect(route.id, person != null, state.reconnecting, active) {
                while (person != null && !state.reconnecting && active && isActive) {
                    actions.userInfo(route.id)
                    delay(2_000)
                }
            }
            DetailSheet("User Information", dismiss) {
                if (person != null) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Avatar(person, person.talking, 38)
                        Column(Modifier.weight(1f)) {
                            Text(person.name, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                            val channel = state.channels.find { it.id == person.channel }?.name
                            if (channel != null) Text("In $channel", color = MaterialTheme.colorScheme.onSurfaceVariant)
                            UserGlyphs(person)
                        }
                    }
                    if (person.classic) Group { GroupRow(ClassicMember, icon = Icons.Default.LockOpen) }
                }
                if (person != null) Group("Identity") {
                    ValueRow("Name", person.name)
                    GroupDivider()
                    ValueRow("Session", person.session.toString())
                    if (person.userId != null) ValueRow("User ID", person.userId.toString())
                    if (person.fingerprint.isNotBlank()) Fingerprint("Fingerprint", person.fingerprint)
                }
                val samples = state.userStats.filter { it.session == route.id }
                if (person != null && samples.isNotEmpty()) {
                    Group("Last two minutes") {
                        StatsPlot("Ping", "ms", samples.map { it.rttMs })
                        GroupDivider()
                        StatsPlot("Loss", "%", samples.map { packetLoss(it.lost, it.received) })
                        GroupDivider()
                        StatsPlot("Bandwidth", "kbit/s", samples.map { it.bandwidth / 1000f })
                    }
                    val latest = samples.last()
                    Group("Voice packets") {
                        ValueRow("Received", latest.received.toString())
                        GroupDivider()
                        ValueRow("Lost", latest.lost.toString())
                    }
                }
                Group("Connection") {
                    if (state.userInfo.isNotBlank()) SelectionContainer { Text(state.userInfo, Modifier.padding(14.dp)) }
                    else GroupRow(if (person == null) "This person is no longer on the server." else "Loading…")
                }
            }
        }
        Overlay.ServerInfo -> DetailSheet("Server Information", dismiss) {
            state.messages.firstOrNull { it.system && it.text.isNotBlank() }?.let { welcome ->
                Group("Welcome") { SelectionContainer { Text(markdown(welcome.text), Modifier.padding(14.dp)) } }
            }
            Group("Server") {
                ValueRow("Name", state.title())
                GroupDivider()
                CopyRow("Address", state.address)
                GroupDivider()
                ValueRow("Users", state.members.size.toString())
                if (state.serverInfo.isNotBlank()) {
                    GroupDivider()
                    SelectionContainer { Text(state.serverInfo, Modifier.padding(14.dp)) }
                }
            }
            Group("This connection") {
                if (state.transport.isNotBlank()) ValueRow("Transport", state.transport)
                if (state.rtt > 0) ValueRow("Round trip", "${state.rtt} ms")
                ValueRow("Voice", if (state.classicAudience().isEmpty()) "End-to-end encrypted" else "Not end-to-end encrypted")
            }
        }
        Overlay.Encryption -> DetailSheet("Encryption Details", dismiss) {
            val audience = state.classicAudience()
            Group("Voice") {
                GroupRow(if (audience.isEmpty()) "End-to-end encrypted" else "Not end-to-end encrypted",
                    subtitle = if (audience.isEmpty()) state.roomTitle() else ClassicWarning)
            }
            Group("Classic Mumble clients") {
                val classic = state.members.filter { it.classic }.sortedBy { it.name.lowercase() }
                if (classic.isEmpty()) GroupRow("Nobody on this server uses a classic Mumble client.")
                classic.forEachIndexed { index, person ->
                    if (index > 0) GroupDivider()
                    val room = state.channels.find { it.id == person.channel }?.name
                    GroupRow(person.name, subtitle = if (person in audience) "Can hear your channel" else room,
                        icon = Icons.Default.LockOpen)
                }
            }
            if (state.fingerprint.isNotBlank()) Group("This device") {
                CopyRow("Fingerprint (SHA-256)", state.fingerprint)
            }
        }
        Overlay.Classic -> DetailSheet("Not end-to-end encrypted", dismiss) {
            Text("Classic Mumble clients connect through a bridge in the server, which encrypts and decrypts their audio. While one can hear your channel, the server can hear it too.")
            Group {
                state.classicAudience().forEachIndexed { index, person ->
                    if (index > 0) GroupDivider()
                    GroupRow(person.name, subtitle = state.channels.find { it.id == person.channel }?.name,
                        icon = Icons.Default.LockOpen)
                }
            }
            TextButton({ navigate(Overlay.Encryption) }, Modifier.testTag("encryption-details")) { Text("Encryption Details…") }
        }
        Overlay.Identity -> IdentityDialog(state, actions, dismiss)
        Overlay.Targets -> VoiceTargetsDialog(state, actions, dismiss)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DetailSheet(title: String, dismiss: () -> Unit, content: @Composable () -> Unit) {
    ModalBottomSheet(onDismissRequest = dismiss, containerColor = MaterialTheme.colorScheme.background) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, bottom = 20.dp),
            verticalArrangement = Arrangement.spacedBy(13.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
                TextButton(dismiss, Modifier.testTag("dialog-done")) { Text("Done") }
            }
            content()
        }
    }
}

@Composable
private fun IdentityDialog(state: AppState, actions: PhoneActions, dismiss: () -> Unit) {
    var remove by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) { actions.listKeys() }
    DetailSheet("Identity and Linked Devices", dismiss) {
        Group("This device") { Fingerprint("Fingerprint", state.fingerprint.ifBlank { "—" }) }
        if (state.me?.userId == null) Group("Registration") {
            GroupRow("Register", onClick = if (state.can(state.me?.channel ?: 0, Permission.SelfRegister) ||
                state.can(state.me?.channel ?: 0, Permission.Register)) actions::register else null)
        } else {
            Group("Linked keys") {
                if (state.keys.isEmpty()) GroupRow("No linked keys to display")
                state.keys.forEachIndexed { index, key ->
                    if (index > 0) GroupDivider()
                    GroupRow(if (key == state.fingerprint) "This device" else "Linked device", subtitle = key) {
                        if (key != state.fingerprint) BarButton(Icons.Default.RemoveCircleOutline, "Remove linked key") { remove = key }
                    }
                }
            }
            Group("Link a device", "Enter this one-time code under Advanced when you join on the other device.") {
                GroupRow("Create Link Code", onClick = actions::createLink)
                if (state.linkCode.isNotBlank()) {
                    GroupDivider()
                    CopyRow("Link code", state.linkCode, Modifier.testTag("identity-link-code"), sensitive = true)
                }
            }
        }
    }
    remove?.let { key ->
        AlertDialog(onDismissRequest = { remove = null }, title = { Text("Remove linked key?") },
            text = { Text("The device with this key will lose access to this account.") },
            confirmButton = { TextButton({ remove = null; actions.removeKey(key) }) {
                Text("Remove", color = MaterialTheme.colorScheme.error)
            } }, dismissButton = { TextButton({ remove = null }) { Text("Cancel") } })
    }
}

internal fun packetLoss(lost: Int, received: Int): Float {
    val total = lost.toLong() + received
    return if (total > 0 && lost >= 0 && received >= 0) 100f * lost / total else 0f
}

@Composable
private fun StatsPlot(title: String, units: String, samples: List<Float>) {
    val values = samples.takeLast(60).filter { it.isFinite() && it >= 0 }
    val ceiling = maxOf(1f, values.maxOrNull() ?: 0f)
    val grid = MaterialTheme.colorScheme.outlineVariant
    val line = MaterialTheme.colorScheme.primary
    val latest = values.lastOrNull()?.roundToInt()?.toString() ?: "—"
    Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp)
        .semantics(mergeDescendants = true) { contentDescription = "$title, $latest $units over the last two minutes" },
        verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(title, style = MaterialTheme.typography.labelMedium)
            Text("$latest $units", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Canvas(Modifier.fillMaxWidth().height(62.dp)) {
            repeat(4) { fraction ->
                val y = size.height * fraction / 3
                drawLine(grid, Offset(0f, y), Offset(size.width, y), strokeWidth = 1.dp.toPx())
            }
            if (values.isEmpty()) return@Canvas
            val step = size.width / 59
            val start = size.width - step * (values.size - 1)
            val points = values.mapIndexed { index, value ->
                Offset(start + index * step, size.height - size.height * value / ceiling)
            }
            val path = Path().apply {
                moveTo(points.first().x, points.first().y)
                points.drop(1).forEach { lineTo(it.x, it.y) }
            }
            drawPath(path, line, style = Stroke(width = 2.dp.toPx()))
            drawCircle(line, radius = 2.dp.toPx(), center = points.last())
        }
    }
}

@Composable
private fun CopyRow(label: String, value: String, modifier: Modifier = Modifier, sensitive: Boolean = false) {
    val context = LocalContext.current
    Column(modifier.fillMaxWidth().padding(start = 14.dp, end = 8.dp, bottom = 10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
            Text(label, Modifier.weight(1f))
            TextButton({
                val clip = ClipData.newPlainText(label, value)
                if (sensitive) clip.description.extras = PersistableBundle().apply {
                    putBoolean("android.content.extra.IS_SENSITIVE", true)
                }
                context.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(clip)
                if (android.os.Build.VERSION.SDK_INT < 33) {
                    Toast.makeText(context, "$label copied", Toast.LENGTH_SHORT).show()
                }
            }, Modifier.testTag("copy-${label.substringBefore(' ').lowercase()}")) { Text("Copy") }
        }
        SelectionContainer {
            Text(value, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun VoiceTargetsDialog(state: AppState, actions: PhoneActions, dismiss: () -> Unit) {
    val targets = state.settings.targets
    val people = state.members.filter { it.session != state.session && it.fingerprint.isNotBlank() }.sortedBy { it.name.lowercase() }
    var label by remember { mutableStateOf("") }
    var destination by remember { mutableStateOf("") }
    val options = mapOf("" to "Choose a person or a channel") +
        people.associate { it.fingerprint to it.name } + state.channels.associate { "channel:${it.id}" to it.name }
    DetailSheet("Voice Targets", dismiss) {
        Group {
            if (targets.isEmpty()) GroupRow("No whisper or shout targets yet.")
            targets.forEachIndexed { index, target ->
                if (index > 0) GroupDivider()
                GroupRow(target.label, subtitle = if (target.channel == null) "Whisper" else "Shout") {
                    BarButton(Icons.Default.RemoveCircleOutline, "Remove ${target.label}") {
                        actions.settings(state.settings.copy(targets = targets.filterNot { it.id == target.id }))
                    }
                }
            }
        }
        if (targets.size < 30) Group("Add a target") {
            ChoiceRow("Destination", destination, options) { destination = it }
            GroupDivider()
            PlainField(label, { label = it.take(64) }, "Name (optional)")
            TextButton(
                onClick = {
                    val id = (1..30).first { id -> targets.none { it.id == id } }
                    val channel = destination.takeIf { it.startsWith("channel:") }?.substringAfter(':')?.toIntOrNull()
                    val target = VoiceTarget(id, label.trim().ifBlank { options[destination].orEmpty() },
                        if (channel == null) destination else "", channel)
                    actions.settings(state.settings.copy(targets = targets + target))
                    label = ""
                    destination = ""
                },
                enabled = destination.isNotBlank(),
            ) { Text("Add Target") }
        }
    }
}
