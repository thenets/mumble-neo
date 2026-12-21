package org.thenets.mumbleneo.nativeclient.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.AlternateEmail
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.LockOpen
import androidx.compose.material.icons.filled.Numbers
import androidx.compose.material.icons.filled.Person
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import org.thenets.mumbleneo.nativeclient.AppState
import org.thenets.mumbleneo.nativeclient.ChatLine
import org.thenets.mumbleneo.nativeclient.Member
import org.thenets.mumbleneo.nativeclient.PhoneActions
import java.text.DateFormat
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.util.Date

internal fun chatTitle(state: AppState, peer: String, peerName: String, tree: Boolean): String = when {
    peer.isNotEmpty() -> state.members.find { it.chatKey() == peer }?.name ?: peerName.ifBlank { "Direct Message" }
    tree -> state.roomTitle() + " and Below"
    else -> state.roomTitle()
}

@Composable
internal fun RecipientMenu(state: AppState, choose: (Member) -> Unit) {
    var show by remember { mutableStateOf(false) }
    Box {
        BarButton(Icons.Default.Edit, "Direct message", "new-message") { show = true }
        DropdownMenu(show, { show = false }) {
            val others = state.members.filter { it.session != state.session }.sortedBy { it.name.lowercase() }
            if (others.isEmpty()) MenuItem("Nobody else is here", enabled = false) {}
            others.forEach { member ->
                val unread = badgeText(state.unread[member.chatKey()] ?: 0)
                MenuItem(if (unread == null) member.name else "${member.name} ($unread)") { show = false; choose(member) }
            }
        }
    }
}

