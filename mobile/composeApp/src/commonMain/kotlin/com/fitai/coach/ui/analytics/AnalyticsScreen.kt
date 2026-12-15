package com.fitai.coach.ui.analytics

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.fitai.coach.core.api.generated.TrainingOverview
import com.fitai.coach.core.dates.todayIn
import com.fitai.coach.ui.components.BadgeTone
import com.fitai.coach.ui.components.EmptyState
import com.fitai.coach.ui.components.ErrorState
import com.fitai.coach.ui.components.FitaiBadge
import com.fitai.coach.ui.components.FitaiCard
import com.fitai.coach.ui.components.FitaiTabGrid
import com.fitai.coach.ui.components.FitaiToastHost
import com.fitai.coach.ui.components.LoadingState
import com.fitai.coach.ui.components.TabItem
import com.fitai.coach.ui.format.formatNumber
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.platform.rememberFileSharer
import com.fitai.coach.ui.session.LocalUserSession
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Spacing

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AnalyticsScreen(navigation: AnalyticsNavigation) {
    val session = LocalUserSession.current
    val prefs by session.preferences.preferences.collectAsStateWithLifecycle(null)
    val user by session.account.user.collectAsStateWithLifecycle(null)
    val timeZone = prefs?.userTimezone
    val vm = viewModel(key = "analytics-${session.userId}") {
        AnalyticsViewModel(session.analytics, todayIn(timeZone), session.account::exportData)
    }
    val state by vm.state.collectAsStateWithLifecycle()
    val exporting by vm.exporting.collectAsStateWithLifecycle()
    val units = Units(weight = prefs?.weightUnit ?: "kg", distance = prefs?.distanceUnit)
    val today = todayIn(timeZone)
    val analysisVm = viewModel(key = "overview-analysis-${session.userId}") {
        OverviewAnalysisViewModel(session.analytics, session.account.user, session.annotations, state.range)
    }
    val analysis by analysisVm.state.collectAsStateWithLifecycle()
    LaunchedEffect(state.range) { analysisVm.select(state.range) }
    val charts = OverviewContext(
        analysis = analysis,
        onGenerate = analysisVm::generate,
        today = today,
        rangeStart = state.range.bounds(today)?.first,
        timeZone = timeZone,
        openSettings = navigation.openSettings,
    )
    val sharer = rememberFileSharer()
    val toasts = remember { SnackbarHostState() }
    LaunchedEffect(vm) { vm.messages.collect { toasts.showSnackbar(it) } }

    Box(Modifier.fillMaxSize()) {
        PullToRefreshBox(isRefreshing = state.loading, onRefresh = vm::refresh, modifier = Modifier.fillMaxSize()) {
            LazyColumn(
                Modifier.fillMaxSize(),
                contentPadding = PaddingValues(Spacing.Lg),
                verticalArrangement = Arrangement.spacedBy(Spacing.Lg),
            ) {
                item(key = "title") { AnalyticsTitle(prefs?.weeklyGoal) }
                item(key = "actions") {
                    AnalyticsActions(
                        range = state.range,
                        onRange = vm::selectRange,
                        onReview = navigation.openReview,
                        export = sharer?.let { ExportAction(exporting) { format -> vm.export(format, it::share) } },
                    )
                }
                // Every page on screen at once, as the web's grid: a row of chips hid all but the first three.
                item(key = "tabs") {
                    val tabs =
                        remember(user?.trainingStyleId) { analyticsTabs(user?.trainingStyleId).map { TabItem(it, it.label, it.icon) } }
                    FitaiTabGrid(tabs, selected = state.tab, onSelect = vm::selectTab, description = ANALYTICS_TABS, spanLast = true)
                }
                when {
                    state.failed -> item {
                        ErrorState(
                            if (state.tab == AnalyticsTab.Fuelling) "Couldn't load your fuelling data" else "Couldn't load your analytics",
                            onRetry = vm::refresh,
                        )
                    }
                    state.loading -> item { LoadingState() }
                    else -> page(state, vm, units, charts, navigation)
                }
            }
        }
        FitaiToastHost(toasts, Modifier.align(Alignment.BottomCenter))
    }
}

/** The page the athlete picked, once its range has loaded; the last four load themselves. */
private fun LazyListScope.page(
    state: AnalyticsUiState,
    vm: AnalyticsViewModel,
    units: Units,
    charts: OverviewContext,
    navigation: AnalyticsNavigation,
) {
    when (state.tab) {
        AnalyticsTab.Overview -> state.overview?.let { overview(it, units, charts, navigation.logWorkout) }
        AnalyticsTab.Breakdown -> state.overview?.let { breakdown(it, navigation.logWorkout) }
        AnalyticsTab.Progress -> progress(state, vm, units, charts.today, navigation.logWorkout)
        AnalyticsTab.Sessions -> item { SessionGradesPanel(navigation.openWorkout) }
        AnalyticsTab.Insights -> item { CoachInsightsPanel(charts.timeZone, navigation.openSettings) }
        AnalyticsTab.Predictor -> item { RacePredictorPanel(charts.timeZone, navigation.openSettings) }
        AnalyticsTab.Maf -> item { MafTrendPanel(charts.timeZone, units.distance) }
        AnalyticsTab.Fuelling -> state.block?.let { fuelling(it) }
    }
}

