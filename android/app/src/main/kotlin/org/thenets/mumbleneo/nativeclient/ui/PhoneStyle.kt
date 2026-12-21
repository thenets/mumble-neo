package org.thenets.mumbleneo.nativeclient.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal val Accent = Color(0xff5865f2)
internal val Speaking = Color(0xff3ba55d)
internal val Danger = Color(0xffed4245)
internal val Warning = Color(0xfffaa61a)
internal val GroupShape = RoundedCornerShape(12.dp)

@Composable
internal fun PhoneTheme(dark: Boolean, content: @Composable () -> Unit) {
    val colors = if (dark) darkColorScheme(
        primary = Color(0xffaab1ff), onPrimary = Color(0xff11143d),
        primaryContainer = Color(0xff343c86), onPrimaryContainer = Color(0xffe4e5ff),
        secondary = Color(0xffb0b0b7), secondaryContainer = Color(0xff313135),
        background = Color(0xff101011), onBackground = Color(0xfff3f3f6),
        surface = Color(0xff202022), onSurface = Color(0xfff3f3f6),
        surfaceVariant = Color(0xff2d2d31), onSurfaceVariant = Color(0xffb4b4bc),
        surfaceContainer = Color(0xff29292c), outlineVariant = Color(0xff414147),
        error = Color(0xffff7476),
    ) else lightColorScheme(
        primary = Color(0xff4452d0), onPrimary = Color.White,
        primaryContainer = Color(0xffe2e5ff), onPrimaryContainer = Color(0xff1b2577),
        secondary = Color(0xff61616b), secondaryContainer = Color(0xffededf1),
        background = Color(0xfff2f2f7), onBackground = Color(0xff17171a),
        surface = Color.White, onSurface = Color(0xff17171a),
        surfaceVariant = Color(0xffeaeaf0), onSurfaceVariant = Color(0xff5c5c64),
        surfaceContainer = Color(0xfffafafd), outlineVariant = Color(0xffdddde4),
        error = Color(0xffb51d2d),
    )
    MaterialTheme(colorScheme = colors, content = content)
}

@Composable
internal fun Group(
    title: String? = null,
    footer: String? = null,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(5.dp)) {
        if (title != null) Text(
            title, Modifier.padding(start = 14.dp, end = 14.dp),
            style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Column(
            Modifier.fillMaxWidth().clip(GroupShape).background(MaterialTheme.colorScheme.surface),
            content = content,
        )
        if (footer != null) Text(
            footer, Modifier.padding(start = 14.dp, end = 14.dp, top = 2.dp),
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
internal fun GroupDivider(start: Int = 14) {
    HorizontalDivider(Modifier.padding(start = start.dp), thickness = 0.5.dp)
}

@Composable
internal fun GroupRow(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    icon: ImageVector? = null,
    arrow: Boolean = false,
    onClick: (() -> Unit)? = null,
    trailing: @Composable RowScope.() -> Unit = {},
) {
    Row(
        modifier.fillMaxWidth()
            .then(if (onClick == null) Modifier else Modifier.clickable(role = Role.Button, onClick = onClick))
            .heightIn(min = 48.dp).padding(horizontal = 14.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) Icon(icon, null, Modifier.size(21.dp), tint = MaterialTheme.colorScheme.primary)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            if (subtitle != null) Text(
                subtitle, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        trailing()
        if (arrow) Icon(Icons.Default.ChevronRight, null, Modifier.size(18.dp),
            tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
internal fun PhoneBar(
    title: String,
    back: (() -> Unit)? = null,
    toolbarWidth: Int = 52,
    leading: @Composable RowScope.() -> Unit = {},
    trailing: @Composable RowScope.() -> Unit = {},
) {
    Box(
        Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.background)
            .heightIn(min = 52.dp).padding(horizontal = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            title, Modifier.fillMaxWidth().padding(horizontal = toolbarWidth.dp, vertical = 8.dp),
            style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold,
            textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis,
        )
        Row(Modifier.align(Alignment.CenterStart), verticalAlignment = Alignment.CenterVertically) {
            if (back != null) BarButton(Icons.AutoMirrored.Filled.ArrowBack, "Back", action = back)
            leading()
        }
        Row(Modifier.align(Alignment.CenterEnd), verticalAlignment = Alignment.CenterVertically, content = trailing)
    }
}

@Composable
internal fun BarButton(icon: ImageVector, label: String, tag: String = "", action: () -> Unit) {
    IconButton(action, Modifier.then(if (tag.isEmpty()) Modifier else Modifier.testTag(tag))) {
        Icon(icon, label, tint = MaterialTheme.colorScheme.primary)
    }
}

@Composable
internal fun Badge(count: Int, mentioned: Boolean = false) {
    val label = badgeText(count) ?: return
    Text(
        label,
        Modifier.clip(CircleShape).background(if (mentioned) Danger else Accent)
            .widthIn(min = 19.dp).padding(horizontal = 4.dp, vertical = 1.dp),
        color = Color.White, textAlign = TextAlign.Center, fontSize = 11.sp,
        lineHeight = 15.sp, fontWeight = FontWeight.Bold,
    )
}

internal fun badgeText(count: Int): String? = when {
    count <= 0 -> null
    count > 99 -> "99+"
    else -> count.toString()
}

@Composable
internal fun EmptyState(
    icon: ImageVector,
    title: String,
    description: String,
    modifier: Modifier = Modifier,
    action: @Composable () -> Unit = {},
) {
    Box(modifier, contentAlignment = Alignment.Center) {
        Column(
            Modifier.padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(9.dp),
        ) {
            Icon(icon, null, Modifier.size(42.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
            Text(description, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
            Spacer(Modifier.size(1.dp))
            action()
        }
    }
}
