package com.fitai.coach.ui.analytics

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.fitai.coach.core.dates.formatInstant
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing

// --- Shared pieces ---

@Composable
internal fun PanelTitle(text: String, icon: ImageVector? = null) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
        icon?.let { Icon(it, contentDescription = null, tint = FitaiTheme.colors.accentText, modifier = Modifier.size(18.dp)) }
        Text(text, style = FitaiTheme.typography.h3, color = FitaiTheme.colors.text, modifier = Modifier.semantics { heading() })
    }
}

@Composable
internal fun LastUpdated(generatedAt: String?, stale: Boolean?, timeZone: String?) {
    lastUpdatedNote(generatedAt?.let { formatInstant(it, timeZone) }, stale)?.let {
        Text(it, style = FitaiTheme.typography.caption, color = FitaiTheme.colors.textMuted, textAlign = TextAlign.End)
    }
}

@Composable
internal fun Notice(text: String, action: @Composable () -> Unit = {}) {
    val colors = FitaiTheme.colors
    Row(
        Modifier
            .fillMaxWidth()
            .clip(Radius.Lg)
            .background(colors.muted.copy(alpha = NOTICE_FILL))
            .border(1.dp, colors.border, Radius.Lg)
            .padding(Spacing.Lg),
        horizontalArrangement = Arrangement.spacedBy(Spacing.Md),
    ) {
        Icon(LucideIcons.Info, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(16.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            Text(text, style = FitaiTheme.typography.bodySm, color = colors.textMuted)
            action()
        }
    }
}

/** How strongly a notice is filled (the web's bg-muted/30). */
private const val NOTICE_FILL = 0.3f
