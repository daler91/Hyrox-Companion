package com.fitai.coach.ui.analytics

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.fitai.coach.core.api.generated.SessionGrade
import com.fitai.coach.core.api.generated.SessionGradeRollupCounts
import com.fitai.coach.core.api.generated.SessionGradeVerdict
import com.fitai.coach.core.api.generated.SessionGradesResponse
import com.fitai.coach.ui.components.BadgeTone
import com.fitai.coach.ui.components.ErrorState
import com.fitai.coach.ui.components.FitaiBadge
import com.fitai.coach.ui.components.FitaiSelect
import com.fitai.coach.ui.components.LoadingState
import com.fitai.coach.ui.format.shortDate
import com.fitai.coach.ui.format.shortWeekday
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.session.LocalUserSession
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing
import com.fitai.coach.ui.workout.gradeLabel
import com.fitai.coach.ui.workout.gradeTone

/** Whether each easy run stayed easy and each threshold run held, across a plan (SessionGradesTab.tsx). */
@Composable
fun SessionGradesPanel(openWorkout: (String) -> Unit) {
    val session = LocalUserSession.current
    val vm = viewModel(key = "session-grades-${session.userId}") { SessionGradesViewModel(session.analytics, session.timeline.plans) }
    val state by vm.state.collectAsStateWithLifecycle()
    val grades = state.grades
    val plan = grades?.plan
    val colors = FitaiTheme.colors
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xl)) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Md)) {
            val scope = plan?.name?.let { " $it, by plan week and training block." }.orEmpty()
            Text(
                "Did each easy run stay easy, and each threshold run stay at threshold?$scope",
                style = FitaiTheme.typography.bodySm,
                color = colors.textMuted,
            )
            if (state.plans.size >= 2) {
                FitaiSelect(
                    value = state.planId,
                    options = listOf<Pair<String?, String>>(null to "Current plan") + state.plans.map { it.id to it.name },
                    onChange = vm::selectPlan,
                    label = "Plan to grade",
                    showLabel = false,
                )
            }
        }
        when {
            state.loading -> LoadingState(Modifier.fillMaxWidth().padding(vertical = Spacing.Xl))
            state.failed || grades == null -> ErrorState("Couldn't load session grades", onRetry = vm::retry)
            plan == null -> BoxedNote(
                "Start a training plan and each easy and threshold run will be graded against what it was for.",
            )
            grades.sessions.isEmpty() -> BoxedNote(
                "No graded runs in ${plan.name} yet. Easy, recovery, long and threshold runs are graded once they're logged — " +
                    "connect Strava for heart-rate and pace detail.",
            )
            else -> Grades(grades, openWorkout)
        }
    }
}

@Composable
private fun Grades(grades: SessionGradesResponse, openWorkout: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xl)) {
        grades.totals?.let { HeadlineTiles(it) }
        if (grades.weeks.isNotEmpty()) WeeklyGrades(grades.weeks)
        if (grades.blocks.isNotEmpty()) BlockTable(grades.blocks)
        ChartBox("Recent graded runs") {
            Column {
                grades.sessions.take(RECENT_GRADED_RUNS).forEachIndexed { index, grade ->
                    if (index > 0) HorizontalDivider(color = FitaiTheme.colors.border)
                    GradedRun(grade, onOpen = { openWorkout(grade.workoutLogId) })
                }
            }
        }
    }
}

@Composable
private fun HeadlineTiles(totals: SessionGradeRollupCounts) {
    val easy = easyShare(totals)
    val threshold = thresholdShare(totals)
    fun detail(share: Share) = if (share.graded > 0) "${share.onTarget} of ${share.graded}" else "None graded yet"
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Lg)) {
        Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Lg)) {
            StatTile(LucideIcons.CircleCheck, formatShare(easy), "Easy runs stayed easy", detail(easy))
            StatTile(LucideIcons.Target, formatShare(threshold), "Threshold runs held", detail(threshold))
        }
        Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Lg)) {
            StatTile(LucideIcons.TrendingUp, totals.driftedHarder.toString(), "Drifted harder", "Threshold runs run above threshold")
            StatTile(LucideIcons.TriangleAlert, totals.easyTooHard.toString(), "Easy runs not easy", "Crept up or too hard")
        }
    }
}

