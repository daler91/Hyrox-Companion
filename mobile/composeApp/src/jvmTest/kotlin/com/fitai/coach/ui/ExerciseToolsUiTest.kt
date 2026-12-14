package com.fitai.coach.ui

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import com.fitai.coach.core.auth.AuthState
import kotlin.test.Test
import kotlin.test.assertTrue

private const val WORKOUT = "/api/v1/workouts/w1"
private const val SUGGESTED_RPE = "RPE 7, Hard, suggested by your heart rate"
private const val EXPAND_SQUAT = "Expand Back Squat"
private const val USE_LAST = "Use last"
private const val SQUAT_OPTIONS = "options for Back Squat"

private fun squat(id: String, setNumber: Int, reps: Int, planned: Int? = null, exercise: String = "back_squat") =
    """{"id":"$id","workoutLogId":"w1","exerciseName":"$exercise","category":"strength","setNumber":$setNumber,""" +
        """"reps":$reps,"weight":60,"weightUnit":"kg"${planned?.let { ""","plannedReps":$it""" } ?: ""},"version":1}"""

private val workout =
    """{"id":"w1","userId":"u1","date":"${FakeApi.today}","focus":"Leg day","mainWorkout":"Back squat 2x4","countsAsTraining":true,""" +
        """"autoLinkRecordingOnly":false,"deviceActivity":{},"suggestedRpe":7,""" +
        """"exerciseSets":[${squat("s1", 1, 4, planned = 5)},${squat("s2", 2, 4, planned = 5)}],"structureBlocks":[]}"""

private const val LAST_TIME =
    """[{"id":"h1","workoutLogId":"w0","exerciseName":"back_squat","category":"strength","setNumber":1,"reps":8,"weight":70,""" +
        """"weightUnit":"kg","date":"2026-11-01","version":1},""" +
        """{"id":"h2","workoutLogId":"w0","exerciseName":"back_squat","category":"strength","setNumber":2,"reps":8,"weight":70,""" +
        """"weightUnit":"kg","date":"2026-11-01","version":1}]"""

/** An exercise's row on workout detail: its summary, Use last, planned differences, the HR RPE, set notes, change and delete. */
@OptIn(ExperimentalTestApi::class)
class ExerciseToolsUiTest {
    private fun api() = FakeApi().apply {
        establishedAccount(
            """{"id":"log-w1","date":"${FakeApi.today}","type":"logged","status":"completed",""" +
                """"focus":"Leg day","mainWorkout":"","workoutLogId":"w1"}""",
        )
        on(
            "GET",
            "/api/v1/preferences",
            """{"userTimezone":"UTC","onboardingCompleted":true,"weightUnit":"kg","distanceUnit":"km","showAdherenceInsights":true}""",
        )
        on("GET", WORKOUT, workout)
        on("GET", "/api/v1/exercises/back_squat/history", LAST_TIME)
        on("PATCH", WORKOUT, workout)
        on("PATCH", "$WORKOUT/sets/s1", squat("s1", 1, 8))
        on("PATCH", "$WORKOUT/sets/s2", squat("s2", 2, 8))
        on("DELETE", "$WORKOUT/sets/s1", """{"success":true}""")
        on("DELETE", "$WORKOUT/sets/s2", """{"success":true}""")
    }

