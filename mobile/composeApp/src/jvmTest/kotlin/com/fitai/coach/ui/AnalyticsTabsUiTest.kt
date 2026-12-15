package com.fitai.coach.ui

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ComposeUiTest
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.lifecycle.viewModelScope
import com.fitai.coach.core.auth.AuthState
import com.fitai.coach.core.data.ExportFormat
import com.fitai.coach.ui.analytics.ALL_RECORDS
import com.fitai.coach.ui.analytics.ANALYTICS_TABS
import com.fitai.coach.ui.analytics.AnalyticsViewModel
import com.fitai.coach.ui.analytics.PROGRESS_VIEWS
import com.fitai.coach.ui.analytics.RANGE_LABEL
import com.fitai.coach.ui.analytics.RECENT_RECORDS
import com.fitai.coach.ui.links.DeepLink
import com.fitai.coach.ui.links.DeepLinks
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

private const val OVERVIEW = "/api/v1/training-overview"
private const val EXPORT = "/api/v1/export"
private const val CSV = "date,title\n2026-12-01,Easy Run"
private const val WAIT_MS = 10_000L

/** How long the server sits on an export the athlete walks away from. */
private const val SLOW_MS = 5_000L

/** Long enough for a message that was sent to arrive. */
private const val QUIET_MS = 500L

/** The export asked for and abandoned: the third one the test makes. */
private const val ABANDONED = 3
private const val SQUAT = "Back Squat"

private fun counts(ungradeable: Int, planned: Int) =
    """{"easy":{"onTarget":0,"creptUp":0,"tooHard":0,"driftedHarder":0,"under":0,"inconclusive":0,"ungradeable":$ungradeable},""" +
        """"threshold":{"onTarget":0,"creptUp":0,"tooHard":0,"driftedHarder":0,"under":0,"inconclusive":0,"ungradeable":0},""" +
        """"graded":0,"onTarget":0,"onTargetRate":null,"driftedHarder":0,"easyTooHard":0,"ungradeable":$ungradeable,"pending":0,""" +
        """"plannedGradeable":$planned}"""

/** A plan in its first block: one easy run logged with nothing to grade it by. */
private val grades =
    """{"plan":{"id":"p1","name":"Hyrox block","totalWeeks":8,"startDate":"2026-11-16","currentWeek":2},"sessions":[{""" +
        """"workoutLogId":"w1","planDayId":"d1","planId":"p1","date":"2026-11-17","weekNumber":1,"title":"Easy Run","intent":"easy",""" +
        """"purpose":"easy","verdict":"ungradeable","headline":"Can't grade yet","evidence":["This session has no heart rate or pace """ +
        """to grade."],"confidence":null,"dataSource":"summary","streamStatus":"not_applicable","ungradeableReason":"no_data",""" +
        """"targets":{"easyCeilingHr":150,"thresholdPace":null},"easy":null,"threshold":null,"countsInRollup":true}],"weeks":[""" +
        """{"weekNumber":1,"weekStart":"2026-11-16","block":1,"phase":"early","deload":false,"counts":${counts(1, 1)}},""" +
        """{"weekNumber":2,"weekStart":"2026-11-23","block":1,"phase":"build","deload":true,"counts":${counts(0, 1)}}],"blocks":[""" +
        """{"block":1,"firstWeek":1,"lastWeek":4,"phases":["early","build"],"includesDeload":true,"counts":${counts(1, 6)}}],""" +
        """"totals":${counts(1, 11)}}"""

/** Analytics beyond the overview: the page's header, "PRs & Trends" with its two views, and Session Quality. */
@OptIn(ExperimentalTestApi::class)
class AnalyticsTabsUiTest {
    private val today = LocalDate.parse(FakeApi.today)
    private val recent = today.minusDays(3)
    private val earlier = today.minusDays(10)

    private fun LocalDate.short() = format(DateTimeFormatter.ofPattern("MMM d", Locale.US))

    private fun record(value: Int, date: LocalDate) = """{"value":$value,"date":"$date","workoutLogId":"w1"}"""

