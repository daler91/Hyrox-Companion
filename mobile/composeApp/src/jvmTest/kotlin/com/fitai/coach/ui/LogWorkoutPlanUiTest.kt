package com.fitai.coach.ui

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ComposeUiTest
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import com.fitai.coach.core.auth.AuthState
import kotlin.test.Test
import kotlin.test.assertTrue

private const val WORKOUTS = "/api/v1/workouts"
private const val AUTOMATIC = "Match automatically"
private const val CHOOSE_DAY = "Choose a plan day"
private const val OFF_PLAN = "Not part of the plan"

/** Logging a workout nobody planned: whether it counts towards the plan is the server's to work out, or the athlete's to say. */
@OptIn(ExperimentalTestApi::class)
class LogWorkoutPlanUiTest {
    private fun api() = FakeApi().apply {
        establishedAccount(FakeApi.plannedToday("Tempo intervals"))
        on("POST", "/api/v1/parse-workout-structure", """{"exercises":[],"structureBlocks":[],"warnings":[]}""")
        on("POST", WORKOUTS, """{"id":"w1"}""", status = 201)
    }

    private fun ComposeUiTest.press(label: String) {
        val button = hasText(label) and hasClickAction()
        waitUntil(timeoutMillis = 10_000) { onAllNodes(button).fetchSemanticsNodes().isNotEmpty() }
        onNode(button).performSemanticsAction(SemanticsActions.OnClick)
    }

    /** Types a workout in and goes on to the step that asks about the plan. */
    private fun ComposeUiTest.describeWorkout() {
        awaitNode(hasContentDescription("Log Workout"))
        onNode(hasContentDescription("Log Workout")).performSemanticsAction(SemanticsActions.OnClick)
        awaitNode(hasText("Continue to exercises"))
        onNode(hasSetTextAction() and hasContentDescription("Description")).performTextInput("45 min bench and rows")
        press("Continue to exercises")
        press("Continue to RPE & notes")
        press("Skip RPE for this workout")
    }

    private fun ComposeUiTest.savedWorkout(api: FakeApi): String {
        press("Save workout")
        waitUntil(timeoutMillis = 10_000) { api.sent("POST", WORKOUTS).isNotEmpty() }
        return api.sent("POST", WORKOUTS).single().body.orEmpty()
    }

    @Test
    fun aWorkoutTheAthleteKeepsOutOfThePlanSaysSo() {
        val api = api()
        appTest(FakeAuth(AuthState.SignedIn("u1")), api) {
            describeWorkout()
            press(CHOOSE_DAY)
            // Until they choose, the server matches it.
            awaitNode(hasText("✓ $AUTOMATIC"))
            press(OFF_PLAN)
            awaitNode(hasText("Kept out of your plan."))

            val sent = savedWorkout(api)
            assertTrue(""""planDayId":null""" in sent, sent)
        }
    }

    @Test
    fun aWorkoutLeftToMatchNamesNoPlanDay() {
        val api = api()
        appTest(FakeAuth(AuthState.SignedIn("u1")), api) {
            describeWorkout()
            press(CHOOSE_DAY)
            press(OFF_PLAN)
            press("Change")
            press(AUTOMATIC)
            awaitNode(hasText(CHOOSE_DAY))

            val sent = savedWorkout(api)
            assertTrue("planDayId" !in sent, sent)
        }
    }
}
