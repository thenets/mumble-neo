package org.thenets.mumbleneo.nativeclient.ui

import android.content.Context
import android.content.ContextWrapper
import android.content.res.Configuration
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material.icons.outlined.Videocam
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import kotlinx.coroutines.delay
import org.thenets.mumbleneo.nativeclient.AppState
import org.thenets.mumbleneo.nativeclient.Member
import org.thenets.mumbleneo.nativeclient.PhoneActions
import org.thenets.mumbleneo.nativeclient.VoiceTarget

@Composable
fun PhoneApp(state: AppState, actions: PhoneActions) {
    val dark = when (state.settings.theme) {
        "light" -> false
        "dark" -> true
        else -> isSystemInDarkTheme()
    }
    val view = LocalView.current
    val window = view.context.activity()?.window
    SideEffect {
        if (window != null) {
            val insets = WindowCompat.getInsetsController(window, view)
            insets.isAppearanceLightStatusBars = !dark
            insets.isAppearanceLightNavigationBars = !dark
        }
    }
    PhoneTheme(dark) {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding()) {
                if (state.joined) CallScreen(state, actions)
                else JoinScreen(state, actions)
            }
        }
    }
}

internal fun Member.chatKey() = fingerprint.ifBlank { "session:$session" }
internal fun AppState.title() = serverName.ifBlank { address }
internal fun AppState.roomTitle(): String {
    val channel = channels.find { it.id == me?.channel }
    return when {
        channel == null -> "Channel"
        channel.parent == null -> title().ifBlank { channel.name }
        else -> channel.name
    }
}

internal sealed interface Overlay {
    data class UserInfo(val id: Int) : Overlay
    data class ReadComment(val id: Int) : Overlay
    data class RemoveChannel(val id: Int) : Overlay
    data class Deferred(val name: String) : Overlay
    data object EditComment : Overlay
    data object Avatar : Overlay
    data object ServerInfo : Overlay
    data object Encryption : Overlay
    data object Classic : Overlay
    data object Identity : Overlay
    data object Targets : Overlay
}

internal fun visibleConversation(active: Boolean, screen: String, peer: String, covered: Boolean): String? =
    peer.takeIf { active && screen == "chat" && !covered }

