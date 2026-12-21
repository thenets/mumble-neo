package org.thenets.mumbleneo.nativeclient.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.BugReport
import androidx.compose.material.icons.filled.ConfirmationNumber
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.Palette
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.RemoveCircleOutline
import androidx.compose.material.icons.filled.Router
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.thenets.mumbleneo.nativeclient.AppState
import org.thenets.mumbleneo.nativeclient.PhoneActions
import kotlin.math.roundToInt

internal enum class SettingsPage(val title: String, val icon: ImageVector) {
    Profile("Profile", Icons.Default.Person),
    Voice("Voice", Icons.Default.Mic),
    Playback("Playback", Icons.AutoMirrored.Filled.VolumeUp),
    Video("Video", Icons.Default.Videocam),
    Chat("Text & Chat", Icons.AutoMirrored.Filled.Chat),
    Appearance("Appearance", Icons.Default.Palette),
    Identity("Identity", Icons.Default.Key),
    Tokens("Tokens", Icons.Default.ConfirmationNumber),
    Connection("Connection", Icons.Default.Router),
    Diagnostics("Diagnostics", Icons.Default.BugReport);

    val route = "settings/" + name.lowercase()

    companion object {
        fun forRoute(route: String) = entries.firstOrNull { it.route == route }
        fun from(value: String) = entries.firstOrNull { it.name.equals(value, true) || it.title.equals(value, true) }
    }
}

internal val cameraQualities = linkedMapOf("auto" to "Auto", "high" to "High", "mid" to "Mid",
    "low" to "Low", "verylow" to "Very low")
internal val cameraDevices = linkedMapOf("front" to "Front camera", "back" to "Back camera")

@Composable
internal fun SettingsIndex(state: AppState, push: (String) -> Unit) {
    SettingsScroll {
        Group(footer = state.versions.entries.joinToString(" · ") { "${it.key} ${it.value}" }.ifEmpty { null }) {
            SettingsPage.entries.forEachIndexed { index, item ->
                if (index > 0) GroupDivider(43)
                GroupRow(item.title, Modifier.testTag("settings-pane-${item.title}"), icon = item.icon,
                    arrow = true, onClick = { push(item.route) })
            }
        }
        Group {
            GroupRow("Third-party notices", arrow = true, onClick = { push("notices") })
        }
    }
}

@Composable
private fun SettingsScroll(content: @Composable androidx.compose.foundation.layout.ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(15.dp), content = content)
}