/** One headline figure (StatTile): its icon beside the number, what it counts, and a line of detail. */
@Composable
private fun RowScope.StatTile(icon: ImageVector, value: String, label: String, detail: String) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Row(
        Modifier
            .weight(1f)
            .clip(Radius.Lg)
            .background(colors.muted.copy(alpha = TILE_FILL))
            .padding(Spacing.Lg)
            .clearAndSetSemantics { contentDescription = "$label: $value. $detail" },
        horizontalArrangement = Arrangement.spacedBy(Spacing.Md),
    ) {
        Icon(icon, contentDescription = null, tint = colors.textMuted, modifier = Modifier.padding(top = Spacing.Xs).size(TILE_ICON))
        Column {
            Text(value, style = type.metricSm, color = colors.text)
            Text(label.uppercase(), style = type.label, color = colors.textMuted)
            Text(detail, style = type.caption, color = colors.textMuted)
        }
    }
}

/** The four ways a graded run went, in the web's chart colours (GRADE_SERIES); each is named in the legend too. */
private data class GradeSeries(val label: String, val color: Color, val count: (GradeStack) -> Long)

@Suppress("MagicNumber") // The web's palette for the chart.
private val GRADE_SERIES = listOf(
    GradeSeries("Did its job", Color(0xFF059669)) { it.onTarget },
    GradeSeries("Crept up / under", Color(0xFFD97706)) { it.partial },
    GradeSeries("Too hard / drifted harder", Color(0xFFE11D48)) { it.missed },
    GradeSeries("Can't tell", Color(0xFF64748B)) { it.unclear },
)

/**
 * Graded runs per plan week, stacked by how they went (WeeklyGradesChart).
 * Deload weeks are shaded. The chart reads out each week's counts, and the
 * block table under it carries the same numbers as text.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun WeeklyGrades(weeks: List<SessionGradesResponse.WeeksItem>) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val stacks = weeks.map { gradeStack(it.counts) }
    val spoken = weeks.zip(stacks).joinToString("; ") { (week, stack) ->
        val parts = GRADE_SERIES.map {
            it.count(stack) to it.label.lowercase()
        }.filter { it.first > 0 }.joinToString(", ") { "${it.first} ${it.second}" }
        "Week ${week.weekNumber}${if (week.deload) ", deload" else ""}: ${parts.ifEmpty { "no graded runs" }}"
    }
    ChartBox("Graded runs by plan week") {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(Spacing.Lg), verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
            GRADE_SERIES.forEach { series ->
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
                    Box(Modifier.size(LEGEND_SWATCH).background(series.color, Radius.Sm))
                    Text(series.label, style = type.caption, color = colors.textMuted)
                }
            }
        }
        AxisChart(
            xLabels = weeks.map { "W${it.weekNumber}" },
            series = GRADE_SERIES.map { series -> AxisSeries(series.label, stacks.map { series.count(it).toDouble() }, series.color) },
            description = "Graded runs across ${weeks.size} plan weeks. $spoken",
            options = AxisOptions(
                height = WEEKLY_CHART,
                stacked = true,
                wholeNumbers = true,
                shaded = weeks.indices.filter { weeks[it].deload }.toSet(),
            ),
        )
        Text("Shaded weeks are deloads.", style = type.caption, color = colors.textMuted)
    }
}

/**
 * The plan's training blocks as a table (BlockGradesTable): did easy runs stay
 * easy and threshold runs hold, block by block. Each row is read out whole.
 */
