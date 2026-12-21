package org.thenets.mumbleneo.nativeclient.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material.icons.filled.VideocamOff
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.thenets.mumbleneo.nativeclient.AppState
import org.thenets.mumbleneo.nativeclient.PhoneActions

internal fun sendQualityDescription(value: String) = when (value) {
    "high" -> "Up to 720p at 30 fps"
    "mid" -> "Up to 540p at 30 fps, 1 Mbit/s"
    "low" -> "Up to 360p at 30 fps, 500 kbit/s"
    "verylow" -> "180p at 15 fps, 150 kbit/s"
    else -> "Up to 720p at 30 fps, adapting to your connection"
}

internal fun viewQualityDescription(value: String) = when (value) {
    "high" -> "The best each camera sends"
    "mid" -> "Up to 540p at 30 fps"
    "low" -> "Up to 360p at 15 fps"
    "verylow" -> "Up to 180p at 8 fps"
    else -> "Sized to each tile, adapting to your connection"
}

@Composable
internal fun CameraControl(state: AppState, actions: PhoneActions) {
    var menu by remember { mutableStateOf(false) }
    val label = if (state.cameraOn) "Turn camera off" else "Turn camera on"
    Box {
        Box(
            Modifier.size(48.dp).testTag("camera-button").combinedClickable(
                role = Role.Button, onClickLabel = label, onLongClickLabel = "Camera settings",
                onClick = actions::camera, onLongClick = { menu = true },
            ).semantics { contentDescription = label }, contentAlignment = Alignment.Center,
        ) {
            Icon(if (state.cameraOn) Icons.Default.Videocam else Icons.Default.VideocamOff,
                null, tint = MaterialTheme.colorScheme.primary)
        }
        DropdownMenu(menu, { menu = false }) {
            cameraDevices.forEach { (id, name) ->
                val chosen = (id == "front") == state.settings.front
                MenuItem(if (chosen) "✓  $name" else name) {
                    menu = false
                    actions.settings(state.settings.copy(front = id == "front"))
                }
            }
            HorizontalDivider()
            cameraQualities.forEach { (id, name) ->
                MenuItem(if (id == state.settings.quality) "✓  $name" else name) {
                    menu = false
                    actions.settings(state.settings.copy(quality = id))
                }
            }
        }
    }
}

private data class Tile(val session: Int, val name: String)

@Composable
internal fun CamerasScreen(state: AppState, focus: Int?, setFocus: (Int?) -> Unit, actions: PhoneActions) {
    val tiles = buildList {
        if (state.cameraOn) add(Tile(0, "You"))
        state.cameraPeers().forEach { add(Tile(it.session, it.name)) }
    }
    val focused = tiles.firstOrNull { it.session == focus }
    val current by rememberUpdatedState(actions)
    LaunchedEffect(focused?.session, state.settings.autoShow) { actions.watch(focused?.session ?: 0) }
    DisposableEffect(Unit) { onDispose { current.watch(null) } }

    if (tiles.isEmpty()) {
        val blocker = when {
            state.reconnecting -> "Camera is unavailable while reconnecting."
            state.cameraBlocker.isNotBlank() -> state.cameraBlocker
            else -> ""
        }
        EmptyState(Icons.Default.VideocamOff, "No Cameras On", blocker.ifBlank { "Nobody in your channel has a camera on." },
            Modifier.fillMaxSize()) {
            if (!state.reconnecting) Button(actions::camera,
                colors = ButtonDefaults.buttonColors(containerColor = Accent, contentColor = Color.White)) {
                Text(if (blocker.isBlank()) "Turn Your Camera On" else "Try Again")
            }
        }
        return
    }

    BoxWithConstraints(Modifier.fillMaxSize().testTag("camera-grid").padding(8.dp)) {
        val wide = maxWidth > maxHeight
        val stripHeight = maxOf(64.dp, (maxHeight - 16.dp) / 4)
        val stripWidth = maxOf(112.dp, (maxWidth - 16.dp) / 3)
        if (focused == null) {
            val columns = if (wide) 3 else if (tiles.size == 1) 1 else 2
            Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                tiles.chunked(columns).forEach { row ->
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        row.forEach { tile ->
                            CameraTile(state, actions, tile, Modifier.weight(1f).aspectRatio(16f / 9f)) { setFocus(tile.session) }
                        }
                        repeat(columns - row.size) { Box(Modifier.weight(1f)) }
                    }
                }
            }
        } else {
            val rest = tiles.filter { it.session != focused.session }
            if (wide) Row(Modifier.fillMaxSize(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                CameraTile(state, actions, focused, Modifier.weight(1f).fillMaxSize(), focused = true) { setFocus(null) }
                if (rest.isNotEmpty()) Column(Modifier.width(stripHeight * (16f / 9f)).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    rest.forEach { tile -> CameraTile(state, actions, tile, Modifier.fillMaxWidth().aspectRatio(16f / 9f)) { setFocus(tile.session) } }
                }
            } else Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                CameraTile(state, actions, focused, Modifier.weight(1f).fillMaxWidth(), focused = true) { setFocus(null) }
                if (rest.isNotEmpty()) Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    rest.forEach { tile -> CameraTile(state, actions, tile, Modifier.width(stripWidth).aspectRatio(16f / 9f)) { setFocus(tile.session) } }
                }
            }
        }
    }
}

@Composable
private fun CameraTile(state: AppState, actions: PhoneActions, tile: Tile, modifier: Modifier, focused: Boolean = false, select: () -> Unit) {
    DisposableEffect(tile.session) {
        onDispose { actions.tileSize(tile.session, 0, 0) }
    }
    Box(modifier.onSizeChanged { actions.tileSize(tile.session, it.width, it.height) }.clip(RoundedCornerShape(10.dp)).background(Color(0xff16171c))
        .then(if (tile.session == 0) Modifier else Modifier.clickable(
            onClickLabel = if (focused) "Back to all cameras" else "Enlarge ${tile.name}’s camera", role = Role.Button,
            onClick = select,
        )), contentAlignment = Alignment.Center) {
        val frame = (state.liveFrames?.collectAsState()?.value ?: state.frames)[tile.session]
        if (frame != null) Image(frame.asImageBitmap(), null,
            Modifier.fillMaxSize().scale(scaleX = if (tile.session == 0 && state.settings.front) -1f else 1f, scaleY = 1f),
            contentScale = if (focused) ContentScale.Fit else ContentScale.Crop)
        else Icon(Icons.Default.Videocam, null, Modifier.size(30.dp), tint = Color.White.copy(alpha = 0.5f))
        Text(tile.name, Modifier.align(Alignment.BottomStart).fillMaxWidth()
            .background(Brush.verticalGradient(listOf(Color.Transparent, Color.Black.copy(alpha = 0.7f))))
            .padding(horizontal = 9.dp, vertical = 6.dp), color = Color.White,
            style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}