@Composable
internal fun SettingsPane(pane: SettingsPage, state: AppState, actions: PhoneActions, dialog: (Overlay) -> Unit) {
    val s = state.settings
    SettingsScroll {
        when (pane) {
            SettingsPage.Profile -> Group(footer = "Passwords are stored in Android’s protected app storage.") {
                EditableSetting("Display name", state.name) { actions.profile(it, state.defaultAddress, state.remember) }
                GroupDivider()
                EditableSetting("Default server", state.defaultAddress, "host:port") { actions.profile(state.name, it, state.remember) }
                GroupDivider()
                SwitchRow("Remember server passwords", state.remember) { actions.profile(state.name, state.defaultAddress, it) }
            }
            SettingsPage.Voice -> {
                Group("Transmit", footer = when (s.micMode) {
                    "ptt" -> "Hold the talk button to speak."
                    "ptt-mute" -> "Hold the talk button to unmute and speak."
                    else -> "The microphone opens when you speak."
                }) {
                    ChoiceRow("Mode", s.micMode, linkedMapOf("vad" to "Voice activity", "ptt" to "Push to talk",
                        "ptt-mute" to "Push to talk and mute")) { actions.settings(s.copy(micMode = it)) }
                    GroupDivider()
                    ChoiceRow("Microphone", s.inputDevice, mapOf("" to "System default") + state.inputs.associateWith { it }) {
                        actions.settings(s.copy(inputDevice = it))
                    }
                }
                Group(footer = "Sets the gain and opens the gate when you speak, from your microphone’s own levels.") {
                    SwitchRow("Auto-enhance input", s.audioAuto) { actions.settings(s.copy(audioAuto = it)) }
                }
                Group("Manual") {
                    SliderRow("Input gain", s.gainDb, -12f..24f, 1f, "${s.gainDb.roundToInt()} dB", !s.audioAuto) {
                        actions.settings(s.copy(gainDb = it))
                    }
                    GroupDivider()
                    SliderRow("Open threshold", s.threshold, -60f..-6f, 1f, "${s.threshold.roundToInt()} dB", !s.audioAuto) {
                        actions.settings(s.copy(threshold = it))
                    }
                    GroupDivider()
                    SliderRow("Release after", s.releaseMs.toFloat(), 0f..1500f, 50f, "${s.releaseMs} ms", !s.audioAuto) {
                        actions.settings(s.copy(releaseMs = it.roundToInt()))
                    }
                }
                Group("Processing") {
                    SwitchRow("Echo cancellation", s.echo) { actions.settings(s.copy(echo = it)) }
                    GroupDivider()
                    SwitchRow("Noise suppression", s.noise) { actions.settings(s.copy(noise = it)) }
                    GroupDivider()
                    SwitchRow("Automatic gain control", s.autoGain, enabled = s.echo || s.noise) {
                        actions.settings(s.copy(autoGain = it))
                    }
                }
            }
            SettingsPage.Playback -> {
                Group("Output") {
                    ChoiceRow("Output device", s.outputDevice, mapOf("" to "System default") + state.outputs.associateWith { it }) {
                        actions.settings(s.copy(outputDevice = it))
                    }
                    GroupDivider()
                    val percent = s.outputVolume * 100
                    SliderRow("Volume", percent, 0f..200f, 5f, "${percent.roundToInt()}%") {
                        actions.settings(s.copy(outputVolume = it / 100f))
                    }
                    GroupDivider()
                    SwitchRow("Auto-enhance output", s.outputAuto) { actions.settings(s.copy(outputAuto = it)) }
                }
                Group("Jitter buffer") {
                    SliderRow("Minimum", s.jitterMinMs.toFloat(), 20f..200f, 10f, "${s.jitterMinMs} ms") {
                        actions.settings(s.copy(jitterMinMs = it.roundToInt(), jitterMaxMs = maxOf(s.jitterMaxMs, it.roundToInt())))
                    }
                    GroupDivider()
                    SliderRow("Maximum", s.jitterMaxMs.toFloat(), 60f..1000f, 10f, "${s.jitterMaxMs} ms") {
                        actions.settings(s.copy(jitterMaxMs = it.roundToInt(), jitterMinMs = minOf(s.jitterMinMs, it.roundToInt())))
                    }
                }
            }
            SettingsPage.Video -> {
                Group("Camera", footer = sendQualityDescription(s.quality)) {
                    ChoiceRow("Camera", if (s.front) "front" else "back", cameraDevices) {
                        actions.settings(s.copy(front = it == "front"))
                    }
                    GroupDivider()
                    ChoiceRow("Camera quality", s.quality, cameraQualities) { actions.settings(s.copy(quality = it)) }
                }
                Group("Incoming video", footer = viewQualityDescription(s.viewQuality)) {
                    ChoiceRow("Incoming video quality", s.viewQuality, cameraQualities) { actions.settings(s.copy(viewQuality = it)) }
                    GroupDivider()
                    SwitchRow("Show cameras automatically", s.autoShow) { actions.settings(s.copy(autoShow = it)) }
                }
            }
            SettingsPage.Chat -> {
                Group("Sending") {
                    ChoiceRow("Send with", s.sendOnEnter.toString(),
                        linkedMapOf("true" to "Return", "false" to "Send button")) {
                        actions.settings(s.copy(sendOnEnter = it == "true"))
                    }
                }
                Group("Messages") {
                    SwitchRow("Highlight messages that mention me", s.mentions) { actions.settings(s.copy(mentions = it)) }
                    GroupDivider()
                    SwitchRow("Group messages from the same person", s.groupMessages) {
                        actions.settings(s.copy(groupMessages = it))
                    }
                }
                Group("Sounds") {
                    SwitchRow("Sound for new messages", s.notifySound) { actions.settings(s.copy(notifySound = it)) }
                    GroupDivider()
                    SwitchRow("Sound when someone joins or leaves your channel", s.presenceSound) {
                        actions.settings(s.copy(presenceSound = it))
                    }
                }
            }
            SettingsPage.Appearance -> Group {
                AppearancePicker(s.theme) { actions.settings(s.copy(theme = it)) }
                GroupDivider()
                ChoiceRow("Chat text size", s.textScale.toString(), (0..4).associate { it.toString() to "${100 + 10 * it}%" }) {
                    actions.settings(s.copy(textScale = it.toInt()))
                }
                GroupDivider()
                SwitchRow("Reduce motion", s.reduceMotion) { actions.settings(s.copy(reduceMotion = it)) }
            }
            SettingsPage.Identity -> {
                Group(footer = "Your identity key is kept in the Android Keystore. To use your account from another device, create a link code there and enter it here when you join.") {
                    Fingerprint("Fingerprint", state.fingerprint.ifBlank { "—" })
                }
                Group {
                    GroupRow("Linked devices and keys…", arrow = true, onClick = { dialog(Overlay.Identity) })
                }
            }
            SettingsPage.Tokens -> TokensPane(state, actions)
            SettingsPage.Connection -> {
                Group("Session") {
                    ValueRow("Server", state.address.ifBlank { "Not connected" })
                    if (state.transport.isNotBlank()) {
                        GroupDivider()
                        ValueRow("Transport", if (state.transport.equals("quic", true)) "QUIC (UDP)" else "WebSocket relay")
                    }
                    if (state.rtt > 0) {
                        GroupDivider()
                        ValueRow("Round trip", "${state.rtt} ms")
                    }
                }
                if (state.versions.isNotEmpty()) Group("About") {
                    state.versions.entries.forEachIndexed { index, entry ->
                        if (index > 0) GroupDivider()
                        ValueRow(entry.key, entry.value)
                    }
                }
                Group {
                    GroupRow("Updates", subtitle = if (state.updateAvailable) "An update is available" else null,
                        arrow = true, onClick = actions::updates)
                }
            }
            SettingsPage.Diagnostics -> {
                DisposableEffect(actions) { onDispose { actions.hold(null) } }
                Group(footer = "Hear your voice after a round trip to the server. This keeps the mic open until you switch it off or leave Diagnostics.") {
                    SwitchRow("Loopback test", state.loopback,
                        enabled = state.micAllowed && !state.interrupted && !state.reconnecting &&
                            state.me?.selfMute == false && state.me?.selfDeaf == false) {
                        actions.hold(if (it) 31 else null)
                    }
                }
                Group("Input") {
                    GroupRow("Level") {
                        Column(Modifier.weight(1f)) { Meter(state.level, state.talking, s.threshold) }
                    }
                    GroupDivider()
                    ValueRow("Microphone", when {
                        state.interrupted -> "Interrupted"
                        state.micAllowed -> "Available"
                        else -> "Listen-only"
                    })
                }
                Group("Network") {
                    if (state.transport.isNotBlank()) ValueRow("Transport", state.transport)
                    if (state.rtt > 0) {
                        GroupDivider()
                        ValueRow("Round trip", "${state.rtt} ms")
                    }
                    if (state.diagnostics.isNotBlank()) SelectionContainer {
                        Text(state.diagnostics, Modifier.padding(12.dp), fontFamily = FontFamily.Monospace,
                            style = MaterialTheme.typography.bodySmall)
                    } else if (state.transport.isBlank()) GroupRow("Not connected.")
                }
            }
        }
    }
}