    @Test
    fun lastTimeFillsTheSetsAndThePlanAndHeartRateShow() {
        val api = api()
        appTest(FakeAuth(AuthState.SignedIn("u1")), api) {
            awaitNode(hasText("Leg day"))
            onAllNodesWithText("Leg day").onLast().performClick()
            awaitNode(hasContentDescription(EXPAND_SQUAT))

            // The effort the heart rate points to is marked on the scale; tapping it saves it.
            onAllNodes(hasScrollAction()).onFirst().performScrollToNode(hasContentDescription(SUGGESTED_RPE))
            onNodeWithText("Your heart rate suggests 7. Tap it to save, or pick your own.").assertExists()
            onNode(hasContentDescription(SUGGESTED_RPE) and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
            waitUntil(timeoutMillis = 10_000) { api.sent("PATCH", WORKOUT).isNotEmpty() }
            assertTrue(""""rpe":7""" in api.sent("PATCH", WORKOUT).single().body.orEmpty())

            // Last time arrives with the exercise's history, under its row: its fill shows once the row is open.
            onAllNodes(hasScrollAction()).onFirst().performScrollToNode(hasContentDescription(EXPAND_SQUAT))
            awaitNode(hasText("Last time: 2 × 8 reps · 70 kg"))
            assertTrue(onAllNodesWithText(USE_LAST).fetchSemanticsNodes().isEmpty())
            onNodeWithContentDescription(EXPAND_SQUAT).performSemanticsAction(SemanticsActions.OnClick)
            awaitNode(hasContentDescription("Collapse Back Squat"))
            waitUntil(timeoutMillis = 30_000) { onAllNodes(hasText(USE_LAST), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
            onNodeWithText("planned 5 reps").assertExists()
            onNode(hasText(USE_LAST) and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
            // Each set goes through the outbox, in either order.
            waitUntil(timeoutMillis = 10_000) {
                api.sent("PATCH", "$WORKOUT/sets/s1").isNotEmpty() && api.sent("PATCH", "$WORKOUT/sets/s2").isNotEmpty()
            }
            assertTrue(""""reps":8""" in api.sent("PATCH", "$WORKOUT/sets/s1").single().body.orEmpty())
            assertTrue(""""weight":70.0""" in api.sent("PATCH", "$WORKOUT/sets/s2").single().body.orEmpty())
        }
    }

    @Test
    fun aSetTakesANoteAndAnExerciseIsChangedThenDeleted() {
        val api = api()
        appTest(FakeAuth(AuthState.SignedIn("u1")), api) {
            awaitNode(hasText("Leg day"))
            onAllNodesWithText("Leg day").onLast().performClick()
            awaitNode(hasContentDescription(SQUAT_OPTIONS))
            onAllNodes(hasScrollAction()).onFirst().performScrollToNode(hasContentDescription(SQUAT_OPTIONS))

            // With sets to show, the written session waits folded under them until it is asked for.
            assertTrue(onAllNodesWithText("WORKOUT DESCRIPTION").fetchSemanticsNodes().isEmpty())
            onAllNodes(hasScrollAction()).onFirst().performScrollToNode(hasText("Description & structure"))
            onNode(hasText("Description & structure") and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
            awaitNode(hasText("WORKOUT DESCRIPTION"))
            onNodeWithText("Back squat 2x4").assertExists()
            onAllNodes(hasScrollAction()).onFirst().performScrollToNode(hasContentDescription(SQUAT_OPTIONS))

            // Closed, the row sums its sets up; open, each set is a row of its own.
            onNodeWithText("2 × 4 reps · 60 kg").assertExists()
            onNodeWithContentDescription(EXPAND_SQUAT).performSemanticsAction(SemanticsActions.OnClick)
            awaitNode(hasContentDescription("Set 1"))
            onNodeWithText("WEIGHT (KG)").assertExists()

            // A note on the first set.
            onNode(hasClickAction() and hasContentDescription("Set 1")).performSemanticsAction(SemanticsActions.OnClick)
            awaitNode(hasSetTextAction() and hasContentDescription("Notes for set 1"))
            onNode(hasSetTextAction() and hasContentDescription("Notes for set 1")).performTextInput("Felt heavy")
            onNode(hasText("Save") and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
            waitUntil(timeoutMillis = 10_000) { api.sent("PATCH", "$WORKOUT/sets/s1").isNotEmpty() }
            assertTrue(""""notes":"Felt heavy"""" in api.sent("PATCH", "$WORKOUT/sets/s1").last().body.orEmpty())

            // Changed to wall balls: every set moves, values kept.
            onNodeWithContentDescription(SQUAT_OPTIONS).performSemanticsAction(SemanticsActions.OnClick)
            onNodeWithText("Change exercise").performClick()
            awaitNode(hasText("Replace Back Squat with another exercise. Your reps, weight, and other set values stay the same."))
            // The server answers with the sets as wall balls.
            api.on("PATCH", "$WORKOUT/sets/s1", squat("s1", 1, 4, exercise = "wall_balls"))
            api.on("PATCH", "$WORKOUT/sets/s2", squat("s2", 2, 4, exercise = "wall_balls"))
            onNode(hasSetTextAction() and hasContentDescription("Search exercises")).performTextInput("wall")
            awaitNode(hasText("Wall Balls"))
            onNodeWithText("Wall Balls").performClick()
            waitUntil(timeoutMillis = 10_000) { api.sent("PATCH", "$WORKOUT/sets/s2").isNotEmpty() }
            val changed = api.sent("PATCH", "$WORKOUT/sets/s2").last().body.orEmpty()
            assertTrue(""""exerciseName":"wall_balls"""" in changed && """"reps"""" !in changed, changed)

            // Deleted, with its sets, after asking.
            awaitNode(hasContentDescription("options for Wall Balls"))
            onNodeWithContentDescription("options for Wall Balls").performSemanticsAction(SemanticsActions.OnClick)
            onNode(hasText("Delete") and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
            awaitNode(hasText("Wall Balls and all 2 sets will be permanently removed from this workout."))
            onNodeWithText("Delete").performClick()
            waitUntil(timeoutMillis = 10_000) { api.sent("DELETE", "$WORKOUT/sets/s2").isNotEmpty() }
            assertTrue(api.sent("DELETE", "$WORKOUT/sets/s1").isNotEmpty())
        }
    }
}