    private fun api() = FakeApi().apply {
        establishedAccount()
        on(
            "GET",
            "/api/v1/preferences",
            """{"userTimezone":"UTC","onboardingCompleted":true,"weightUnit":"kg","distanceUnit":"km","weeklyGoal":5}""",
        )
        // The run first, as the server lists it: the app keeps that order.
        on(
            "GET",
            "/api/v1/personal-records",
            """{"easy_run":{"category":"running","maxDistance":${record(6450, recent)}},"back_squat":{"category":"strength",""" +
                """"maxWeight":${record(215, recent)},"estimated1RM":${record(250, recent)}}}""",
        )
        on(
            "GET",
            "/api/v1/exercise-analytics",
            """{"back_squat":[{"date":"$earlier","totalVolume":3075,"maxWeight":205,"totalSets":3,"totalReps":15,"totalDistance":0},""" +
                """{"date":"$recent","totalVolume":3225,"maxWeight":215,"totalSets":3,"totalReps":15,"totalDistance":0}]}""",
        )
        on("GET", "/api/v1/session-grades", grades)
    }

    private fun ComposeUiTest.openAnalytics(app: AppHarness) {
        awaitNode(screenTitle("Training"))
        app.get<DeepLinks>().open(DeepLink.Analytics)
        awaitNode(screenTitle("Analytics"))
    }

