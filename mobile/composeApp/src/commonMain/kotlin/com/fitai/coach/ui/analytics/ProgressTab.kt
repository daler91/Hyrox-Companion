package com.fitai.coach.ui.analytics

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.fitai.coach.core.api.generated.PersonalRecord
import com.fitai.coach.core.api.generated.PersonalRecordValue
import com.fitai.coach.ui.components.ButtonVariant
import com.fitai.coach.ui.components.FitaiButton
import com.fitai.coach.ui.components.FitaiCard
import com.fitai.coach.ui.components.FitaiSelect
import com.fitai.coach.ui.components.FitaiTabRow
import com.fitai.coach.ui.components.TabItem
import com.fitai.coach.ui.format.formatClock
import com.fitai.coach.ui.format.formatNumber
import com.fitai.coach.ui.format.shortDate
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.DataColors
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing
import com.fitai.coach.ui.theme.categoryChipColors

/** What a screen reader calls the switch between records and progression. */
const val PROGRESS_VIEWS = "Records or progression"

private val VIEW_TABS = listOf(
    TabItem(ProgressView.Records, ProgressView.Records.label, LucideIcons.Trophy),
    TabItem(ProgressView.Progression, ProgressView.Progression.label, LucideIcons.Activity),
)

/**
 * "PRs & Trends" (ProgressTab.tsx): personal records and exercise progression
 * under one tab, behind an inner switch with records first. Both are about one
 * exercise at a time and read the same records.
 */
internal fun LazyListScope.progress(
    state: AnalyticsUiState,
    vm: AnalyticsViewModel,
    units: Units,
    today: String,
    onLogWorkout: () -> Unit,
) {
    item(key = "progress-views") { FitaiTabRow(VIEW_TABS, state.progressView, vm::selectProgressView, description = PROGRESS_VIEWS) }
    when (state.progressView) {
        ProgressView.Records -> item(key = "records") {
            RecordsCard(state.records.orEmpty(), state.category, vm::selectCategory, units, today, onLogWorkout)
        }
        ProgressView.Progression -> item(key = "progression") { ProgressionCard(state, vm::selectExercise, units, onLogWorkout) }
    }
}

/** "Personal Records" (PersonalRecordsTab.tsx): the recent ones set apart, then every record of the chosen category. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RecordsCard(
    records: Map<String, PersonalRecord>,
    category: String,
    onCategory: (String) -> Unit,
    units: Units,
    today: String,
    onLogWorkout: () -> Unit,
) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val rows = recordRows(records, category)
    FitaiCard(Modifier.fillMaxWidth(), contentPadding = Spacing.Xxl) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xl)) {
            Column(verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
                    verticalArrangement = Arrangement.spacedBy(Spacing.Sm),
                    itemVerticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                        Icon(LucideIcons.Trophy, contentDescription = null, tint = colors.warning, modifier = Modifier.size(SECTION_ICON))
                        Text(
                            "Personal Records",
                            style = type.sectionTitle,
                            color = colors.text,
                            modifier = Modifier.semantics {
                                heading()
                            },
                        )
                    }
                    FitaiSelect(
                        value = category,
                        options = RECORD_CATEGORIES.map { it to it },
                        onChange = onCategory,
                        label = "Personal record category",
                        modifier = Modifier.width(CATEGORY_SELECT),
                        showLabel = false,
                    )
                }
                Text(
                    "Your all-time best in each exercise you trained in the chosen dates",
                    style = type.bodySm,
                    color = colors.textMuted,
                )
            }
            if (rows.isEmpty()) {
                TabEmpty(
                    LucideIcons.Dumbbell,
                    "No personal records yet. Log workouts with structured exercise data to see your PRs here.",
                    onLogWorkout,
                )
            } else {
                RecordLists(rows, recentRecords(rows, today), units)
            }
        }
    }
}

@Composable
private fun RecordLists(rows: List<RecordRow>, recent: List<RecordRow>, units: Units) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Lg)) {
        if (recent.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                    Icon(LucideIcons.Sparkles, contentDescription = null, tint = colors.warning, modifier = Modifier.size(SMALL_ICON))
                    Text("Recent PRs (last 30 days)", style = type.bodySm.copy(fontWeight = FontWeight.SemiBold), color = colors.warning)
                }
                RecordList(recent, units, border = colors.warning.copy(alpha = RECENT_BORDER), tag = RECENT_RECORDS)
            }
        }
        RecordList(rows, units, border = colors.border, tag = ALL_RECORDS)
        Text(
            "Estimated 1RM uses the Epley formula and is shown only for sets of 2–10 reps; " +
                "higher rep counts trade strength for endurance and the estimate degrades quickly.",
            style = type.caption,
            color = colors.textMuted,
        )
    }
}

/** Records as rows of one bordered box (the web's `divide-y border rounded-lg`); [tag] names the box for a screen reader. */
@Composable
private fun RecordList(rows: List<RecordRow>, units: Units, border: Color, tag: String) {
    Column(
        Modifier
            .fillMaxWidth()
            .clip(Radius.Lg)
            .border(1.dp, border, Radius.Lg)
            .semantics { contentDescription = tag },
    ) {
        rows.forEachIndexed { index, row ->
            if (index > 0) HorizontalDivider(color = FitaiTheme.colors.border)
            RecordItem(row, units)
        }
    }
}

