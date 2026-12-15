package com.fitai.coach.ui.analytics

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.fitai.coach.core.api.generated.GetExerciseAnalyticsResponseValueItem
import com.fitai.coach.ui.format.formatNumber
import com.fitai.coach.ui.format.shortDate
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.DataColors
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Sizes
import com.fitai.coach.ui.theme.Spacing

private typealias ExerciseDay = GetExerciseAnalyticsResponseValueItem

/** One thing an exercise's sessions are charted by, with the hue the web gives its bars. */
private data class Measure(val title: String, val color: Color, val value: (ExerciseDay) -> Double)

/** The web's orange for a volume chart (COLOR_PRIMARY in chartConstants.ts), which is not the brand's primary. */
private val VolumeOrange = Color(0xFFEA580C)

/**
 * An exercise's sessions (ExerciseProgressionCharts.tsx): a chart for each
 * thing it logs, as bars or as lines, then the totals over the period.
 */
@Suppress("MagicNumber") // Places in the data palette: violet, azure, teal.
@Composable
internal fun ProgressionCharts(days: List<ExerciseDay>, units: Units) {
    var lines by rememberSaveable { mutableStateOf(false) }
    val measures = listOf(
        Measure("Volume (reps x ${units.weight})", VolumeOrange) { it.totalVolume },
        Measure("Max Weight (${units.weight})", DataColors[4]) { it.maxWeight },
        Measure("Total Reps", DataColors[0]) { it.totalReps },
        Measure("Total Distance (${units.setDistance})", DataColors[1]) { it.totalDistance },
    ).filter { measure -> days.any { measure.value(it) > 0 } }
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Lg)) {
        ChartModeSwitch(lines, onChange = { lines = it }, Modifier.align(Alignment.End))
        measures.forEach { measure ->
            ChartBox(measure.title) {
                val values = days.map { measure.value(it) }
                AxisChart(
                    xLabels = days.map { shortDate(it.date) },
                    series = listOf(AxisSeries(measure.title, values, measure.color, bars = !lines)),
                    description = "${measure.title}, ${if (lines) "line" else "bar"} chart: " +
                        days.joinToString { "${shortDate(it.date)} ${formatNumber(measure.value(it))}" },
                )
            }
        }
        ProgressionSummary(days, units)
    }
}

/** Bars or lines (the web's two icon buttons): the chosen one is filled. */
@Composable
private fun ChartModeSwitch(lines: Boolean, onChange: (Boolean) -> Unit, modifier: Modifier) {
    Row(modifier.selectableGroup(), horizontalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
        ModeButton(LucideIcons.BarChart3, "Bar chart view", selected = !lines) { onChange(false) }
        ModeButton(LucideIcons.LineChart, "Line chart view", selected = lines) { onChange(true) }
    }
}

@Composable
private fun ModeButton(icon: ImageVector, description: String, selected: Boolean, onClick: () -> Unit) {
    val colors = FitaiTheme.colors
    Box(
        Modifier
            .size(Sizes.TouchTarget)
            .selectable(selected = selected, role = Role.RadioButton, onClick = onClick)
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) {
        // The 48 dp target is the tap area; the button drawn in it is the web's 36 px.
        Box(
            Modifier.size(MODE_BUTTON).clip(Radius.Md).background(if (selected) colors.primary else Color.Transparent),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                icon,
                contentDescription = null,
                tint = if (selected) colors.onPrimary else colors.text,
                modifier = Modifier.size(MODE_ICON),
            )
        }
    }
}

/** "Summary": sessions, sets, reps and volume over the period, with which way reps and volume are heading. */
@Composable
private fun ProgressionSummary(days: List<ExerciseDay>, units: Units) {
    val colors = FitaiTheme.colors
    val sets = days.sumOf { it.totalSets }
    val reps = days.sumOf { it.totalReps }
    val volume = days.sumOf { it.totalVolume }
    val tiles = buildList {
        add(SummaryTile("Sessions", days.size.toString()))
        add(SummaryTile("Total Sets", formatNumber(sets.toDouble())))
        add(SummaryTile("Total Reps", formatNumber(reps), trend(days.map { it.totalReps }), "${perSession(reps, days.size)}/session"))
        if (volume > 0) {
            add(
                SummaryTile(
                    "Volume (${units.weight})",
                    formatLoad(volume),
                    trend(days.map { it.totalVolume }),
                    "${formatLoad(perSession(volume, days.size).toDouble())}/session",
                ),
            )
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        Text("Summary", style = FitaiTheme.typography.caption.copy(fontWeight = FontWeight.Medium), color = colors.textMuted)
        tiles.chunked(SUMMARY_COLUMNS).forEach { row ->
            Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Lg)) {
                row.forEach { Tile(it, Modifier.weight(1f)) }
                repeat(SUMMARY_COLUMNS - row.size) { Box(Modifier.weight(1f)) }
            }
        }
    }
}

private data class SummaryTile(val label: String, val value: String, val trend: Trend? = null, val perSession: String? = null)

@Composable
private fun Tile(tile: SummaryTile, modifier: Modifier) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Column(
        modifier.clip(Radius.Lg).background(colors.muted.copy(alpha = TILE_FILL)).padding(Spacing.Lg),
        verticalArrangement = Arrangement.spacedBy(Spacing.Xxs),
    ) {
        Text(tile.value, style = type.metricSm, color = colors.text)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
            Text(tile.label.uppercase(), style = type.label, color = colors.textMuted)
            tile.trend?.let { TrendArrow(it) }
        }
        tile.perSession?.let { Text(it, style = type.bodySm, color = colors.textMuted, modifier = Modifier.padding(top = Spacing.Xs)) }
    }
}

/** Which way a figure is heading (TrendArrow): up in green, down in red, a dash for no change. */
@Composable
private fun TrendArrow(trend: Trend) {
    val colors = FitaiTheme.colors
    val (icon, tint, spoken) = when (trend) {
        Trend.Up -> Triple(LucideIcons.TrendingUp, colors.success, "Trending up")
        Trend.Down -> Triple(LucideIcons.TrendingDown, colors.danger, "Trending down")
        Trend.Flat -> Triple(LucideIcons.Minus, colors.textMuted, "No change")
    }
    Icon(icon, contentDescription = spoken, tint = tint, modifier = Modifier.size(MODE_ICON))
}

private val MODE_BUTTON = 36.dp
private val MODE_ICON = 16.dp
private const val SUMMARY_COLUMNS = 2

/** How strongly a summary tile is filled (the web's bg-muted/50). */
private const val TILE_FILL = 0.5f