@Composable
private fun AppearancePicker(selected: String, select: (String) -> Unit) {
    val options = linkedMapOf("system" to "System", "light" to "Light", "dark" to "Dark")
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        if (maxWidth < 250.dp || LocalDensity.current.fontScale > 1.4f) {
            ChoiceRow("Appearance", selected, options, select = select)
        } else {
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)
                .clip(RoundedCornerShape(10.dp)).background(MaterialTheme.colorScheme.secondaryContainer)
                .selectableGroup().padding(3.dp), horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                options.forEach { (value, title) ->
                    val active = value == selected
                    Text(title, Modifier.weight(1f).heightIn(min = 43.dp).clip(RoundedCornerShape(8.dp))
                        .then(if (active) Modifier.background(MaterialTheme.colorScheme.surface) else Modifier)
                        .selectable(active, role = Role.RadioButton, onClick = { select(value) })
                        .padding(horizontal = 4.dp, vertical = 10.dp),
                        textAlign = TextAlign.Center, fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal)
                }
            }
        }
    }
}

@Composable
internal fun ChoiceRow(label: String, choice: String, choices: Map<String, String>, modifier: Modifier = Modifier,
    select: (String) -> Unit) {
    var menu by remember { mutableStateOf(false) }
    androidx.compose.foundation.layout.Box(modifier.fillMaxWidth()) {
        GroupRow(label, subtitle = choices[choice] ?: choice, arrow = true, onClick = { menu = true })
        DropdownMenu(menu, { menu = false }) {
            choices.forEach { (id, name) -> MenuItem(name) { menu = false; select(id) } }
        }
    }
}

