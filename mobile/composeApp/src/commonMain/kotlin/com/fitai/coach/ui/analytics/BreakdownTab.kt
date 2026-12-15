package com.fitai.coach.ui.analytics

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import com.fitai.coach.core.api.generated.TrainingOverview
import com.fitai.coach.core.api.generated.TrainingOverview.MuscleGroupCoverageItem.Muscle
import com.fitai.coach.ui.components.ButtonVariant
import com.fitai.coach.ui.components.FitaiButton
import com.fitai.coach.ui.components.FitaiCard
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing

/** The Breakdown tab (CategoryBreakdownTab): training mix, muscle heat map and movement pattern coverage. */
fun LazyListScope.breakdown(overview: TrainingOverview, onLogWorkout: () -> Unit) {
    if (!hasBreakdown(overview)) {
        item {
            AnalyticsEmptyPanel(LucideIcons.PieChart) {
                Text(
                    "Your training mix and coverage insights appear here once you've logged a handful of workouts " +
                        "across different categories.",
                    style = FitaiTheme.typography.bodySm,
                    color = FitaiTheme.colors.textMuted,
                    textAlign = TextAlign.Center,
                )
                FitaiButton(
                    "Log a Workout",
                    onClick = onLogWorkout,
                    modifier = Modifier.padding(top = Spacing.Sm),
                    variant = ButtonVariant.Secondary,
                    leadingIcon = LucideIcons.Dumbbell,
                )
            }
        }
        return
    }
    val slices = categorySlices(overview.categoryTotals)
    if (slices.isNotEmpty()) item(key = "mix") { TrainingMix(slices) }
    if (overview.muscleGroupCoverage.isNotEmpty()) item(key = "muscles") { MuscleHeatMap(overview.muscleGroupCoverage) }
    if (overview.movementPatternCoverage.isNotEmpty()) item(key = "patterns") { MovementPatterns(overview.movementPatternCoverage) }
}

/** The web's category colours (categoryColors.ts). */
@Suppress("MagicNumber") // The palette itself.
private fun categoryColor(category: String): Color = when (category) {
    "functional" -> Color(0xFFF97316)
    "running" -> Color(0xFF3B82F6)
    "strength" -> Color(0xFFA855F7)
    "conditioning" -> Color(0xFFEF4444)
    else -> Color(0xFF64748B)
}

/** The five set-volume fills, light to dark (HEAT_TONES): none, sky, amber, orange, red. */
@Suppress("MagicNumber") // The palette itself.
@Composable
private fun heatColors(): List<Color> {
    val colors = FitaiTheme.colors
    val alpha = if (colors.isDark) DARK_HEAT_ALPHA else 1f
    return listOf(colors.muted, Color(0xFF7DD3FC), Color(0xFFFCD34D), Color(0xFFFB923C), Color(0xFFEF4444)).mapIndexed { i, c ->
        if (i == 0) c else c.copy(alpha = alpha)
    }
}

/** A heat level's hue for its tile and swatch (HEAT_TONES' tileClass and swatchClass); null for no set volume. */
@Suppress("MagicNumber") // The palette itself: sky, amber, orange, red.
private val HEAT_HUES = listOf(null, Color(0xFF38BDF8), Color(0xFFFBBF24), Color(0xFFF97316), Color(0xFFEF4444))

private const val DARK_HEAT_ALPHA = 0.7f
private const val SLICE_GAP_DEGREES = 2f
private const val FULL_TURN = 360f