@Composable
internal fun ChatScreen(
    state: AppState, peer: String, tree: Boolean, peerName: String, select: (String, String) -> Unit,
    chooseTree: (Boolean) -> Unit, dialog: (Overlay) -> Unit, actions: PhoneActions,
) {
    val lines = state.messages.filter { it.peer == peer }
    val others = state.members.filter { it.session != state.session }
    var draft by rememberSaveable(stateSaver = TextFieldValue.Saver) { mutableStateOf(TextFieldValue()) }
    val online = others.associate { it.chatKey() to it.name }
    val history = state.messages.asSequence().filter { it.peer.isNotEmpty() }
        .associate { it.peer to (online[it.peer] ?: it.peerName.ifBlank { it.sender }) }
    val conversations = (history + if (peer.isBlank()) emptyMap() else mapOf(peer to chatTitle(state, peer, peerName, false)))
        .toList().sortedBy { it.second.lowercase() }
    val disabled = state.reconnecting || (peer.isNotEmpty() && peer !in online)
    fun send() {
        val value = draft.text.trim()
        if (value.isEmpty() || disabled) return
        actions.message(value, peer, tree)
        draft = TextFieldValue()
    }

    Column(Modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 14.dp, vertical = 5.dp),
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            ConversationChip(state.roomTitle(), "", peer, state.unread[""] ?: 0) { select("", "") }
            conversations.forEach { (id, name) ->
                ConversationChip(name, id, peer, state.unread[id] ?: 0) { select(id, name) }
            }
        }
        GroupDivider(0)
        if (peer.isEmpty() && state.classicAudience().isNotEmpty()) {
            Row(Modifier.fillMaxWidth().background(Warning.copy(alpha = 0.14f))
                .clickable { dialog(Overlay.Classic) }.padding(horizontal = 16.dp, vertical = 9.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Default.LockOpen, null, Modifier.size(17.dp), tint = Warning)
                Text("Not end-to-end encrypted", Modifier.weight(1f), style = MaterialTheme.typography.labelMedium)
                Icon(Icons.Default.ChevronRight, null, Modifier.size(16.dp))
            }
        }
        Box(Modifier.fillMaxWidth().weight(1f).background(MaterialTheme.colorScheme.surface)) {
            key(peer) { Transcript(lines, state) }
        }
        val mention = mentionQuery(draft)
        val matches = if (mention == null) emptyList() else others.map { it.name }.distinct()
            .filter { it.startsWith(mention, ignoreCase = true) }.sorted().take(5)
        if (matches.isNotEmpty()) {
            Column(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surface)) {
                matches.forEach { name ->
                    GroupRow(name, icon = Icons.Default.AlternateEmail, onClick = {
                        val end = draft.selection.start
                        val start = end - (mention?.length ?: 0) - 1
                        val replacement = "@$name "
                        draft = TextFieldValue(draft.text.replaceRange(start, end, replacement), TextRange(start + replacement.length))
                    })
                }
            }
        }
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 5.dp),
            horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.Bottom) {
            if (peer.isEmpty()) ChatScope(tree, chooseTree)
            OutlinedTextField(
                draft, { draft = it }, Modifier.weight(1f).testTag("composer").onPreviewKeyEvent { event ->
                    if (state.settings.sendOnEnter && !event.isShiftPressed && event.key == Key.Enter) {
                        if (event.type == KeyEventType.KeyDown) send()
                        true
                    } else false
                },
                enabled = !disabled, shape = RoundedCornerShape(22.dp), maxLines = 5,
                placeholder = {
                    Text(if (disabled && peer.isNotEmpty()) "Recipient is offline" else "Message ${chatTitle(state, peer, peerName, tree)}",
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                },
                keyboardOptions = KeyboardOptions(imeAction = if (state.settings.sendOnEnter) ImeAction.Send else ImeAction.Default),
                keyboardActions = KeyboardActions(onSend = { send() }),
            )
            IconButton(::send, Modifier.testTag("chat-send"), enabled = draft.text.isNotBlank() && !disabled) {
                Icon(Icons.AutoMirrored.Filled.Send, "Send", tint = if (draft.text.isNotBlank() && !disabled)
                    MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@Composable
private fun ConversationChip(name: String, id: String, selectedId: String, unread: Int, action: () -> Unit) {
    val active = id == selectedId
    Row(
        Modifier.widthIn(max = 200.dp).heightIn(min = 44.dp).testTag(if (id.isBlank()) "conversation-channel" else "conversation-$name")
            .clip(CircleShape).clickable(role = Role.Button, onClick = action).semantics {
                selected = active
                if (unread > 0) stateDescription = "$unread unread"
            }.padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(Modifier.clip(CircleShape).background(if (active) Accent else MaterialTheme.colorScheme.secondaryContainer)
            .padding(horizontal = 10.dp, vertical = 7.dp),
            horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
            val color = if (active) Color.White else MaterialTheme.colorScheme.onSurface
            Icon(if (id.isBlank()) Icons.Default.Numbers else Icons.Default.Person, null, Modifier.size(14.dp), tint = color)
            Text(name, Modifier.weight(1f, fill = false), color = color, style = MaterialTheme.typography.bodySmall,
                maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal)
            if (!active) Badge(unread)
        }
    }
}

@Composable
private fun ChatScope(tree: Boolean, select: (Boolean) -> Unit) {
    var show by remember { mutableStateOf(false) }
    Box {
        BarButton(Icons.Default.ExpandMore, if (tree) "Send to channel and below" else "Send to channel", "chat-target") { show = true }
        DropdownMenu(show, { show = false }) {
            MenuItem("Channel") { show = false; select(false) }
            MenuItem("Channel and Below") { show = false; select(true) }
        }
    }
}

@Composable
private fun Transcript(lines: List<ChatLine>, state: AppState) {
    if (lines.isEmpty()) {
        EmptyState(Icons.AutoMirrored.Filled.Chat, "No Messages", "Say hello.", Modifier.fillMaxSize())
        return
    }
    val list = rememberLazyListState()
    LaunchedEffect(lines.size) {
        if (list.firstVisibleItemIndex == 0 || !list.canScrollForward ||
            list.layoutInfo.visibleItemsInfo.lastOrNull()?.index?.let { it >= lines.size - 3 } == true
        ) list.scrollToItem(lines.lastIndex)
    }
    val clock = remember { DateFormat.getTimeInstance(DateFormat.SHORT) }
    val calendar = remember { DateFormat.getDateInstance(DateFormat.LONG) }
    val zone = remember { ZoneId.systemDefault() }
    val today = remember { LocalDate.now(zone) }
    val textStyle = MaterialTheme.typography.bodyMedium
    val ownName = state.me?.name.orEmpty()
    LazyColumn(state = list, modifier = Modifier.fillMaxSize().testTag("chat-transcript"),
        contentPadding = androidx.compose.foundation.layout.PaddingValues(vertical = 8.dp)) {
        itemsIndexed(lines) { index, line ->
            val previous = lines.getOrNull(index - 1)
            val date = Instant.ofEpochMilli(line.time).atZone(zone).toLocalDate()
            val dateChanged = line.time > 0 && previous?.let {
                Instant.ofEpochMilli(it.time).atZone(zone).toLocalDate()
            } != date
            if (dateChanged) {
                val day = when (date) {
                    today -> "Today"
                    today.minusDays(1) -> "Yesterday"
                    else -> calendar.format(Date(line.time))
                }
                Row(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    HorizontalDivider(Modifier.weight(1f))
                    Text(day, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.labelMedium)
                    HorizontalDivider(Modifier.weight(1f))
                }
            }
            val grouped = !dateChanged && state.settings.groupMessages && !line.system && previous != null && !previous.system &&
                previous.sender == line.sender && line.time - previous.time in 0..300_000
            val mentioned = state.settings.mentions && !line.mine && !line.system && ownName.isNotBlank() &&
                Regex("(?<![\\p{L}\\p{N}_])@${Regex.escape(ownName)}(?![\\p{L}\\p{N}_])", RegexOption.IGNORE_CASE)
                    .containsMatchIn(line.text)
            val author = if (line.mine) state.me else state.members.find { it.name == line.sender }
            Row(Modifier.fillMaxWidth().background(if (mentioned) Warning.copy(alpha = 0.13f) else Color.Transparent)
                .padding(horizontal = 13.dp, vertical = if (grouped) 2.dp else 7.dp),
                horizontalArrangement = Arrangement.spacedBy(9.dp)) {
                Box(Modifier.widthIn(min = 34.dp)) { if (!grouped && !line.system && author != null) Avatar(author, false, 28) }
                Column(Modifier.weight(1f)) {
                    if (!grouped && !line.system) Row(verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(line.sender, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodyMedium,
                            color = if (line.mine) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface)
                        if (line.time > 0) Text(clock.format(Date(line.time)), style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    SelectionContainer {
                        val scale = 1f + state.settings.textScale.coerceIn(0, 4) / 10f
                        Text(markdown(line.text), style = textStyle.copy(
                            fontSize = textStyle.fontSize * scale, lineHeight = textStyle.lineHeight * scale,
                            fontStyle = if (line.system) FontStyle.Italic else FontStyle.Normal,
                        ), color = if (line.system) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface)
                    }
                }
            }
        }
    }
}

internal fun mentionQuery(value: TextFieldValue): String? {
    if (!value.selection.collapsed) return null
    return Regex("(?:^|\\s)@([^@\\r\\n]*)$").find(value.text.take(value.selection.start))
        ?.groupValues?.get(1)?.takeIf { it.length <= 64 }
}

private val markdownTokens = Regex(
    """(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|~~[^~\n]+~~|\[[^\]\n]+\]\(https?://[^)\s]+\)|https?://[^\s<>]+)""",
)
private val markdownLink = Regex("""\[([^\]]+)\]\((https?://[^)]+)\)""")
private val markdownBlock = Regex("""(?m)^ {0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+)""")

internal fun markdown(text: String): AnnotatedString = buildAnnotatedString {
    appendInline(text.replace(markdownBlock) { if (it.value.trimStart().startsWith("#")) "" else "• " }, depth = 0)
}

private fun AnnotatedString.Builder.appendInline(text: String, depth: Int) {
    if (depth >= 8) {
        append(text)
        return
    }
    val linkStyle = TextLinkStyles(style = SpanStyle(textDecoration = TextDecoration.Underline))
    var end = 0
    markdownTokens.findAll(text).forEach { match ->
        append(text.substring(end, match.range.first))
        val token = match.value
        val hyperlink = markdownLink.matchEntire(token)
        when {
            hyperlink != null -> withLink(LinkAnnotation.Url(hyperlink.groupValues[2], linkStyle)) {
                append(hyperlink.groupValues[1])
            }
            token.startsWith("http") -> withLink(LinkAnnotation.Url(token, linkStyle)) { append(token) }
            token.startsWith("**") || token.startsWith("__") -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
                appendInline(token.drop(2).dropLast(2), depth + 1)
            }
            token.startsWith("~~") -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                appendInline(token.drop(2).dropLast(2), depth + 1)
            }
            token.startsWith("`") -> withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(token.drop(1).dropLast(1)) }
            else -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                appendInline(token.drop(1).dropLast(1), depth + 1)
            }
        }
        end = match.range.last + 1
    }
    append(text.substring(end))
}
