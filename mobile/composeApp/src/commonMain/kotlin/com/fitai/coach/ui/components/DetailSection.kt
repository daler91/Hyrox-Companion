package com.fitai.coach.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing

/*
 * The web's DetailSection family (workout-detail/shared/DetailSection.tsx):
 * every workout surface is one column of titled cards, and what only supports
 * the session shares a single card as rows under hairlines.
 */

/** An icon and a title, as every section and row of a workout surface is headed. */
@Composable
fun DetailTitle(title: String, icon: ImageVector, modifier: Modifier = Modifier) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        Icon(icon, contentDescription = null, tint = FitaiTheme.colors.textMuted, modifier = Modifier.size(DETAIL_ICON))
        Text(
            title,
            style = FitaiTheme.typography.bodySm.copy(fontWeight = FontWeight.SemiBold),
            color = FitaiTheme.colors.text,
            modifier = Modifier.semantics { heading() },
        )
    }
}

/** The muted one-line status at the far end of a header: "Not linked", "from Strava" (DetailSummary). */
@Composable
fun DetailSummary(text: String, modifier: Modifier = Modifier) {
    Text(
        text,
        style = FitaiTheme.typography.caption,
        color = FitaiTheme.colors.textMuted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier,
    )
}

/** A titled card: its header (with an optional [action] at the far end), then its body. */
@Composable
fun DetailSection(
    title: String,
    icon: ImageVector,
    modifier: Modifier = Modifier,
    action: (@Composable () -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = FitaiTheme.colors
    Column(
        modifier.fillMaxWidth().background(colors.card, Radius.Lg).border(1.dp, colors.border, Radius.Lg).padding(Spacing.Lg),
        verticalArrangement = Arrangement.spacedBy(Spacing.Md),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            DetailTitle(title, icon, Modifier.weight(1f))
            action?.invoke()
        }
        content()
    }
}

/**
 * One card of several rows under hairlines (DetailGroup): a sheet's
 * supporting context, a glance away without each piece costing a card.
 */
@Composable
fun DetailGroup(rows: List<@Composable () -> Unit>, modifier: Modifier = Modifier) {
    if (rows.isEmpty()) return
    val colors = FitaiTheme.colors
    Column(modifier.fillMaxWidth().clip(Radius.Lg).background(colors.card).border(1.dp, colors.border, Radius.Lg)) {
        rows.forEachIndexed { index, row ->
            if (index > 0) HorizontalDivider(color = colors.border)
            row()
        }
    }
}

/**
 * A row of a [DetailGroup] that opens: its header says what it is and, at
 * the far end, where it stands ([summary]); its body shows under it.
 */
@Composable
fun CollapsibleDetailRow(title: String, icon: ImageVector, summary: String?, content: @Composable ColumnScope.() -> Unit) {
    var open by rememberSaveable(title) { mutableStateOf(false) }
    Column {
        Row(
            Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button, onClickLabel = if (open) "close" else "open") { open = !open }
                .semantics { stateDescription = if (open) "expanded" else "collapsed" }
                .padding(horizontal = Spacing.Lg, vertical = Spacing.Lg),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
        ) {
            DetailTitle(title, icon, Modifier.weight(1f))
            summary?.let { DetailSummary(it) }
            Icon(
                LucideIcons.ChevronDown,
                contentDescription = null,
                tint = FitaiTheme.colors.textMuted,
                modifier = Modifier.size(DETAIL_ICON).rotate(if (open) HALF_TURN else 0f),
            )
        }
        if (open) {
            Column(
                Modifier.padding(start = Spacing.Lg, end = Spacing.Lg, bottom = Spacing.Lg),
                verticalArrangement = Arrangement.spacedBy(Spacing.Md),
                content = content,
            )
        }
    }
}

/**
 * A row of a [DetailGroup] that sets one thing: its name over a line of
 * what it does, and the [control] at the far end (the review sheet's setting rows).
 */
@Composable
fun SettingDetailRow(title: String, icon: ImageVector, hint: String?, control: @Composable () -> Unit) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = Spacing.Lg, vertical = Spacing.Md),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Spacing.Lg),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
            DetailTitle(title, icon)
            hint?.let { Text(it, style = FitaiTheme.typography.caption, color = FitaiTheme.colors.textMuted) }
        }
        control()
    }
}

private val DETAIL_ICON = 16.dp
private const val HALF_TURN = 180f
