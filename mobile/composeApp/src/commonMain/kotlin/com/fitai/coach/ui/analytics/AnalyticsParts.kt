package com.fitai.coach.ui.analytics

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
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
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.fitai.coach.ui.components.FitaiCard
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing

/** How faint the icon over an empty panel's message is (the web's text-muted-foreground/40). */
private const val FADED = 0.4f

/** How strongly an empty panel is filled (the web's bg-muted/20). */
private const val PANEL_FILL = 0.2f

/** A dashed 1 dp outline with the card's corners (the web's `border border-dashed rounded-lg`). */
fun Modifier.dashedBorder(color: Color, radius: Dp = PANEL_RADIUS): Modifier = drawBehind {
    val stroke = 1.dp.toPx()
    drawRoundRect(
        color = color,
        cornerRadius = CornerRadius(radius.toPx()),
        style = Stroke(stroke, pathEffect = PathEffect.dashPathEffect(floatArrayOf(DASH.toPx(), DASH.toPx()))),
    )
}

/**
 * The head of a page's main card (CardHeader): an icon and the card's title,
 * with a line under them saying what the card holds.
 */
@Composable
fun SectionHeader(title: String, icon: ImageVector, iconTint: Color, description: String?) {
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            Icon(icon, contentDescription = null, tint = iconTint, modifier = Modifier.size(SECTION_ICON))
            Text(
                title,
                style = FitaiTheme.typography.sectionTitle,
                color = FitaiTheme.colors.text,
                modifier = Modifier.semantics {
                    heading()
                },
            )
        }
        description?.let { Text(it, style = FitaiTheme.typography.bodySm, color = FitaiTheme.colors.textMuted) }
    }
}

/** The title of a card among several on a tab (the web's `text-base` CardTitle), behind its [icon] when it has one. */
@Composable
fun CardTitle(text: String, icon: ImageVector? = null) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        icon?.let { Icon(it, contentDescription = null, tint = FitaiTheme.colors.accentText, modifier = Modifier.size(SECTION_ICON)) }
        Text(text, style = FitaiTheme.typography.cardTitle, color = FitaiTheme.colors.text, modifier = Modifier.semantics { heading() })
    }
}

/** A line in a bordered box where a tab's content would be (SessionGradesTab's EmptyState): why there is nothing yet. */
@Composable
fun BoxedNote(text: String) {
    val colors = FitaiTheme.colors
    Text(
        text,
        style = FitaiTheme.typography.bodySm,
        color = colors.textMuted,
        textAlign = TextAlign.Center,
        modifier = Modifier
            .fillMaxWidth()
            .clip(Radius.Lg)
            .background(colors.card)
            .border(1.dp, colors.border, Radius.Lg)
            .padding(horizontal = Spacing.Lg, vertical = Spacing.Xxxl),
    )
}

/** A tab with nothing to show yet (AnalyticsEmptyCard): a card with an icon, a title and a line on how to fill it. */
@Composable
fun AnalyticsEmptyCard(icon: ImageVector, title: String, message: String) {
    val colors = FitaiTheme.colors
    FitaiCard(Modifier.fillMaxWidth()) {
        Column(
            Modifier.fillMaxWidth().padding(vertical = Spacing.Xxl),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(Spacing.Md),
        ) {
            Icon(icon, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(EMPTY_ICON))
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
                Text(
                    title,
                    style = FitaiTheme.typography.body.copy(fontWeight = FontWeight.Medium),
                    color = colors.text,
                    textAlign = TextAlign.Center,
                )
                Text(message, style = FitaiTheme.typography.bodySm, color = colors.textMuted, textAlign = TextAlign.Center)
            }
        }
    }
}

/** A dashed panel with a faded icon over its message (AnalyticsEmptyPanel), in place of a tab's or chart's content. */
@Composable
fun AnalyticsEmptyPanel(icon: ImageVector, content: @Composable ColumnScope.() -> Unit) {
    val colors = FitaiTheme.colors
    Column(
        Modifier
            .fillMaxWidth()
            .clip(Radius.Lg)
            .background(colors.muted.copy(alpha = PANEL_FILL))
            .dashedBorder(colors.border)
            .padding(horizontal = Spacing.Lg, vertical = Spacing.Huge),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(Spacing.Xs),
    ) {
        Icon(
            icon,
            contentDescription = null,
            tint = colors.textMuted.copy(alpha = FADED),
            modifier = Modifier.padding(bottom = Spacing.Xs).size(EMPTY_ICON),
        )
        content()
    }
}

/** A chart in its own bordered box under its name (CHART_CARD_CLASS), with a line under the name where one helps. */
@Composable
fun ChartBox(title: String, modifier: Modifier = Modifier, subtitle: String? = null, content: @Composable ColumnScope.() -> Unit) {
    val colors = FitaiTheme.colors
    Column(
        modifier.fillMaxWidth().clip(Radius.Lg).background(colors.card).border(1.dp, colors.border, Radius.Lg).padding(Spacing.Lg),
        verticalArrangement = Arrangement.spacedBy(Spacing.Md),
    ) {
        Column {
            Text(title, style = FitaiTheme.typography.bodySm.copy(fontWeight = FontWeight.SemiBold), color = colors.text)
            subtitle?.let { Text(it, style = FitaiTheme.typography.caption, color = colors.textMuted) }
        }
        content()
    }
}

/** A chart with too little data (ChartEmptyNote): a small dashed note where the chart would be. */
@Composable
fun ChartEmptyNote(text: String) {
    val colors = FitaiTheme.colors
    Text(
        text,
        style = FitaiTheme.typography.bodySm,
        color = colors.textMuted,
        textAlign = TextAlign.Center,
        modifier = Modifier.fillMaxWidth().dashedBorder(
            colors.border,
            NOTE_RADIUS,
        ).padding(horizontal = Spacing.Md, vertical = Spacing.Xxl),
    )
}

private val PANEL_RADIUS = 12.dp
private val NOTE_RADIUS = 8.dp
private val DASH = 4.dp
private val SECTION_ICON = 20.dp
private val EMPTY_ICON = 40.dp