/**
 * "Training Distribution": the sessions of each category as a ring, drawn as
 * the web's is (anticlockwise from three o'clock, largest first), over a
 * legend that names each slice with its share in the slice's own colour.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TrainingMix(slices: List<CategorySlice>) {
    val colors = FitaiTheme.colors
    val total = slices.sumOf { it.sessions }.toFloat()
    val summary = slices.joinToString(", ") { "${it.label} ${it.sessions}" }
    FitaiCard(Modifier.fillMaxWidth(), contentPadding = Spacing.Xxl) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xl)) {
            CardHeading("Training Distribution", "Workout sessions by exercise category")
            Column(
                Modifier.fillMaxWidth(),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(Spacing.Lg),
            ) {
                Canvas(
                    Modifier.padding(top = Spacing.Lg).size(RING_SIZE).semantics {
                        contentDescription =
                            "Pie chart of training sessions by category: $summary"
                    },
                ) {
                    val ring = size.minDimension * RING_FRACTION
                    val inset = ring / 2
                    var start = 0f
                    slices.forEach { slice ->
                        val sweep = slice.sessions / total * FULL_TURN
                        drawArc(
                            categoryColor(slice.category),
                            startAngle = start,
                            sweepAngle = -(sweep - if (slices.size > 1) SLICE_GAP_DEGREES else 0f).coerceAtLeast(1f),
                            useCenter = false,
                            topLeft = Offset(inset, inset),
                            size = Size(size.width - ring, size.height - ring),
                            style = Stroke(ring),
                        )
                        start -= sweep
                    }
                }
                // Named in order, as the web's legend lists them; the share is in the words, not only the colour.
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(Spacing.Md, Alignment.CenterHorizontally),
                    verticalArrangement = Arrangement.spacedBy(Spacing.Xs),
                ) {
                    slices.sortedBy { it.label }.forEach { slice ->
                        val hue = categoryColor(slice.category)
                        Row(
                            Modifier.clearAndSetSemantics {
                                contentDescription = "${slice.label} ${slice.percent}%, ${countOf(slice.sessions, "session", "sessions")}"
                            },
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(Spacing.Xs),
                        ) {
                            Box(Modifier.size(width = LEGEND_SWATCH_WIDTH, height = LEGEND_SWATCH_HEIGHT).background(hue))
                            Text(
                                "${slice.label} ${slice.percent}%",
                                style = FitaiTheme.typography.body,
                                color = legendText(hue, colors.isDark),
                            )
                        }
                    }
                }
            }
        }
    }
}

/** A legend's words in its slice's colour: as it is on the dark theme, deepened on the light one to stay readable. */
private fun legendText(hue: Color, dark: Boolean): Color =
    if (dark) hue else Color(hue.red * LIGHT_SHADE, hue.green * LIGHT_SHADE, hue.blue * LIGHT_SHADE)

private const val LIGHT_SHADE = 0.62f
private const val RING_FRACTION = 0.2f
private val RING_SIZE = 96.dp
private val LEGEND_SWATCH_WIDTH = 14.dp
private val LEGEND_SWATCH_HEIGHT = 10.dp

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MuscleHeatMap(muscles: List<TrainingOverview.MuscleGroupCoverageItem>) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val heat = heatColors()
    val maxSets = muscles.maxOf { it.totalSets }.coerceAtLeast(1)
    val byMuscle = muscles.associateBy { it.muscle }
    val level = { m: Muscle -> heatLevel(byMuscle[m]?.totalSets ?: 0, maxSets) }
    val spoken = muscles.filter { it.totalSets > 0 }.sortedByDescending { it.totalSets }
        .joinToString(", ") { "${it.label} ${HEAT_LEVEL_LABELS[heatLevel(it.totalSets, maxSets)].lowercase()}" }
        .ifEmpty { "no set volume yet" }
    FitaiCard(Modifier.fillMaxWidth(), contentPadding = Spacing.Xxl) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xl)) {
            CardHeading("Muscle Heat Map", "Set-volume coverage by trained muscle group")
            AnalysisPanel(muscleAnalysis(muscles), "muscle assignment", "muscle assignments")
            // Front, then back, each in its own box: side by side they are too small to read on a phone.
            listOf(false to "Front", true to "Back").forEach { (back, title) ->
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(Radius.Md)
                        .background(colors.muted.copy(alpha = FIGURE_FILL))
                        .border(1.dp, colors.border, Radius.Md)
                        .padding(Spacing.Md),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(Spacing.Sm),
                ) {
                    Text(title.uppercase(), style = type.label, color = colors.textMuted)
                    MuscleFigure(
                        back = back,
                        heat = { heat[level(it)] },
                        outline = colors.border,
                        guide = colors.muted.copy(alpha = GUIDE_ALPHA),
                        description = "$title muscle heat map: $spoken",
                        // As tall as the web draws it; the figure keeps its own proportions inside that.
                        modifier = Modifier.height(FIGURE_HEIGHT),
                    )
                }
            }
            BODY_REGIONS.forEach { region ->
                val inRegion = muscles.filter { it.bodyRegion == region }
                if (inRegion.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Md)) {
                        Text(
                            regionLabel(region).uppercase(),
                            style = type.label,
                            color = colors.textMuted,
                            modifier = Modifier.semantics {
                                heading()
                            },
                        )
                        inRegion.forEach { muscle -> MuscleTile(muscle, heatLevel(muscle.totalSets, maxSets)) }
                    }
                }
            }
            HeatLegend()
        }
    }
}

private const val GUIDE_ALPHA = 0.4f
private const val FIGURE_FILL = 0.1f
private val FIGURE_HEIGHT = 330.dp

