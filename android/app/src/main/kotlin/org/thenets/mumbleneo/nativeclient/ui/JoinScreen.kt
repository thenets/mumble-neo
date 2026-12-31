package org.thenets.mumbleneo.nativeclient.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.History
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberSwipeToDismissBoxState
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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import org.thenets.mumbleneo.R
import org.thenets.mumbleneo.core.Address
import org.thenets.mumbleneo.nativeclient.AppState
import org.thenets.mumbleneo.nativeclient.PhoneActions
import org.thenets.mumbleneo.nativeclient.TrustPrompt

/** The launcher icon's two layers (108 dp, the middle 72 dp showing), in a rounded tile. */
@Composable
private fun Logo() {
    Box(Modifier.size(72.dp).clip(RoundedCornerShape(18.dp)), contentAlignment = Alignment.Center) {
        Image(painterResource(R.mipmap.ic_launcher_background), null, Modifier.requiredSize(108.dp))
        Image(painterResource(R.mipmap.ic_launcher_foreground), null, Modifier.requiredSize(108.dp))
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun JoinScreen(state: AppState, actions: PhoneActions) {
    var name by rememberSaveable { mutableStateOf(state.name) }
    var address by rememberSaveable { mutableStateOf(state.address.ifBlank { state.recent.firstOrNull().orEmpty() }) }
    var password by remember { mutableStateOf("") }
    var passwordServer by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var advanced by rememberSaveable { mutableStateOf(false) }
    var revealed by remember { mutableStateOf(false) }
    var recover by remember { mutableStateOf(false) }
    val nameFocus = remember { FocusRequester() }
    val addressFocus = remember { FocusRequester() }
    val passwordFocus = remember { FocusRequester() }
    val codeFocus = remember { FocusRequester() }
    val focus = LocalFocusManager.current
    val busy = state.joining
    val ready = address.isNotBlank() && name.isNotBlank() && !busy
    fun submit() {
        if (!ready) return
        focus.clearFocus()
        actions.join(address.trim(), name.trim(), password.takeIf { passwordServer == credentialServer(address) }.orEmpty(),
            state.remember, code.trim())
    }
    fun setAddress(value: String) {
        if (credentialServer(address) != credentialServer(value)) {
            password = ""
            passwordServer = ""
            code = ""
        }
        address = value
    }
    LaunchedEffect(state.address) {
        if (state.address.isNotBlank() && credentialServer(address) != credentialServer(state.address)) setAddress(state.address)
    }
    LaunchedEffect(state.name) {
        if (name.isBlank() && state.name.isNotBlank()) name = state.name
    }
    LaunchedEffect(address, state.remember) {
        if (password.isEmpty() && state.remember && address.isNotBlank()) {
            password = actions.password(address.trim())
            passwordServer = credentialServer(address)
        }
    }
    LaunchedEffect(state.error, state.errorField, busy, advanced) {
        if (state.error.isNotBlank() && !busy) {
            when (state.errorField) {
                "name" -> nameFocus.requestFocus()
                "address" -> addressFocus.requestFocus()
                "password" -> passwordFocus.requestFocus()
                "code" -> if (advanced) codeFocus.requestFocus() else advanced = true
            }
        }
    }
    fun errorFor(vararg fields: String) = state.error.takeIf { it.isNotBlank() && state.errorField in fields }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 18.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(19.dp),
    ) {
        Column(
            Modifier.fillMaxWidth().padding(top = 23.dp, bottom = 5.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Logo()
            Text("Join a Server", style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
            Text("Voice chat with end-to-end encryption.", style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        }
        Group("Display Name") {
            PlainField(name, { name = it }, "Display name", Modifier.testTag("join-name").focusRequester(nameFocus),
                enabled = !busy, ime = ImeAction.Next, submit = { addressFocus.requestFocus() })
        }
        errorFor("name")?.let { JoinError(it) }
        Group("Server Address") {
            PlainField(address, ::setAddress, "host:port", Modifier.testTag("join-address").focusRequester(addressFocus),
                enabled = !busy, keyboard = KeyboardType.Uri, ime = ImeAction.Next, submit = { passwordFocus.requestFocus() })
        }
        errorFor("address")?.let { JoinError(it) }
        Group("Password") {
            Row(verticalAlignment = Alignment.CenterVertically) {
                PlainField(password, { password = it; passwordServer = credentialServer(address) }, "Optional",
                    Modifier.weight(1f).testTag("join-password").focusRequester(passwordFocus),
                    enabled = !busy, keyboard = if (revealed) KeyboardType.Text else KeyboardType.Password,
                    transformation = if (revealed) VisualTransformation.None else PasswordVisualTransformation(),
                    ime = ImeAction.Go, submit = ::submit)
                IconButton({ revealed = !revealed }, enabled = !busy) {
                    Icon(if (revealed) Icons.Default.VisibilityOff else Icons.Default.Visibility,
                        if (revealed) "Hide password" else "Show password",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            GroupDivider()
            SwitchRow("Remember password", state.remember, enabled = !busy) {
                actions.profile(state.name, state.defaultAddress, it)
            }
            GroupDivider()
            GroupRow("Advanced", onClick = if (busy) null else ({ advanced = !advanced })) {
                Icon(if (advanced) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                    if (advanced) "Expanded" else "Collapsed", tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (advanced) {
                GroupDivider()
                PlainField(code, { code = it }, "Admin token or link code",
                    Modifier.testTag("join-code").focusRequester(codeFocus), enabled = !busy,
                    ime = ImeAction.Go, submit = ::submit)
            }
        }
        errorFor("password", "code")?.let { JoinError(it) }
        if (state.error.isNotBlank() && state.errorField !in setOf("name", "address", "password", "code")) {
            Group { JoinError(state.error) }
        }
        Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
            Button(
                ::submit, Modifier.fillMaxWidth().heightIn(min = 50.dp).testTag("join-submit"),
                enabled = ready, colors = ButtonDefaults.buttonColors(containerColor = Accent, contentColor = Color.White),
            ) {
                if (busy) CircularProgressIndicator(
                    Modifier.padding(end = 8.dp).size(18.dp), strokeWidth = 2.dp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(if (busy) state.phase.ifBlank { "Connecting…" } else "Join", style = MaterialTheme.typography.titleMedium)
            }
            if (busy) TextButton(actions::disconnect, Modifier.testTag("join-cancel")) { Text("Cancel") }
        }
        if (state.recent.isNotEmpty()) Group("Recent Servers") {
            state.recent.forEachIndexed { index, recent ->
                key(recent) {
                    if (index > 0) GroupDivider(start = 45)
                    SwipeToDismissBox(
                        state = rememberSwipeToDismissBoxState(),
                        enableDismissFromStartToEnd = false,
                        enableDismissFromEndToStart = !busy,
                        onDismiss = { actions.forget(recent) },
                        backgroundContent = {
                            Box(Modifier.fillMaxSize().background(Danger).padding(horizontal = 16.dp),
                                contentAlignment = Alignment.CenterEnd) { Text("Forget", color = Color.White) }
                        },
                    ) {
                        GroupRow(
                            recent, Modifier.background(MaterialTheme.colorScheme.surface).semantics {
                                customActions = listOf(CustomAccessibilityAction("Forget") {
                                    if (busy) false else { actions.forget(recent); true }
                                })
                            },
                            subtitle = state.recentNames[recent]?.takeIf { it.isNotBlank() }?.let { "as $it" },
                            icon = Icons.Default.History,
                            onClick = if (busy) null else ({
                                setAddress(recent)
                                name = state.recentNames[recent]?.takeIf { it.isNotBlank() } ?: name
                                password = if (state.remember) actions.password(recent) else ""
                                passwordServer = credentialServer(recent)
                            }),
                        ) {
                            if (credentialServer(recent) == credentialServer(address)) {
                                Icon(Icons.Default.Check, "Selected", tint = MaterialTheme.colorScheme.primary)
                            }
                        }
                    }
                }
            }
        }
        if (state.hasLegacy && credentialServer(address) !in state.recovered) Group {
            GroupRow("Recover previous account", arrow = true, onClick = if (busy) null else ({
                if (address.isBlank()) addressFocus.requestFocus() else recover = true
            }))
        }
    }
    if (recover) AlertDialog(
        onDismissRequest = { recover = false },
        title = { Text("Recover previous account?") },
        text = { Text("Continue with your previous Mumble Neo account on ${address.trim()}?") },
        confirmButton = {
            TextButton({
                recover = false
                val entered = password.takeIf { passwordServer == credentialServer(address) }.orEmpty()
                actions.recover(address.trim(), entered)
            }) { Text("Continue") }
        },
        dismissButton = { TextButton({ recover = false }) { Text("Cancel") } },
    )
    state.trust?.let { TrustSheet(it, actions::trust) }
}

internal fun credentialServer(address: String): String = Address.normalize(address) ?: address.trim()

@Composable
internal fun PlainField(
    value: String,
    change: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    keyboard: KeyboardType = KeyboardType.Text,
    ime: ImeAction = ImeAction.Done,
    transformation: VisualTransformation = VisualTransformation.None,
    submit: () -> Unit = {},
) {
    BasicTextField(
        value, change, modifier.fillMaxWidth().heightIn(min = 48.dp).semantics { contentDescription = placeholder },
        enabled = enabled, singleLine = true, visualTransformation = transformation,
        keyboardOptions = KeyboardOptions(keyboardType = keyboard, imeAction = ime, autoCorrectEnabled = false),
        keyboardActions = KeyboardActions(onNext = { submit() }, onGo = { submit() }, onDone = { submit() }),
        textStyle = MaterialTheme.typography.bodyLarge.copy(color = MaterialTheme.colorScheme.onSurface),
        cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
        decorationBox = { inner ->
            Box(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp), contentAlignment = Alignment.CenterStart) {
                if (value.isEmpty()) Text(placeholder, color = MaterialTheme.colorScheme.onSurfaceVariant)
                inner()
            }
        },
    )
}

@Composable
internal fun SwitchRow(title: String, value: Boolean, enabled: Boolean = true, change: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().toggleable(value, enabled = enabled, role = Role.Switch, onValueChange = change)
            .heightIn(min = 51.dp).padding(horizontal = 14.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(title, Modifier.weight(1f), color = if (enabled) MaterialTheme.colorScheme.onSurface
            else MaterialTheme.colorScheme.onSurfaceVariant)
        Switch(value, onCheckedChange = null, enabled = enabled)
    }
}

@Composable
private fun JoinError(error: String) {
    Row(Modifier.padding(horizontal = 14.dp, vertical = 6.dp).testTag("join-error"),
        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Default.Warning, null, Modifier.size(17.dp), tint = MaterialTheme.colorScheme.error)
        Text(error, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TrustSheet(prompt: TrustPrompt, action: (Boolean) -> Unit) {
    ModalBottomSheet(onDismissRequest = { action(false) }) {
        val changed = prompt.previous != null
        Column(Modifier.verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(if (changed) Icons.Default.Warning else Icons.Default.Lock, null, Modifier.size(32.dp),
                    tint = if (changed) Danger else Warning)
                Text(if (changed) "The Certificate Changed" else "Unverified Certificate",
                    style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
            }
            Text(if (changed) "${prompt.address} presented a different certificate from the one you trusted. Confirm the replacement with the server administrator before forgetting the old certificate."
                else "${prompt.address} uses a certificate that no certificate authority vouches for.")
            prompt.previous?.let { Fingerprint("Trusted", it) }
            Fingerprint(if (changed) "Presented now" else "SHA-256 fingerprint", prompt.fingerprint)
            if (!changed) Text(
                "If the fingerprint matches the one the server administrator gave you, trust it to connect.",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Button(
                { action(true) }, Modifier.fillMaxWidth().heightIn(min = 50.dp)
                    .testTag(if (changed) "tofu-forget" else "tofu-trust"),
                colors = ButtonDefaults.buttonColors(containerColor = if (changed) Danger else Accent, contentColor = Color.White),
            ) { Text(if (changed) "Forget the Old Certificate" else "Trust and Connect") }
            TextButton({ action(false) }, Modifier.fillMaxWidth()) { Text("Cancel") }
        }
    }
}

@Composable
internal fun Fingerprint(title: String, value: String) {
    Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(title, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        SelectionContainer {
            Text(value.filterNot { it == ':' || it.isWhitespace() }.chunked(4).joinToString(" "), style = MaterialTheme.typography.bodyMedium,
                fontFamily = FontFamily.Monospace)
        }
    }
}
