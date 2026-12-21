package org.thenets.mumbleneo.nativeclient.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Campaign
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.Headphones
import androidx.compose.material.icons.filled.HeadsetOff
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.PhoneDisabled
import androidx.compose.material.icons.filled.RecordVoiceOver
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.SpeakerPhone
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.thenets.mumbleneo.nativeclient.AppState
import org.thenets.mumbleneo.nativeclient.PhoneActions
import org.thenets.mumbleneo.nativeclient.VoiceTarget

internal data class DockPlan(
    val full: Boolean, val target: VoiceTarget?, val selfMuted: Boolean, val selfDeaf: Boolean,
    val muted: Boolean, val push: Boolean, val hint: String,
)

internal fun AppState.dockPlan(whisper: Int, keyboard: Boolean, landscape: Boolean): DockPlan {
    val full = !keyboard && !landscape
    val target = settings.targets.firstOrNull { it.id == whisper } ?: settings.targets.firstOrNull()
    val selfMuted = me?.selfMute == true
    val selfDeaf = me?.selfDeaf == true
    val muted = selfMuted || selfDeaf || me?.mute == true || me?.deaf == true || me?.suppress == true
    val push = settings.micMode != "vad"
    val hint = when {
        selfDeaf -> "Deafened"
        selfMuted -> "Muted"
        me?.suppress == true -> "You may not speak here"
        muted -> "Muted by an admin"
        push -> "Hold to talk"
        else -> "Voice activity"
    }
    return DockPlan(full, target, selfMuted, selfDeaf, muted, push, hint)
}

@Composable
internal fun VoiceDock(
    state: AppState, actions: PhoneActions, keyboard: Boolean, landscape: Boolean,
    expanded: Boolean, setExpanded: (Boolean) -> Unit, held: Int?, hold: (Int?) -> Unit,
    releaseHold: (Int) -> Unit,
    whisper: Int, selectWhisper: (Int) -> Unit, editTargets: () -> Unit,
    openVoice: () -> Unit, disconnect: () -> Unit,
) {
    val (full, target, selfMuted, selfDeaf, muted, push, hint) = state.dockPlan(whisper, keyboard, landscape)
    val showDetails = full && expanded
    val enabled = !state.reconnecting && !state.interrupted && state.micAllowed
    Box(Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = if (keyboard) 5.dp else 3.dp),
        contentAlignment = Alignment.Center) {
        Surface(
            Modifier.widthIn(max = 720.dp).fillMaxWidth(), shape = RoundedCornerShape(if (keyboard) 26.dp else 30.dp),
            color = MaterialTheme.colorScheme.surfaceContainer, tonalElevation = 0.dp, shadowElevation = 3.dp,
        ) {
            Column(Modifier.padding(horizontal = if (keyboard) 8.dp else 12.dp, vertical = if (full) 9.dp else 6.dp),
                verticalArrangement = Arrangement.spacedBy(if (full) 7.dp else 1.dp)) {
                if (state.interrupted || !state.micAllowed) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                        Icon(Icons.Default.MicOff, null, Modifier.size(16.dp), tint = Warning)
                        Text(if (state.interrupted) "Audio interrupted" else "Listening only",
                            Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
                        TextButton(if (state.interrupted) actions::resumeAudio else actions::permissions,
                            Modifier.heightIn(min = 44.dp)) { Text(if (state.interrupted) "Resume" else "Enable microphone") }
                    }
                }
                if (full) {
                    val expand by rememberUpdatedState(setExpanded)
                    var drag by remember { mutableStateOf(0f) }
                    Column(Modifier.fillMaxWidth().pointerInput(Unit) {
                        detectVerticalDragGestures(onDragStart = { drag = 0f }, onDragEnd = {
                            if (drag > 24.dp.toPx()) expand(false)
                            else if (drag < -24.dp.toPx()) expand(true)
                        }) { _, delta -> drag += delta }
                    }) {
                        Box(Modifier.fillMaxWidth().height(19.dp).testTag("dock-grabber")
                            .clickable(onClickLabel = if (showDetails) "Hide audio details" else "Show audio details") {
                                expand(!showDetails)
                            }.semantics { contentDescription = if (showDetails) "Hide audio details" else "Show audio details" },
                            contentAlignment = Alignment.Center) {
                            Box(Modifier.size(35.dp, 4.dp).clip(CircleShape)
                                .background(MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.4f)))
                        }
                        DockStatus(state, target, selectWhisper, editTargets, actions::speaker)
                    }
                    if (showDetails) DockDetails(state, actions, openVoice)
                }
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(if (keyboard) 6.dp else 8.dp)) {
                    if (landscape && !keyboard && target != null) TargetPicker(state, target, selectWhisper, editTargets)
                    DockToggle(if (selfMuted) Icons.Default.MicOff else Icons.Default.Mic,
                        if (selfMuted) "Unmute" else "Mute", "dock-mute", keyboard, selfMuted, actions::mute)
                    DockToggle(if (selfDeaf) Icons.Default.HeadsetOff else Icons.Default.Headphones,
                        if (selfDeaf) "Undeafen" else "Deafen", "dock-deafen", keyboard, selfDeaf, actions::deafen)
                    if (push) {
                        HoldControl(
                            0, held, hold, releaseHold, enabled, "Push to talk", "dock-ptt",
                            Modifier.weight(1f).heightIn(min = if (keyboard) 44.dp else 60.dp), hint,
                        ) { pressed ->
                            Row(Modifier.padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                Icon(if (pressed) Icons.Default.GraphicEq else Icons.Default.Mic, null, Modifier.size(19.dp),
                                    tint = if (pressed) Color.White else MaterialTheme.colorScheme.primary)
                                Column {
                                    Text(if (pressed) "Talking" else if (keyboard) "Hold" else if (target != null) "Talk" else "Hold to Talk",
                                        fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                        color = if (pressed) Color.White else MaterialTheme.colorScheme.onSurface)
                                    if (!keyboard && hint != "Hold to talk") Text(hint, style = MaterialTheme.typography.bodySmall,
                                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                            }
                        }
                    } else {
                        Column(Modifier.weight(1f).heightIn(min = if (keyboard) 44.dp else 60.dp)
                            .clip(CircleShape).background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.06f))
                            .semantics {
                                contentDescription = "Voice activity"
                                stateDescription = if (state.talking && !muted) "Talking" else hint
                            }.padding(horizontal = 12.dp, vertical = 6.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically)) {
                            if (!keyboard) Text(if (state.talking && !muted) "Talking" else hint,
                                style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Meter(if (state.reconnecting) 0f else state.level, state.talking && !muted, state.settings.threshold)
                        }
                    }
                    if (!keyboard && target != null) {
                        val shout = target.channel != null
                        HoldControl(target.id, held, hold, releaseHold, enabled,
                            (if (shout) "Shout: " else "Whisper: ") + target.label, "dock-whisper", Modifier.size(50.dp), "") { pressed ->
                            Icon(if (shout) Icons.Default.Campaign else Icons.Default.RecordVoiceOver, null, Modifier.size(21.dp),
                                tint = if (pressed) Color.White else MaterialTheme.colorScheme.primary)
                        }
                    }
                    if (!keyboard) DockToggle(Icons.Default.PhoneDisabled, "Disconnect", "dock-disconnect",
                        compact = false, latched = false, action = disconnect, destructive = true)
                }
            }
        }
    }
}

