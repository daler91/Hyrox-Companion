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
import androidx.compose.ui.test.performTextReplacement
import com.fitai.coach.core.auth.AuthState
import kotlin.test.Test
import kotlin.test.assertTrue

private const val WORKOUT = "/api/v1/workouts/w1"
private const val SAVE = "PATCH"
private const val TITLE = "Leg day"
private const val NEW_TITLE = "Heavy legs"
private const val RENAME = "Rename workout"

private fun workout(focus: String = TITLE, counts: Boolean = true, extra: String = "") =
    """{"id":"w1","userId":"u1","date":"${FakeApi.today}","focus":"$focus","mainWorkout":"","countsAsTraining":$counts,""" +
        """"autoLinkRecordingOnly":false,"deviceActivity":{},"exerciseSets":[],"structureBlocks":[]$extra}"""

/**
 * A logged workout is put right where it is read, as on the web's review
 * sheet: no form of details to open. The title, the effort, the notes and
 * each session setting save on their own as they change.
 */
@OptIn(ExperimentalTestApi::class)
class WorkoutDetailEditsUiTest {
    private fun api() = FakeApi().apply {
        establishedAccount(
            """{"id":"log-w1","date":"${FakeApi.today}","type":"logged","status":"completed",""" +
                """"focus":"$TITLE","mainWorkout":"","workoutLogId":"w1"}""",
        )
        on("GET", WORKOUT, workout())
        savesAs(workout())
    }

    private fun FakeApi.saves() = sent(SAVE, WORKOUT)

    private fun FakeApi.lastSave() = saves().last().body.orEmpty()

    /** What the server answers the next save with: the workout as it then stands. */
    private fun FakeApi.savesAs(workout: String) = on(SAVE, WORKOUT, workout)

    @Test
    fun theTitleEffortAndNotesSaveAsTheyChange() {
        val api = api()
        appTest(FakeAuth(AuthState.SignedIn("u1")), api) {
            awaitNode(hasText(TITLE))
            onAllNodesWithText(TITLE).onLast().performClick()
            awaitNode(hasContentDescription(RENAME))
            onNodeWithText("Completed").assertExists()

            // The pencil beside the title renames it in place.
            api.savesAs(workout(focus = NEW_TITLE))
            onNodeWithContentDescription(RENAME).performSemanticsAction(SemanticsActions.OnClick)
            onNode(hasSetTextAction() and hasContentDescription("Workout title")).performTextReplacement(NEW_TITLE)
            onNodeWithContentDescription("Save title").performSemanticsAction(SemanticsActions.OnClick)
            waitUntil(timeoutMillis = 10_000) { api.saves().size == 1 }
            assertTrue(""""focus":"$NEW_TITLE"""" in api.lastSave(), api.lastSave())
            awaitNode(hasText(NEW_TITLE))

            // An effort saves as its cell is tapped, and the cross beside the scale takes it back.
            api.savesAs(workout(focus = NEW_TITLE, extra = ""","rpe":6"""))
            onAllNodes(hasScrollAction()).onFirst().performScrollToNode(hasContentDescription("RPE 6, Moderate"))
            onNode(hasContentDescription("RPE 6, Moderate") and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
            waitUntil(timeoutMillis = 10_000) { api.saves().size == 2 }
            assertTrue(""""rpe":6""" in api.lastSave(), api.lastSave())
            api.savesAs(workout(focus = NEW_TITLE))
            awaitNode(hasContentDescription("Clear RPE selection"))
            onNodeWithContentDescription("Clear RPE selection").performSemanticsAction(SemanticsActions.OnClick)
            waitUntil(timeoutMillis = 10_000) { api.saves().size == 3 }
            assertTrue(""""rpe":null""" in api.lastSave(), api.lastSave())

            // Notes save once the typing pauses: no button to find.
            api.savesAs(workout(focus = NEW_TITLE, extra = ""","notes":"Felt strong""""))
            onAllNodes(hasScrollAction()).onFirst().performScrollToNode(hasSetTextAction() and hasContentDescription("Notes"))
            onNode(hasSetTextAction() and hasContentDescription("Notes")).performTextInput("Felt strong")
            waitUntil(timeoutMillis = 10_000) { api.saves().size == 4 }
            assertTrue(""""notes":"Felt strong"""" in api.lastSave(), api.lastSave())
        }
    }

    @Test
    fun theSessionsSettingsSaveFromTheirRows() {
        val api = api()
        appTest(FakeAuth(AuthState.SignedIn("u1")), api) {
            awaitNode(hasText(TITLE))
            onAllNodesWithText(TITLE).onLast().performClick()
            awaitNode(hasContentDescription(RENAME))

            // When it was: a time saves once it reads as one, as minutes past midnight.
            api.savesAs(workout(extra = ""","timeOfDayMin":405"""))
            onAllNodes(hasScrollAction()).onFirst().performScrollToNode(hasSetTextAction() and hasContentDescription("Session time"))
            onNodeWithText("Sets the recovery-meal timing for this day.").assertExists()
            onNode(hasSetTextAction() and hasContentDescription("Session time")).performTextInput("06:45")
            waitUntil(timeoutMillis = 10_000) { api.saves().size == 1 }
            assertTrue(""""timeOfDayMin":405""" in api.lastSave(), api.lastSave())

            // How long it took.
            api.savesAs(workout(extra = ""","timeOfDayMin":405,"duration":50"""))
            onAllNodes(hasScrollAction()).onFirst().performScrollToNode(hasSetTextAction() and hasContentDescription("Duration (min)"))
            onNode(hasSetTextAction() and hasContentDescription("Duration (min)")).performTextInput("50")
            waitUntil(timeoutMillis = 10_000) { api.saves().size == 2 }
            assertTrue(""""duration":50""" in api.lastSave(), api.lastSave())

            // The plan day it counts towards waits behind its row.
            onAllNodes(hasScrollAction()).onFirst().performScrollToNode(hasText("Training plan"))
            onNodeWithText("Not linked").assertExists()
            assertTrue(onAllNodesWithText("Link to plan").fetchSemanticsNodes().isEmpty())
            onNode(hasText("Training plan") and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
            awaitNode(hasText("Not part of the plan"))
            onNodeWithText("Link to plan").assertExists()

            // A walk is switched out of training, and the title says so.
            api.savesAs(workout(counts = false, extra = ""","timeOfDayMin":405,"duration":50"""))
            onAllNodes(hasScrollAction()).onFirst().performScrollToNode(hasContentDescription("Counts as training"))
            onNodeWithContentDescription("Counts as training").performClick()
            waitUntil(timeoutMillis = 10_000) { api.saves().size == 3 }
            assertTrue(""""countsAsTraining":false""" in api.lastSave(), api.lastSave())
            onAllNodes(hasScrollAction()).onFirst().performScrollToNode(hasText("Not counted as training"))
        }
    }
}