    private fun ComposeUiTest.tab(label: String) {
        val cell = hasText(label) and hasAnyAncestor(hasContentDescription(ANALYTICS_TABS))
        awaitNode(cell)
        onNode(cell and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
    }

    @Test
    fun theHeaderNamesTheGoalAndTheRangePickerRefetches() {
        val api = api()
        appTest(FakeAuth(AuthState.SignedIn("u1")), api) { app ->
            openAnalytics(app)
            awaitNode(hasText("Weekly goal: 5 workouts"))
            onNodeWithText("Weekly review").assertExists()
            // Ninety days to start with, as the web; another range asks for its own window.
            awaitNode(hasContentDescription("$RANGE_LABEL, Last 90 days"))
            choose(RANGE_LABEL, "Last 30 days")
            awaitNode(hasContentDescription("$RANGE_LABEL, Last 30 days"))
            val from = today.minusDays(29)
            waitUntil(timeoutMillis = WAIT_MS) { api.sent("GET", OVERVIEW).any { "from=$from" in it.query && "to=$today" in it.query } }
        }
    }

    @Test
    fun recordsAndAnExercisesProgressionShareOneTab() {
        appTest(FakeAuth(AuthState.SignedIn("u1")), api()) { app ->
            openAnalytics(app)
            tab("PRs & Trends")

            // Records first: each figure reads out what it is, with the day it was set.
            awaitNode(hasText("Personal Records"))
            val squatBest = hasContentDescription("Max weight: 215 kg, ${recent.short()}")
            awaitNode(squatBest and hasAnyAncestor(hasContentDescription(RECENT_RECORDS)))
            awaitNode(squatBest and hasAnyAncestor(hasContentDescription(ALL_RECORDS)))
            awaitNode(hasContentDescription("Estimated one-rep max: 250 kg e1RM, ${recent.short()}"))
            awaitNode(hasContentDescription("Max distance: 6450 m, ${recent.short()}"))

            // One category at a time.
            choose("Personal record category", "Running")
            waitUntil(timeoutMillis = WAIT_MS) { onAllNodesWithText(SQUAT).fetchSemanticsNodes().isEmpty() }
            onAllNodesWithText("Easy Run").onFirst().assertExists()

            // The other view: nothing drawn until an exercise is chosen.
            val progression = hasText("Progression") and hasAnyAncestor(hasContentDescription(PROGRESS_VIEWS))
            onNode(progression and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
            awaitNode(hasText("Exercise Progression"))
            awaitNode(hasText("Select an exercise from the dropdown above to view its progression."))
            choose("Exercise to view progression", SQUAT)

            val page = onAllNodes(hasScrollAction()).onFirst()
            val weights = "${earlier.short()} 205, ${recent.short()} 215"
            page.performScrollToNode(hasContentDescription("Max Weight (kg), bar chart: $weights"))
            // The same sessions as lines.
            page.performScrollToNode(hasContentDescription("Line chart view"))
            onNode(hasContentDescription("Line chart view")).performSemanticsAction(SemanticsActions.OnClick)
            page.performScrollToNode(hasContentDescription("Max Weight (kg), line chart: $weights"))
            // Six sets and thirty reps over the two sessions, fifteen a session.
            page.performScrollToNode(hasText("TOTAL SETS"))
            onNodeWithText("15/session").assertExists()
            onNodeWithText("3,150/session").assertExists()
        }
    }

    @Test
    fun sessionQualityChartsThePlanAndTablesItsBlocks() {
        val api = api()
        appTest(FakeAuth(AuthState.SignedIn("u1")), api) { app ->
            openAnalytics(app)
            tab("Session Quality")
            awaitNode(hasText("Hyrox block, by plan week and training block.", substring = true))
            awaitNode(hasContentDescription("Easy runs stayed easy: —. None graded yet"))

            val page = onAllNodes(hasScrollAction()).onFirst()
            // The chart reads out each week, the deload among them.
            page.performScrollToNode(hasText("Graded runs by plan week"))
            awaitNode(
                hasContentDescription(
                    "Graded runs across 2 plan weeks. Week 1: 1 can't tell; Week 2, deload: no graded runs",
                ),
            )
            onNodeWithText("Shaded weeks are deloads.").assertExists()
            // The blocks as a table, each row read out whole.
            page.performScrollToNode(hasText("By training block"))
            awaitNode(
                hasContentDescription(
                    "Block 1, Weeks 1–4 · deload. Phase: Early, Build, Easy stayed easy: —, Threshold held: —, " +
                        "Drifted harder: 0, Easy too hard: 0",
                ),
            )
            page.performScrollToNode(hasText("Recent graded runs"))
            page.performScrollToNode(hasText("Not graded"))
            onNodeWithText("Easy run").assertExists()
            assertTrue(api.sent("GET", "/api/v1/session-grades").isNotEmpty())
        }
    }

    /** Nothing takes a file on the desktop, so the export is asked for as its menu asks. */
    @Test
    fun anExportIsHandedOverAFailedOneSaysSoAndAnAbandonedOneSaysNothing() {
        val api = api().apply { on("GET", EXPORT, CSV) }
        appTest(FakeAuth(AuthState.SignedIn("u1")), api) { app ->
            awaitNode(screenTitle("Training"))
            val session = checkNotNull(app.sessions.session.value)
            val vm = AnalyticsViewModel(session.analytics, FakeApi.today, session.account::exportData)
            val shared = CopyOnWriteArrayList<List<String>>()
            val told = CopyOnWriteArrayList<String>()
            val listening = CoroutineScope(Dispatchers.Default).launch { vm.messages.collect { told += it } }

            val take: (String, String, String) -> Unit = { name, type, content -> shared += listOf(name, type, content) }
            vm.export(ExportFormat.Csv, take)
            waitUntil(timeoutMillis = WAIT_MS) { shared.isNotEmpty() && !vm.exporting.value }
            assertEquals(listOf("fitai-training-data.csv", "text/csv", CSV), shared.single())
            assertTrue("format=csv" in api.sent("GET", EXPORT).single().query)

            // The server refusing one is said in passing, nothing is handed over, and the next can start.
            api.on("GET", EXPORT, """{"error":"Server error"}""", status = 500)
            vm.export(ExportFormat.Json, take)
            waitUntil(timeoutMillis = WAIT_MS) { told.isNotEmpty() && !vm.exporting.value }
            assertEquals(listOf(AnalyticsViewModel.EXPORT_FAILED), told.toList())
            assertEquals(1, shared.size)
            assertTrue(api.sent("GET", EXPORT).any { "format=json" in it.query })

            // Leaving the page while one is on its way is not a failure: the export ends and nothing is said.
            listening.cancelAndJoin()
            api.slow("GET", EXPORT, SLOW_MS)
            vm.export(ExportFormat.Csv, take)
            waitUntil(timeoutMillis = WAIT_MS) { api.sent("GET", EXPORT).size == ABANDONED }
            vm.viewModelScope.cancel()
            waitUntil(timeoutMillis = WAIT_MS) { !vm.exporting.value }
            assertNull(withContext(Dispatchers.Default) { withTimeoutOrNull(QUIET_MS) { vm.messages.first() } })
            assertEquals(1, shared.size)
        }
    }
}
