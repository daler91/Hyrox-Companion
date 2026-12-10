package com.fitai.coach.ui

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ComposeUiTest
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isSelectable
import androidx.compose.ui.test.isSelected
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import com.fitai.coach.core.auth.AuthState
import com.fitai.coach.ui.timeline.formatDayChip
import java.time.LocalDate
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The timeline's sheets as the web lays them out: a missed session's way
 * back from its card, skipping with a reason or a move instead, the effort
 * grid on today's session, and training annotations.
 */
@OptIn(ExperimentalTestApi::class)
class TimelineSheetsUiTest {
    private val today = LocalDate.parse(FakeApi.today)
    private val yesterday = today.minusDays(1).toString()
    private val tomorrow = today.plusDays(1).toString()
    private val later = today.plusDays(3).toString()

    private val missed = listOf(
        """"id":"plan-d1","date":"$yesterday","type":"planned","status":"missed","planDayId":"d1"""",
        """"focus":"Tempo run","mainWorkout":"5 x 6 min at tempo","priority":"supporting","recoverable":true""",
    ).joinToString(",", "{", "}")

    private fun impact(summary: String, keptFraction: String, keptMinutes: Int) =
        """{"summary":"$summary","keptFraction":$keptFraction,"keptMinutes":$keptMinutes,"weeks":[],"notes":[]}"""

    private fun day(date: String, impact: String) = """{"date":"$date","sessions":[],"impact":$impact}"""

    /** Folding is recommended, for tomorrow; shortening's own best day is three days out. */
    private fun preview(): String {
        val whole = impact("The whole session moves.", "1", 50)
        val part = impact("A shorter session moves.", "0.6", 30)
        return listOf(
            """"planDayId":"d1","missedDate":"$yesterday","focus":"Tempo run","priority":"supporting","today":"$today"""",
            """"session":{"durationMin":50,"estimated":false,"rpe":6,"hard":false}""",
            """"recommendation":{"action":"fold","targetDate":"$tomorrow","reason":"Tomorrow is free, so the whole session fits."}""",
            """"fold":{"available":true,"suggestedDate":"$tomorrow","targets":[${day(tomorrow, whole)},${day(later, whole)}]}""",
            """"shorten":{"available":true,"suggestedDate":"$later","targets":[${day(tomorrow, part)},${day(later, part)}],""" +
                """"durationMin":30,"keptFraction":0.6,"changes":[{"label":"Run","from":"50 min","to":"30 min"}]}""",
            """"letGo":{"impact":${impact("It stays missed, and the plan carries on.", "0", 0)}}""",
        ).joinToString(",", "{", "}")
    }

    @Test
    fun aMissedSessionAsksOnItsCardAndItsSheetOpensOnTheAnswer() {
        val api = FakeApi().apply {
            establishedAccount(missed)
            on("GET", "/api/v1/plans/days/d1/recovery", preview())
            on("POST", "/api/v1/plans/days/d1/recovery", "{}")
        }
        appTest(FakeAuth(AuthState.SignedIn("u1")), api) {
            // Yesterday's row sits above today's, which the timeline opens on.
            awaitNode(hasContentDescription("Log a note for Today"))
            onAllNodes(hasScrollAction()).onFirst().performScrollToNode(hasText("Fit it back in, or let it go?"))
            press("Shorten it")

            awaitNode(hasText("Missed: Tempo run"))
            awaitNode(hasText("Tomorrow is free, so the whole session fits."))
            // The sheet opens on the answer tapped on the card, on that option's own best day.
            waitUntil(timeoutMillis = 10_000) { onAllNodes(hasText("Shorten it") and isSelected()).fetchSemanticsNodes().isNotEmpty() }
            awaitNode(hasText("Run: 50 min → 30 min"))
            awaitNode(hasText("Keeps about 60% (30 min of 50 min)"))
            awaitNode(hasText("Shorten and move to ${formatDayChip(later, today.toString())}"))

            // What the coach recommends is one tap away, and keeps the day it was recommended for.
            onNode(hasText("Fold it into another day") and isSelectable()).performSemanticsAction(SemanticsActions.OnClick)
            awaitNode(hasText("Keeps all of it (50 min)"))
            press("Fold into tomorrow")
            waitUntil(timeoutMillis = 10_000) { api.sent("POST", "/api/v1/plans/days/d1/recovery").isNotEmpty() }
            assertEquals(
                """{"action":"fold","targetDate":"$tomorrow"}""",
                api.sent("POST", "/api/v1/plans/days/d1/recovery").single().body,
            )
            awaitNode(hasText("Session moved"))
        }
    }