/** How strongly a heat level tints its tile and draws its border (the web's `/10` and `/40`). */
private const val TILE_TINT = 0.1f
private const val TILE_BORDER = 0.4f
private const val PLAIN_TILE_FILL = 0.2f
private const val PLAIN_SWATCH = 0.6f

/** One muscle (MuscleTile): its name and when it was last trained, then how much, in a tile tinted by its heat level. */
@Composable
private fun MuscleTile(muscle: TrainingOverview.MuscleGroupCoverageItem, level: Int) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val hue = HEAT_HUES[level]
    val sets = "${countOf(muscle.totalSets, "set", "sets")} - ${countOf(muscle.sessionCount, "session", "sessions")}"
    Column(
        Modifier
            .fillMaxWidth()
            .clip(Radius.Md)
            .background(hue?.copy(alpha = TILE_TINT) ?: colors.muted.copy(alpha = PLAIN_TILE_FILL))
            .border(1.dp, hue?.copy(alpha = TILE_BORDER) ?: colors.border, Radius.Md)
            .padding(Spacing.Md)
            .clearAndSetSemantics {
                contentDescription = "${muscle.label}: ${HEAT_LEVEL_LABELS[level]}, $sets, ${freshnessLabel(muscle.daysSince)}"
            },
        verticalArrangement = Arrangement.spacedBy(Spacing.Sm),
    ) {
        Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            Text(
                muscle.label,
                style = type.bodySm.copy(fontWeight = FontWeight.SemiBold),
                color = colors.text,
                modifier = Modifier.weight(1f),
            )
            Pill(freshnessLabel(muscle.daysSince), colors.textMuted, Color.Transparent, colors.border)
        }
        Row(
            Modifier.padding(top = Spacing.Xs),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
        ) {
            Box(Modifier.size(SWATCH).background(hue ?: colors.muted.copy(alpha = PLAIN_SWATCH), Radius.Sm))
            Text(HEAT_LEVEL_LABELS[level], style = type.caption, color = colors.textMuted)
        }
        Text(sets, style = type.caption, color = colors.textMuted)
    }
}

/** A small rounded label at the end of a tile's first line (the web's `rounded-full border` span). */
@Composable
private fun Pill(text: String, content: Color, fill: Color, border: Color?) {
    Surface(shape = CircleShape, color = fill, contentColor = content, border = border?.let { BorderStroke(1.dp, it) }) {
        Text(text, style = FitaiTheme.typography.caption, modifier = Modifier.padding(horizontal = Spacing.Sm, vertical = Spacing.Xxs))
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HeatLegend() {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(Spacing.Md),
        verticalArrangement = Arrangement.spacedBy(Spacing.Sm),
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        Text("Less", style = type.caption, color = colors.textMuted)
        HEAT_LEVEL_LABELS.forEachIndexed { i, label ->
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
                Box(Modifier.size(LEGEND_SWATCH).background(HEAT_HUES[i] ?: colors.muted.copy(alpha = PLAIN_SWATCH), Radius.Sm))
                Text(label, style = type.caption, color = colors.textMuted)
            }
        }
        Text("More", style = type.caption, color = colors.textMuted)
    }
}

private val SWATCH = 10.dp
private val LEGEND_SWATCH = 12.dp

@Composable
private fun MovementPatterns(patterns: List<TrainingOverview.MovementPatternCoverageItem>) {
    val maxSessions = patterns.maxOf { it.sessionCount }.coerceAtLeast(1)
    FitaiCard(Modifier.fillMaxWidth(), contentPadding = Spacing.Xxl) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xl)) {
            CardHeading("Movement Pattern Coverage", "Session coverage, set volume, and recency by strength movement pattern")
            AnalysisPanel(movementPatternAnalysis(patterns), "pattern assignment", "pattern assignments")
            Column(verticalArrangement = Arrangement.spacedBy(Spacing.Md)) {
                patterns.forEach { pattern -> PatternTile(pattern, maxSessions) }
            }
        }
    }
}

