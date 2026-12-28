package com.fitai.coach.ui.workout

import com.fitai.coach.core.api.ApiJson
import com.fitai.coach.core.api.generated.TimelineEntry
import com.fitai.coach.core.api.generated.WorkoutLogDetail
import com.fitai.coach.core.data.CombinedWorkout
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

private const val DAY = "2026-11-08"
private const val STRAVA = "strava"

class CombineModelTest {
    private val run = ApiJson.decodeFromString(
        WorkoutLogDetail.serializer(),
        """{"id":"w1","userId":"u1","date":"$DAY","focus":"Run","mainWorkout":"5 km easy","notes":"Windy",""" +
            """"duration":30,"calories":250,"countsAsTraining":true,"autoLinkRecordingOnly":false,"deviceActivity":{},""" +
            """"exerciseSets":[],"structureBlocks":[]}""",
    )

    private fun logged(id: String, workoutLogId: String?, date: String = DAY, focus: String = "Lift") = TimelineEntry(
        id = id,
        date = date,
        type = TimelineEntry.Type.Logged,
        status = TimelineEntry.Status.Completed,
        focus = focus,
        mainWorkout = "Squats 5x5",
        workoutLogId = workoutLogId,
        duration = 45,
        calories = 350,
    )

    private val lift = logged("log-w2", "w2")

    @Test
    fun eachFieldTakesOneSideBothOrCustomText() {
        assertEquals("Run", FieldChoice(FieldPick.First).text("Run", "Lift", " + "))
        assertEquals("Lift", FieldChoice(FieldPick.Second).text("Run", "Lift", " + "))
        assertEquals("Run + Lift", FieldChoice().text("Run", "Lift", " + "))
        assertEquals("Lift", FieldChoice().text("", "Lift", " + "))
        assertEquals("Leg day", FieldChoice(FieldPick.Custom, "Leg day").text("Run", "Lift", " + "))
        assertEquals("", FieldChoice(FieldPick.Second).text("Run", null, " + "))
    }

    @Test
    fun theCombinedWorkoutJoinsTheTextAndAddsUpTimeAndCalories() {
        assertEquals(
            CombinedWorkout(
                date = DAY,
                focus = "Run + Lift",
                mainWorkout = "5 km easy\n---\nSquats 5x5",
                duration = 75,
                calories = 600,
                notes = "Windy",
            ),
            combinedWorkout(run, lift, CombineDraft()),
        )
        assertEquals("75 min · 600 kcal", combinedTotals(run, lift, CombineDraft()))
    }

    @Test
    fun oneSessionRecordedTwiceCountsOnceAndKeepsTheAthletesText() {
        val recording = lift.copy(source = STRAVA, focus = "Run", mainWorkout = "Run", duration = 31, calories = 280)
        val typed = run.copy(calories = null)
        val same = CombineDraft(kind = CombineKind.SameSession)

        assertEquals(
            CombinedWorkout(
                date = DAY,
                focus = "Run",
                mainWorkout = "5 km easy",
                duration = 30,
                calories = 280,
                notes = "Windy",
                sameSession = true,
            ),
            combinedWorkout(typed, recording, same),
        )
        assertEquals("30 min · 280 kcal", combinedTotals(typed, recording, same))

        // Opened from the recording, the athlete's own is the other one.
        val fromRecording = combinedWorkout(typed.copy(source = "garmin", mainWorkout = "Run"), lift, same)
        assertEquals("Squats 5x5", fromRecording.mainWorkout)
        assertEquals(45, fromRecording.duration)
    }

    @Test
    fun anImportLeavesItToTheAthleteToSayWhatTheTwoAre() {
        val recording = lift.copy(source = STRAVA)

        assertNull(CombineDraft().filledFor(run, recording).kind)
        assertNull(combinedTotals(run, recording, CombineDraft()))
        assertEquals(CombineKind.Parts, CombineDraft().filledFor(run, lift.copy(source = "manual")).kind)
        assertEquals("75 min · 600 kcal", combinedTotals(run, recording, CombineDraft(kind = CombineKind.Parts)))
    }

    @Test
    fun aFieldTheAthleteChoseStaysWhateverTheTwoAre() {
        val draft = CombineDraft(kind = CombineKind.SameSession, title = FieldChoice(FieldPick.Second))

        val combined = combinedWorkout(run, lift.copy(source = STRAVA), draft)

        assertEquals("Lift", combined.focus)
        assertEquals("5 km easy", combined.mainWorkout)
    }

    @Test
    fun blankNotesAndNoTotalsAreLeftOut() {
        val bare = run.copy(notes = null, duration = null, calories = null)
        val other = lift.copy(duration = null, calories = null)

        val combined = combinedWorkout(bare, other, CombineDraft(notes = FieldChoice(FieldPick.Second)))

        assertNull(combined.notes)
        assertNull(combined.duration)
        assertNull(combinedTotals(bare, other, CombineDraft()))
    }

    @Test
    fun onlyOtherLoggedWorkoutsTheSameDayCanBeCombined() {
        val entries = listOf(
            logged("log-w1", "w1"),
            lift,
            logged("plan-d3", null),
            logged("log-w4", "w4", date = "2026-11-09"),
            logged("again", "w2"),
        )

        assertEquals(listOf("log-w2"), combineCandidates(entries, run).map { it.id })
    }
}