@Composable
internal fun SliderRow(label: String, value: Float, range: ClosedFloatingPointRange<Float>, step: Float,
    display: String, enabled: Boolean = true, update: (Float) -> Unit) {
    Column(Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, top = 10.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(label)
            Text(display, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Slider(value.coerceIn(range.start, range.endInclusive), update,
            modifier = Modifier.semantics { contentDescription = label; stateDescription = display },
            enabled = enabled, valueRange = range,
            steps = (((range.endInclusive - range.start) / step).roundToInt() - 1).coerceAtLeast(0))
    }
}

@Composable
internal fun ValueRow(label: String, value: String) {
    GroupRow(label) {
        SelectionContainer {
            Text(value, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
        }
    }
}

@Composable
private fun EditableSetting(label: String, value: String, placeholder: String = label, update: (String) -> Unit) {
    Column(Modifier.fillMaxWidth().padding(top = 8.dp)) {
        Text(label, Modifier.padding(horizontal = 14.dp), color = MaterialTheme.colorScheme.onSurfaceVariant,
            style = MaterialTheme.typography.labelMedium)
        PlainField(value, update, placeholder)
    }
}

@Composable
private fun TokensPane(state: AppState, actions: PhoneActions) {
    var token by rememberSaveable { mutableStateOf("") }
    fun add() {
        val value = token.trim()
        if (value.isNotEmpty() && value !in state.tokens && state.tokens.size < 32) actions.tokens(state.tokens + value)
        token = ""
    }
    Group("Tokens for ${state.address}", footer = "A token puts you in the server’s matching #token group, which may let you into channels.") {
        state.tokens.forEach {
            GroupRow(it) {
                BarButton(Icons.Default.RemoveCircleOutline, "Remove $it") { actions.tokens(state.tokens - it) }
            }
            GroupDivider()
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            PlainField(token, { token = it.take(128) }, "New token", Modifier.weight(1f), submit = ::add)
            TextButton(::add, enabled = token.isNotBlank() && state.tokens.size < 32) { Text("Add") }
        }
    }
}

@Composable
internal fun NoticesScreen() {
    val context = LocalContext.current
    val notice by produceState("", context) {
        value = withContext(Dispatchers.IO) {
            runCatching { context.assets.open("THIRD_PARTY_NOTICES.txt").bufferedReader().use { it.readText() } }
                .getOrDefault("Third-party notices could not be loaded.")
        }
    }
    SelectionContainer {
        Text(notice, Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
            style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
    }
}