/** What the Overview's charts need beyond the overview itself: the AI's reading, the day, the range. */
private data class OverviewContext(
    val analysis: OverviewAnalysisState,
    val onGenerate: () -> Unit,
    val today: String,
    /** The range's first day; null for all time. */
    val rangeStart: String?,
    val timeZone: String?,
    val openSettings: () -> Unit,
)

/** The Overview tab, in the web's order (TrainingOverviewTab), each chart with the AI's reading under it. */
private fun LazyListScope.overview(overview: TrainingOverview, units: Units, charts: OverviewContext, onLogWorkout: () -> Unit) {
    val load = overview.trainingLoad
    if (overview.weeklySummaries.isEmpty() && load.trend.none { it.utss > 0 }) {
        item {
            EmptyState(
                title = "No workout data yet",
                message = "Log some workouts to see your training overview.",
                actionLabel = "Log a workout",
                onAction = onLogWorkout,
            )
        }
        return
    }
    val sections = charts.analysis.sections
    item { OverviewAnalysisHeader(charts.analysis, charts.onGenerate, charts.timeZone, charts.openSettings) }
    item { StatGrid(overview, units) }
    item { GovernorCard(load, sections?.trainingLoad) }
    overview.bodySystemLoad?.takeIf(::hasBodySystemLoad)?.let { item { BodySystemLoadCard(it, sections?.bodySystems) } }
    item { FormMonotonyCard(load.trend, sections?.formMonotony) }
    item { ObjectiveLoadCard(load, sections?.objectiveLoad) }
    item { WeeklyWorkoutsCard(overview, charts.analysis.annotations, sections?.weeklyWorkouts) }
    item { WeeklyTrendsCard(overview.weeklySummaries, units.distance, sections?.rpeDuration) }
    item { ConsistencyCard(overview.workoutDates, charts.today, charts.rangeStart, sections?.consistency) }
}

@Composable
private fun StatGrid(overview: TrainingOverview, units: Units) {
    val stats = remember(overview, units.distance) { overviewStats(overview.currentStats, overview.previousStats, units.distance) }
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        stats.chunked(STAT_COLUMNS).forEach { row ->
            // Each row as tall as its taller tile, so a tile with a badge doesn't leave its neighbour short.
            Row(Modifier.height(IntrinsicSize.Max), horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                row.forEach { Stat(it, Modifier.weight(1f).fillMaxHeight()) }
            }
        }
    }
}

@Composable
private fun Stat(stat: OverviewStat, modifier: Modifier) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    FitaiCard(modifier) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
            Text(stat.label.uppercase(), style = type.label, color = colors.textMuted)
            Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
                Text(stat.value, style = type.metricSm, color = colors.text, modifier = Modifier.alignByBaseline())
                stat.unit?.let { Text(it, style = type.bodySm, color = colors.textMuted, modifier = Modifier.alignByBaseline()) }
            }
            when (val change = stat.change) {
                is Delta.Change -> FitaiBadge(
                    "${if (change.percent > 0) "+" else ""}${formatNumber(change.percent)}%",
                    tone = if (change.better) BadgeTone.Success else BadgeTone.Warning,
                )
                Delta.New -> FitaiBadge("New", tone = BadgeTone.Accent)
                Delta.Same -> FitaiBadge("=")
                null -> Unit
            }
        }
    }
}

/** What a screen reader calls the grid of pages, and what tells its cells from the bottom bar's. */
const val ANALYTICS_TABS = "Analytics sections"

private val AnalyticsTab.icon: ImageVector
    get() = when (this) {
        AnalyticsTab.Overview -> LucideIcons.BarChart3
        AnalyticsTab.Breakdown -> LucideIcons.PieChart
        AnalyticsTab.Progress -> LucideIcons.Trophy
        AnalyticsTab.Sessions -> LucideIcons.Gauge
        AnalyticsTab.Insights -> LucideIcons.Sparkles
        AnalyticsTab.Predictor -> LucideIcons.Timer
        AnalyticsTab.Maf -> LucideIcons.HeartPulse
        AnalyticsTab.Fuelling -> LucideIcons.UtensilsCrossed
    }

private const val STAT_COLUMNS = 2