@Composable
private fun BlockTable(blocks: List<SessionGradesResponse.BlocksItem>) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    ChartBox("By training block") {
        Column {
            Row(Modifier.padding(vertical = Spacing.Sm), horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                BLOCK_COLUMNS.forEach { (heading, weight) ->
                    Text(
                        heading,
                        style = type.caption.copy(fontWeight = FontWeight.Medium),
                        color = colors.textMuted,
                        modifier = Modifier.weight(weight),
                    )
                }
            }
            blocks.forEach { block ->
                HorizontalDivider(color = colors.border)
                val phases = block.phases.mapNotNull(::phaseLabel).joinToString(", ").ifEmpty { "—" }
                val cells = listOf(
                    phases,
                    shareCell(easyShare(block.counts)),
                    shareCell(thresholdShare(block.counts)),
                    block.counts.driftedHarder.toString(),
                    block.counts.easyTooHard.toString(),
                )
                val spoken = "Block ${block.block}, ${blockSpan(block)}. " +
                    BLOCK_COLUMNS.drop(1).map { it.first }.zip(cells).joinToString(", ") { (heading, cell) -> "$heading: $cell" }
                Row(
                    Modifier.padding(vertical = Spacing.Sm).clearAndSetSemantics { contentDescription = spoken },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
                ) {
                    Column(Modifier.weight(BLOCK_COLUMNS.first().second)) {
                        Text("Block ${block.block}", style = type.bodySm.copy(fontWeight = FontWeight.Medium), color = colors.text)
                        Text(blockSpan(block), style = type.caption, color = colors.textMuted)
                    }
                    cells.forEachIndexed { index, cell ->
                        Text(
                            cell,
                            style = type.bodySm,
                            color = if (index == 0) colors.textMuted else colors.text,
                            modifier = Modifier.weight(BLOCK_COLUMNS[index + 1].second),
                        )
                    }
                }
            }
        }
    }
}

/** One graded run (SessionRow): when it was, its name (which opens it), what was seen, and the verdict as chips. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun GradedRun(grade: SessionGrade, onOpen: () -> Unit) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Column(
        Modifier.fillMaxWidth().clickable(
            role = Role.Button,
            onClickLabel = "open workout",
            onClick = onOpen,
        ).padding(vertical = Spacing.Md),
        verticalArrangement = Arrangement.spacedBy(Spacing.Xxs),
    ) {
        val week = grade.weekNumber?.let { " · Week $it" }.orEmpty()
        Text("${shortWeekday(grade.date)}, ${shortDate(grade.date)}$week", style = type.caption, color = colors.textMuted)
        Text(grade.title, style = type.body.copy(fontWeight = FontWeight.Medium), color = colors.text)
        Text(grade.evidence.firstOrNull() ?: grade.headline, style = type.bodySm, color = colors.textMuted)
        FlowRow(
            Modifier.padding(top = Spacing.Xs),
            horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
            verticalArrangement = Arrangement.spacedBy(Spacing.Xs),
        ) {
            FitaiBadge(purposeLabel(grade.purpose), tone = BadgeTone.Outline)
            // A chip tinted and ringed in the verdict's colour, with its icon: the colour is never the only signal.
            FitaiBadge(
                gradeLabel(grade.intent, grade.verdict),
                tone = gradeTone(grade.verdict),
                icon = verdictIcon(grade.verdict),
                outlined = true,
            )
        }
    }
}

/** The verdict's icon (GradeVerdictBadge's VerdictIcon). */
private fun verdictIcon(verdict: SessionGradeVerdict): ImageVector = when (verdict) {
    SessionGradeVerdict.OnTarget -> LucideIcons.CircleCheck
    SessionGradeVerdict.CreptUp, SessionGradeVerdict.DriftedHarder -> LucideIcons.TrendingUp
    SessionGradeVerdict.TooHard -> LucideIcons.TriangleAlert
    SessionGradeVerdict.Under -> LucideIcons.TrendingDown
    SessionGradeVerdict.Inconclusive -> LucideIcons.CircleHelp
    SessionGradeVerdict.Ungradeable, SessionGradeVerdict.Unknown -> LucideIcons.CircleMinus
}

/** The block table's columns and how the width is shared between them. */
private val BLOCK_COLUMNS = listOf(
    "Block" to 1.1f,
    "Phase" to 1.1f,
    "Easy stayed easy" to 1.1f,
    "Threshold held" to 1.3f,
    "Drifted harder" to 1f,
    "Easy too hard" to 0.8f,
)

private val TILE_ICON = 20.dp
private val LEGEND_SWATCH = 10.dp
private val WEEKLY_CHART = 180.dp

/** How strongly a stat tile is filled (the web's bg-muted/50). */
private const val TILE_FILL = 0.5f