@Composable
private fun DockStatus(state: AppState, target: VoiceTarget?, select: (Int) -> Unit, edit: () -> Unit, speaker: () -> Unit) {
    val channel = state.channels.find { it.id == state.me?.channel }
    val channelText = when {
        state.reconnecting -> "Reconnecting…"
        channel?.parent == null && channel != null -> ""
        else -> channel?.name ?: "Not in a channel"
    }
    val transport = state.transport.takeUnless { state.reconnecting }.orEmpty()
        .let { if (it.isNotBlank() && state.rtt > 0) "$it · ${state.rtt} ms" else it }
    val route = state.route.takeUnless { state.reconnecting }.orEmpty()
    val small = MaterialTheme.typography.labelSmall
    val regular = MaterialTheme.typography.labelLarge
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = 4.dp)) {
        val available = constraints.maxWidth
        fun width(value: String) = measurer.measure(value, small).size.width
        val fixed = measurer.measure(channelText, regular).size.width +
            (target?.let { width(it.label) } ?: 0) + with(density) { 92.dp.roundToPx() }
        val showTransport = transport.isNotBlank() && fixed + width(transport) < available
        val showRoute = route.isNotBlank() && fixed + width(transport) + width(route) + with(density) { 8.dp.roundToPx() } < available
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
            Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Icon(if (state.reconnecting) Icons.Default.Sync else Icons.AutoMirrored.Filled.VolumeUp,
                    if (channelText.isEmpty()) "In ${state.roomTitle()}" else null, Modifier.size(19.dp),
                    tint = if (state.reconnecting) Warning else MaterialTheme.colorScheme.primary)
                if (channelText.isNotEmpty()) Text(channelText, style = regular, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (target != null) TargetPicker(state, target, select, edit)
            if (showRoute) Text(route, style = small, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
            if (showTransport) Text(transport, style = small,
                color = if (state.rtt > 150) Warning else MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
            if (!state.reconnecting) BarButton(Icons.Default.SpeakerPhone,
                if (state.speaker) "Use earpiece" else "Use speaker", "dock-speaker", speaker)
        }
    }
}

@Composable
private fun TargetPicker(state: AppState, target: VoiceTarget, select: (Int) -> Unit, edit: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    Box {
        Row(Modifier.widthIn(max = 94.dp).heightIn(min = 44.dp).clickable { menu = true }
            .semantics { contentDescription = "Whisper target: ${target.label}" },
            verticalAlignment = Alignment.CenterVertically) {
            Text(target.label, Modifier.clip(CircleShape).background(Accent.copy(alpha = 0.14f))
                .padding(horizontal = 8.dp, vertical = 5.dp), maxLines = 1, overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
        }
        DropdownMenu(menu, { menu = false }) {
            state.settings.targets.forEach { MenuItem(it.label) { menu = false; select(it.id) } }
            MenuItem("Edit Voice Targets…") { menu = false; edit() }
        }
    }
}

@Composable
private fun DockDetails(state: AppState, actions: PhoneActions, openVoice: () -> Unit) {
    Column(Modifier.fillMaxWidth().heightIn(max = 202.dp).verticalScroll(rememberScrollState()).testTag("dock-details")) {
        val settings = state.settings
        ChoiceRow("Microphone", settings.inputDevice, mapOf("" to "Automatic") + state.inputs.associateWith { it },
            Modifier.testTag("dock-details-input")) { actions.settings(settings.copy(inputDevice = it)) }
        ChoiceRow("Output", settings.outputDevice, mapOf("" to "Automatic") + state.outputs.associateWith { it },
            Modifier.testTag("dock-details-output")) { actions.settings(settings.copy(outputDevice = it)) }
        Box(Modifier.testTag("dock-details-noise")) {
            SwitchRow("Noise suppression", settings.noise) { actions.settings(settings.copy(noise = it)) }
        }
        GroupRow("All voice settings", icon = Icons.Default.Settings, arrow = true, onClick = openVoice)
    }
}

@Composable
private fun DockToggle(icon: ImageVector, label: String, tag: String, compact: Boolean, latched: Boolean,
    action: () -> Unit, destructive: Boolean = false) {
    Box(Modifier.size(if (compact) 44.dp else 50.dp).clip(CircleShape)
        .background(if (latched || destructive) Danger else MaterialTheme.colorScheme.onSurface.copy(alpha = 0.08f))
        .testTag(tag).clickable(role = Role.Button, onClick = action).semantics { selected = latched },
        contentAlignment = Alignment.Center) {
        Icon(icon, label, Modifier.size(22.dp), tint = if (latched || destructive) Color.White else MaterialTheme.colorScheme.onSurface)
    }
}

@Composable
private fun HoldControl(target: Int, held: Int?, hold: (Int?) -> Unit, releaseHold: (Int) -> Unit, enabled: Boolean, label: String, tag: String,
    modifier: Modifier, hint: String, content: @Composable (Boolean) -> Unit) {
    val change by rememberUpdatedState(hold)
    val stop by rememberUpdatedState(releaseHold)
    var pressedLocally by remember(target) { mutableStateOf(false) }
    val pressed = held == target
    fun release() {
        if (pressedLocally) stop(target)
        pressedLocally = false
    }
    fun start() {
        pressedLocally = true
        change(target)
    }
    DisposableEffect(target, enabled) { onDispose { release() } }
    Box(modifier.clip(CircleShape)
        .background(Accent.copy(alpha = if (pressed) 1f else if (enabled) 0.16f else 0.07f))
        .border(1.dp, Accent.copy(alpha = if (pressed) 0f else 0.32f), CircleShape)
        .testTag(tag).pointerInput(target, enabled) {
            if (enabled) detectTapGestures(onPress = {
                start()
                try { tryAwaitRelease() } finally { release() }
            })
        }.onFocusChanged { if (!it.isFocused) release() }
        .onKeyEvent {
            if (!enabled || it.key !in setOf(Key.Enter, Key.Spacebar, Key.DirectionCenter)) return@onKeyEvent false
            if (it.type == KeyEventType.KeyDown) start()
            if (it.type == KeyEventType.KeyUp) release()
            true
        }.focusable(enabled)
        .semantics(mergeDescendants = true) {
            contentDescription = label
            stateDescription = if (pressed) "Talking" else hint
            role = Role.Button
            if (enabled) {
                val description = if (pressed) "Stop talking" else "Start talking"
                onClick(description) { if (pressed) release() else start(); true }
                customActions = listOf(CustomAccessibilityAction(description) {
                    if (pressed) release() else start()
                    true
                })
            }
        }, contentAlignment = Alignment.Center) {
        content(pressed)
    }
}

@Composable
internal fun Meter(level: Float, open: Boolean, threshold: Float) {
    val outline = MaterialTheme.colorScheme.outlineVariant
    val idle = MaterialTheme.colorScheme.onSurfaceVariant
    Canvas(Modifier.fillMaxWidth().height(6.dp)) {
        val proportion = if (level < 0f) (level + 60f) / 60f else level
        val radius = CornerRadius(size.height / 2)
        drawRoundRect(outline, cornerRadius = radius)
        drawRoundRect(if (open) Speaking else idle, size = Size(maxOf(5.dp.toPx(), size.width * proportion.coerceIn(0f, 1f)), size.height),
            cornerRadius = radius)
        val x = size.width * ((threshold + 60f) / 60f).coerceIn(0f, 1f)
        drawLine(idle, Offset(x, 0f), Offset(x, size.height), strokeWidth = 1.5.dp.toPx())
    }
}