/** One exercise's bests (PersonalRecordItem.tsx): its name and category over a figure for each record it holds. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RecordItem(row: RecordRow, units: Units) {
    val colors = FitaiTheme.colors
    val record = row.record
    Column(Modifier.fillMaxWidth().padding(Spacing.Lg), verticalArrangement = Arrangement.spacedBy(Spacing.Lg)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            Text(row.label, style = FitaiTheme.typography.cardTitle, color = colors.text)
            CategoryBadge(record.category)
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(Spacing.Xxl), verticalArrangement = Arrangement.spacedBy(Spacing.Md)) {
            record.maxWeight?.let { RecordFigure(RecordKind.Weight, formatNumber(it.value), units.weight, it) }
            record.maxDistance?.let { RecordFigure(RecordKind.Distance, formatNumber(it.value), units.setDistance, it) }
            record.bestTime?.let { RecordFigure(RecordKind.Time, formatClock(it.value), null, it) }
            record.estimated1RM?.let { RecordFigure(RecordKind.OneRepMax, formatNumber(it.value), "${units.weight} e1RM", it) }
        }
    }
}

/** The four records an exercise can hold, each with the icon and hue the web gives it. */
private enum class RecordKind(val spoken: String, val icon: ImageVector) {
    Weight("Max weight", LucideIcons.Weight),
    Distance("Max distance", LucideIcons.Ruler),
    Time("Best time", LucideIcons.Timer),
    OneRepMax("Estimated one-rep max", LucideIcons.TrendingUp),
}

@Suppress("MagicNumber") // Places in the data palette: azure, teal, violet.
@Composable
private fun RecordKind.hue(): Color = when (this) {
    RecordKind.Weight -> FitaiTheme.colors.accentText
    RecordKind.Distance -> DataColors[0]
    RecordKind.Time -> DataColors[1]
    RecordKind.OneRepMax -> DataColors[4]
}

/** A record's figure beside its icon, the day it was set under it; read out as one thing. */
@Composable
private fun RecordFigure(kind: RecordKind, value: String, unit: String?, record: PersonalRecordValue) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val hue = kind.hue()
    val spoken = "${kind.spoken}: $value${unit?.let { " $it" }.orEmpty()}, ${shortDate(record.date)}"
    Row(
        Modifier.clearAndSetSemantics { contentDescription = spoken },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
    ) {
        Box(Modifier.size(FIGURE_DISC).background(hue.copy(alpha = DISC_TINT), CircleShape), contentAlignment = Alignment.Center) {
            Icon(kind.icon, contentDescription = null, tint = hue, modifier = Modifier.size(SMALL_ICON))
        }
        Column {
            Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Xxs)) {
                // The body face in bold, as the web sets a record; tabular, so figures in a column line up.
                Text(
                    value,
                    style = type.bodySm.copy(fontWeight = FontWeight.Bold, fontFeatureSettings = "tnum"),
                    color = colors.text,
                    modifier = Modifier.alignByBaseline(),
                )
                unit?.let { Text(it, style = type.caption, color = colors.textMuted, modifier = Modifier.alignByBaseline()) }
            }
            Text(shortDate(record.date), style = type.caption, color = colors.textMuted)
        }
    }
}