    @Test
    fun skippingTakesAReasonAfterOfferingAMoveInstead() {
        val api = FakeApi().apply {
            establishedAccount(FakeApi.plannedToday("Tempo intervals"))
            on("PATCH", "/api/v1/plans/days/d1/status", "{}")
        }
        appTest(FakeAuth(AuthState.SignedIn("u1")), api) {
            awaitNode(hasText("Tempo intervals"))
            onAllNodesWithText("Tempo intervals").onLast().performClick()
            // Today's session asks how hard it was on the grid, with nothing picked yet.
            awaitNode(hasText("HOW HARD?"))
            assertTrue(onAllNodes(hasContentDescription("Clear RPE selection")).fetchSemanticsNodes().isEmpty())
            onNode(hasContentDescription("RPE 7, Hard")).performSemanticsAction(SemanticsActions.OnClick)
            awaitNode(hasContentDescription("Clear RPE selection"))
            press("Skip")

            awaitNode(hasText("Skip this workout?"))
            awaitNode(hasText("This will mark \"Tempo intervals\" as skipped. You can still go back and complete it later if needed."))
            // Moving it is offered before the skip itself.
            awaitNode(hasText("Instead of skipping"))
            awaitNode(hasText("Next week"))
            press("Low energy")
            press("Skip workout")

            waitUntil(timeoutMillis = 10_000) { api.sent("PATCH", "/api/v1/plans/days/d1/status").isNotEmpty() }
            val body = api.sent("PATCH", "/api/v1/plans/days/d1/status").single().body.orEmpty()
            assertTrue(""""status":"skipped"""" in body, body)
            assertTrue(""""skipReason":"low_energy"""" in body, body)
        }
    }

    @Test
    fun trainingAnnotationsAreRemovedAndAddedFromOneSheet() {
        val away = """{"id":"a1","userId":"u1","startDate":"$today","endDate":"$today","type":"travel","note":"Away"}"""
        val api = FakeApi().apply {
            establishedAccount(FakeApi.plannedToday("Tempo intervals"))
            on("GET", "/api/v1/timeline-annotations", "[$away]")
            on("DELETE", "/api/v1/timeline-annotations/a1", """{"success":true}""")
            on(
                "POST",
                "/api/v1/timeline-annotations",
                """{"id":"a2","userId":"u1","startDate":"$today","endDate":"$today","type":"illness","note":"Head cold"}""",
                status = 201,
            )
        }
        appTest(FakeAuth(AuthState.SignedIn("u1")), api) {
            awaitNode(hasText("Away"))
            onNode(hasContentDescription("Log a note for Today")).performSemanticsAction(SemanticsActions.OnClick)
            awaitNode(hasText("Training annotations"))
            awaitNode(hasText("Existing annotations"))

            // The note is on its day's card and in the sheet's list: the sheet's delete is the later of the two.
            onAllNodes(hasContentDescription("Delete Travel annotation") and hasClickAction())
                .onLast()
                .performSemanticsAction(SemanticsActions.OnClick)
            awaitNode(hasText("Delete annotation?"))
            press("Delete")
            waitUntil(timeoutMillis = 10_000) { api.sent("DELETE", "/api/v1/timeline-annotations/a1").isNotEmpty() }

            choose("Type, Injury", "Illness")
            onNode(hasSetTextAction() and hasContentDescription("Note (optional)")).performTextInput("Head cold")
            awaitNode(hasText("9/500"))
            press("Add annotation")
            waitUntil(timeoutMillis = 10_000) { api.sent("POST", "/api/v1/timeline-annotations").isNotEmpty() }
            val body = api.sent("POST", "/api/v1/timeline-annotations").single().body.orEmpty()
            assertTrue(""""type":"illness"""" in body, body)
            assertTrue(""""startDate":"$today"""" in body, body)
            assertTrue(""""note":"Head cold"""" in body, body)
            awaitNode(hasText("Note added"))
        }
    }
}

/** Presses the one button or row with these words. */
@OptIn(ExperimentalTestApi::class)
private fun ComposeUiTest.press(label: String) {
    val node = hasText(label) and hasClickAction()
    waitUntil(timeoutMillis = 10_000) { onAllNodes(node).fetchSemanticsNodes().isNotEmpty() }
    onNode(node).performSemanticsAction(SemanticsActions.OnClick)
}