/** One movement pattern: its name and how fresh it is, its sessions and sets, and a bar of its share of the busiest pattern. */
@Composable
private fun PatternTile(pattern: TrainingOverview.MovementPatternCoverageItem, maxSessions: Long) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val counts = "${countOf(pattern.sessionCount, "session", "sessions")} - ${countOf(pattern.totalSets, "set", "sets")}"
    Column(
        Modifier
            .fillMaxWidth()
            .clip(Radius.Lg)
            .background(colors.card)
            .border(1.dp, colors.border, Radius.Lg)
            .padding(Spacing.Md)
            .clearAndSetSemantics { contentDescription = "${pattern.label}: $counts, ${freshnessLabel(pattern.daysSince)}" },
        verticalArrangement = Arrangement.spacedBy(Spacing.Md),
    ) {
        Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            Text(
                pattern.label,
                style = type.bodySm.copy(fontWeight = FontWeight.SemiBold),
                color = colors.text,
                modifier = Modifier.weight(1f),
            )
            FreshnessPill(pattern.daysSince)
        }
        Text(counts, style = type.caption, color = colors.textMuted)
        // A trained pattern's bar never shrinks below 8%, so it stays visible beside a heavy one.
        val share = if (pattern.sessionCount > 0) (pattern.sessionCount.toFloat() / maxSessions).coerceAtLeast(MIN_BAR) else 0f
        Box(Modifier.fillMaxWidth().height(PATTERN_BAR).background(colors.muted, CircleShape)) {
            if (share > 0) Box(Modifier.fillMaxWidth(share).height(PATTERN_BAR).background(colors.primary, CircleShape))
        }
    }
}

/** How long since a pattern was trained, tinted by how stale that is (getFreshnessColor); plain when it never was. */
@Composable
private fun FreshnessPill(daysSince: Long?) {
    val colors = FitaiTheme.colors
    if (daysSince == null) {
        Pill(freshnessLabel(daysSince), colors.textMuted, colors.muted.copy(alpha = GUIDE_ALPHA), colors.border)
        return
    }
    val hue = freshnessTone(daysSince).hue()
    Pill(freshnessLabel(daysSince), hue, hue.copy(alpha = PILL_TINT), hue.copy(alpha = PILL_BORDER))
}

private const val MIN_BAR = 0.08f
private const val PILL_TINT = 0.15f
private const val PILL_BORDER = 0.3f
private val PATTERN_BAR = 8.dp

/** The readings, balances and next focus above a coverage card (CoverageAnalysisPanel), one under another at phone width. */
@Composable
private fun AnalysisPanel(analysis: CoverageAnalysis, unit: String, units: String) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Md)) {
        analysis.metrics.forEach { metric -> Reading(metric.label, metric.value, metric.detail, metric.tone, balance = false) }
        analysis.balances.forEach { balance -> Reading(balance.label, balance.value, balance.detail, balance.tone, balance = true) }
        Text(
            buildAnnotatedString {
                withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = colors.text)) {
                    append("${countOf(analysis.totalSets, unit, units)} analyzed. ")
                }
                append(analysis.nextFocus)
            },
            style = type.bodySm,
            color = colors.textMuted,
            modifier = Modifier
                .fillMaxWidth()
                .clip(Radius.Md)
                .background(colors.muted.copy(alpha = FOCUS_FILL))
                .border(1.dp, colors.border, Radius.Md)
                .padding(horizontal = Spacing.Md, vertical = Spacing.Sm),
        )
    }
}

private const val FOCUS_FILL = 0.3f

/**
 * One reading of a coverage analysis, in a tile tinted by how it stands
 * (AnalysisMetricTile and BalanceTile): its name, the figure, and a line of
 * detail. A [balance] carries its figure at the end of the first line.
 */
@Composable
private fun Reading(label: String, value: String, detail: String, tone: CoverageTone, balance: Boolean) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val hue = tone.hue()
    Column(
        Modifier
            .fillMaxWidth()
            .clip(Radius.Md)
            .background(hue.copy(alpha = TILE_TINT))
            .border(1.dp, hue.copy(alpha = PILL_BORDER), Radius.Md)
            .padding(Spacing.Md),
        verticalArrangement = Arrangement.spacedBy(Spacing.Xs),
    ) {
        if (balance) {
            Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(Spacing.Md)) {
                Text(label.uppercase(), style = type.label, color = hue, modifier = Modifier.weight(1f))
                Text(value, style = type.caption.copy(fontWeight = FontWeight.SemiBold), color = colors.text)
            }
        } else {
            Text(label.uppercase(), style = type.label, color = hue)
            Text(value, style = type.bodySm.copy(fontWeight = FontWeight.SemiBold), color = colors.text)
        }
        Text(detail, style = type.caption, color = hue)
    }
}

@Composable
private fun CardHeading(title: String, subtitle: String) {
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
        CardTitle(title)
        Text(subtitle, style = FitaiTheme.typography.bodySm, color = FitaiTheme.colors.textMuted)
    }
}

/** A coverage tone's colour on this theme: green for good, amber to watch, red for a gap. */
@Composable
private fun CoverageTone.hue(): Color = when (this) {
    CoverageTone.Good -> FitaiTheme.colors.success
    CoverageTone.Watch -> FitaiTheme.colors.warning
    CoverageTone.Gap -> FitaiTheme.colors.danger
}