/** An exercise's category in its own colour (the timeline's chip colours). */
@Composable
private fun CategoryBadge(category: String) {
    val chip = categoryChipColors(category, FitaiTheme.colors)
    Surface(shape = BADGE_SHAPE, color = chip.container, contentColor = chip.content) {
        Text(
            category.replaceFirstChar { it.uppercase() },
            style = FitaiTheme.typography.caption.copy(fontWeight = FontWeight.SemiBold),
            modifier = Modifier.padding(horizontal = Spacing.Sm, vertical = Spacing.Xxs),
        )
    }
}

/** What a card says when there is nothing in it yet: a faded icon, the reason, and the way to log a workout. */
@Composable
private fun TabEmpty(icon: ImageVector, message: String, onLogWorkout: () -> Unit) {
    val colors = FitaiTheme.colors
    Column(
        Modifier.fillMaxWidth().padding(vertical = Spacing.Lg),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(Spacing.Md),
    ) {
        Icon(icon, contentDescription = null, tint = colors.textMuted.copy(alpha = FADED), modifier = Modifier.size(EMPTY_ICON))
        Text(message, style = FitaiTheme.typography.bodySm, color = colors.textMuted, textAlign = TextAlign.Center)
        FitaiButton("Log a Workout", onClick = onLogWorkout, variant = ButtonVariant.Secondary, leadingIcon = LucideIcons.Dumbbell)
    }
}

/**
 * "Exercise Progression" (ExerciseProgressionTab.tsx): pick an exercise, then
 * its sessions as a chart for each thing it logs, and the totals under them.
 */
@Composable
private fun ProgressionCard(state: AnalyticsUiState, onExercise: (String) -> Unit, units: Units, onLogWorkout: () -> Unit) {
    val colors = FitaiTheme.colors
    val choices = recordRows(state.records.orEmpty())
    FitaiCard(Modifier.fillMaxWidth(), contentPadding = Spacing.Xxl) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xl)) {
            SectionHeader(
                "Exercise Progression",
                LucideIcons.TrendingUp,
                colors.accentText,
                "Select an exercise to view its detailed history and progression",
            )
            if (choices.isEmpty()) {
                TabEmpty(
                    LucideIcons.Activity,
                    "Your exercise progression lines appear here once you've logged a few structured workouts — " +
                        "weights, reps, and times across sessions.",
                    onLogWorkout,
                )
                return@Column
            }
            FitaiSelect(
                value = state.exercise,
                options = choices.map { it.key to it.label },
                onChange = { it?.let(onExercise) },
                label = "Exercise to view progression",
                showLabel = false,
                placeholder = "Select an exercise...",
            )
            val key = state.exercise
            val days = key?.let { state.exercises?.get(it) }.orEmpty()
            when {
                key == null -> AnalyticsEmptyPanel(LucideIcons.TrendingUp) {
                    EmptyLine("Select an exercise from the dropdown above to view its progression.")
                }
                days.isEmpty() -> AnalyticsEmptyPanel(LucideIcons.BarChart3) {
                    Text("No data yet", style = FitaiTheme.typography.body.copy(fontWeight = FontWeight.Medium), color = colors.text)
                    EmptyLine("Log workouts that include this exercise to track your progression over time.")
                }
                else -> ProgressionCharts(days, units)
            }
        }
    }
}

@Composable
private fun EmptyLine(text: String) {
    Text(text, style = FitaiTheme.typography.bodySm, color = FitaiTheme.colors.textMuted, textAlign = TextAlign.Center)
}

private val BADGE_SHAPE = RoundedCornerShape(6.dp)
private val SECTION_ICON = 20.dp
private val SMALL_ICON = 16.dp
private val EMPTY_ICON = 40.dp
private val FIGURE_DISC = 32.dp
private val CATEGORY_SELECT = 176.dp

/** How strongly a record's hue tints the disc behind its icon (the web's `/10`). */
private const val DISC_TINT = 0.1f

/** How strongly amber draws the border round the recent records (the web's `/30`). */
private const val RECENT_BORDER = 0.3f
private const val FADED = 0.4f

/** What a screen reader calls each list of records. */
const val RECENT_RECORDS = "Recent personal records"
const val ALL_RECORDS = "All personal records"