@Composable
private fun ColumnScope.CallScreen(state: AppState, actions: PhoneActions) {
    val context = LocalContext.current.activity()
    val lifecycle = context?.lifecycle
    var active by remember { mutableStateOf(lifecycle?.currentState?.isAtLeast(Lifecycle.State.RESUMED) ?: true) }
    var path by rememberSaveable { mutableStateOf<List<String>>(emptyList()) }
    var member by rememberSaveable { mutableStateOf<Int?>(null) }
    var overlay by remember { mutableStateOf<Overlay?>(null) }
    var confirming by rememberSaveable { mutableStateOf(false) }
    var peer by rememberSaveable { mutableStateOf("") }
    var peerName by rememberSaveable { mutableStateOf("") }
    var tree by rememberSaveable { mutableStateOf(false) }
    var focus by rememberSaveable { mutableStateOf<Int?>(null) }
    var expanded by rememberSaveable { mutableStateOf(state.expanded) }
    var whisper by rememberSaveable { mutableIntStateOf(0) }
    var held by remember { mutableStateOf<Int?>(null) }
    val latestActions by rememberUpdatedState(actions)
    val keyboard = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    val landscape = LocalConfiguration.current.orientation == Configuration.ORIENTATION_LANDSCAPE
    val screen = path.lastOrNull().orEmpty()
    val activePeer = visibleConversation(active, screen, peer, member != null || overlay != null || confirming)
    fun select(key: String, name: String = "") { peer = key; peerName = name; tree = false }
    fun openChat(person: Member? = null) {
        if (person != null) select(person.chatKey(), person.name)
        member = null
        overlay = null
        path = arrayListOf("chat")
    }
    fun selectVoiceTarget(target: VoiceTarget) {
        val targets = state.settings.targets
        val existing = targets.firstOrNull {
            if (target.channel != null) target.channel == it.channel else target.fingerprint == it.fingerprint
        }
        val id = existing?.id ?: (1..30).firstOrNull { next -> targets.none { it.id == next } }
        if (id == null) {
            overlay = Overlay.Deferred("All voice targets are in use.")
            return
        }
        if (existing == null) actions.settings(state.settings.copy(targets = targets + target.copy(id = id)))
        if (held != null) { held = null; actions.hold(null) }
        whisper = id
        member = null
    }
    fun push(route: String) { if (screen != route) path = ArrayList(path + route) }
    fun back() { if (path.isNotEmpty()) path = ArrayList(path.dropLast(1)) }
    fun hold(target: Int?) {
        if (target != held) { held = target; actions.hold(target) }
    }

    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> active = true
                Lifecycle.Event.ON_PAUSE -> {
                    active = false
                    if (held != null) {
                        held = null
                        latestActions.hold(null)
                    }
                    latestActions.reading(null)
                }
                else -> Unit
            }
        }
        lifecycle?.addObserver(observer)
        onDispose {
            lifecycle?.removeObserver(observer)
            if (held != null) latestActions.hold(null)
            latestActions.reading(null)
            latestActions.watch(null)
        }
    }
    LaunchedEffect(activePeer) { actions.reading(activePeer) }
    LaunchedEffect(state.reconnecting, state.interrupted, screen) {
        if (state.reconnecting || state.interrupted) hold(null)
        if (screen != "cameras") actions.watch(null)
    }
    LaunchedEffect(state.initialScreen) {
        val initial = state.initialScreen
        val requested = initial.substringBefore(':').lowercase()
        val detail = initial.substringAfter(':', "")
        when (requested) {
            "chat" -> path = arrayListOf("chat")
            "dm", "directmessage", "direct-message" -> {
                val id = detail.toIntOrNull() ?: 2
                state.members.find { it.session == id }?.let { select(it.chatKey(), it.name) }
                path = arrayListOf("chat")
            }
            "cameras", "camera" -> {
                path = arrayListOf("cameras")
                focus = detail.toIntOrNull()
            }
            "settings" -> path = arrayListOf("settings").apply {
                SettingsPage.from(detail)?.let { add(it.route) }
            }
            "member" -> {
                overlay = null
                member = detail.toIntOrNull() ?: 2
            }
            "dialog" -> overlay = when (detail.substringBefore(':').lowercase()) {
                "avatar" -> Overlay.Avatar
                "comment" -> Overlay.EditComment
                "identity" -> Overlay.Identity
                "classic" -> Overlay.Classic
                "encryption" -> Overlay.Encryption
                "server-info" -> Overlay.ServerInfo
                "user-info" -> Overlay.UserInfo(detail.substringAfter(':', "").toIntOrNull() ?: 2)
                "targets" -> Overlay.Targets
                else -> null
            }
        }
    }
    BackHandler(enabled = !keyboard && member == null && overlay == null && !confirming && (path.isNotEmpty() || context != null)) {
        if (path.isNotEmpty()) back() else context?.moveTaskToBack(true)
    }
    val showDialog: (Overlay) -> Unit = {
        hold(null)
        overlay = it
    }

    when {
        screen.isEmpty() -> PhoneBar(
            state.title(),
            toolbarWidth = 96,
            leading = { BarButton(Icons.Default.Settings, "Settings", "open-settings") { push("settings") } },
            trailing = {
                BarButton(if (state.cameraOn) Icons.Default.Videocam else Icons.Outlined.Videocam,
                    "Cameras", "open-cameras") { path = arrayListOf("cameras") }
                ChatBarButton(state.unread.values.sum()) { openChat() }
            },
        )
        screen == "chat" -> PhoneBar(chatTitle(state, peer, peerName, tree), back = ::back, trailing = {
            RecipientMenu(state) { select(it.chatKey(), it.name) }
        })
        screen == "cameras" -> PhoneBar("Cameras", back = ::back, trailing = { CameraControl(state, actions) })
        else -> PhoneBar(SettingsPage.forRoute(screen)?.title ?: if (screen == "notices") "Third-party notices" else "Settings", ::back)
    }
    if (state.reconnecting) ReconnectBanner(state, actions::retry)
    if (state.notice.isNotBlank()) {
        Row(Modifier.fillMaxWidth().padding(start = 16.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(state.notice, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
            BarButton(Icons.Default.Close, "Dismiss", action = actions::dismissNotice)
        }
    }
    Column(Modifier.fillMaxWidth().weight(1f)) {
        when (screen) {
            "" -> HomeScreen(state, actions, openChat = { openChat() }, openCameras = { path = arrayListOf("cameras") },
                openMember = { hold(null); member = it }, message = { openChat(it) }, dialog = showDialog,
                shout = { selectVoiceTarget(VoiceTarget(0, if (it.parent == null) state.title() else it.name, channel = it.id)) },
                focusCamera = { id -> focus = id; path = arrayListOf("cameras") })
            "chat" -> ChatScreen(state, peer, tree, peerName, ::select, { tree = it }, showDialog, actions)
            "cameras" -> CamerasScreen(state, focus, { focus = it }, actions)
            "settings" -> SettingsIndex(state, ::push)
            "notices" -> NoticesScreen()
            else -> SettingsPage.forRoute(screen)?.let { SettingsPane(it, state, actions, showDialog) }
        }
    }
    VoiceDock(
        state, actions, keyboard, landscape, expanded, { expanded = it }, held, ::hold, { if (held == it) hold(null) }, whisper, { whisper = it },
        { showDialog(Overlay.Targets) },
        { push("settings"); path = ArrayList(path + SettingsPage.Voice.route) },
        { hold(null); confirming = true },
    )

    member?.let { id ->
        MemberSheet(state, id, actions, { member = null }, { openChat(it) }, { person ->
            selectVoiceTarget(VoiceTarget(0, person.name, fingerprint = person.fingerprint))
        }, showDialog)
    }
    overlay?.let { DialogContent(it, state, actions, active, dismiss = { overlay = null }, navigate = showDialog) }
    if (confirming) AlertDialog(
        onDismissRequest = { confirming = false },
        title = { Text("Disconnect from ${state.title()}?") },
        text = { Text("You leave the voice channel and the chat.") },
        confirmButton = {
            TextButton({ confirming = false; actions.disconnect() }) {
                Text("Disconnect", color = MaterialTheme.colorScheme.error)
            }
        },
        dismissButton = { TextButton({ confirming = false }) { Text("Cancel") } },
    )
}

private tailrec fun Context.activity(): ComponentActivity? = when (this) {
    is ComponentActivity -> this
    is ContextWrapper -> if (baseContext === this) null else baseContext.activity()
    else -> null
}

@Composable
private fun ReconnectBanner(state: AppState, retry: () -> Unit) {
    var now by remember { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(state.retryAt) {
        do {
            now = System.currentTimeMillis()
            delay(250)
        } while (now < state.retryAt)
    }
    val seconds = ((state.retryAt - now + 999) / 1000).coerceAtLeast(0)
    Surface(color = Warning.copy(alpha = 0.14f)) {
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 5.dp),
            horizontalArrangement = Arrangement.spacedBy(9.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Default.Sync, null, tint = Warning)
            Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
                Text(if (seconds == 0L) "Connection lost. Reconnecting…" else "Connection lost. Reconnecting in $seconds s",
                    style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
                if (state.error.isNotBlank()) Text(state.error, style = MaterialTheme.typography.bodySmall)
            }
            TextButton(retry) { Text("Retry Now") }
        }
    }
}
