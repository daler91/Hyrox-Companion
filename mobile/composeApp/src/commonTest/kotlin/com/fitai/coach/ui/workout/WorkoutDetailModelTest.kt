package com.fitai.coach.ui.workout

import com.fitai.coach.core.api.ApiJson
import com.fitai.coach.core.api.generated.ExerciseSetRow
import com.fitai.coach.core.api.generated.GetExercisesByExerciseNameHistoryResponseItem
import com.fitai.coach.core.api.generated.SessionMafCompliance
import com.fitai.coach.core.api.generated.TimelineEntry
import com.fitai.coach.core.api.generated.WorkoutLogDetail
import com.fitai.coach.core.exercises.NextTarget
import com.fitai.coach.core.exercises.NextTargetStep
import com.fitai.coach.ui.coach.seedMessage
import com.fitai.coach.ui.components.BadgeTone
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class WorkoutDetailModelTest {
    private fun historySet(
        workout: String,
        date: String,
        setNumber: Int,
        reps: Int?,
        weight: Double?,
        plannedReps: Int? = null,
        plannedWeight: Double? = null,
    ) = GetExercisesByExerciseNameHistoryResponseItem(
        id = "$workout-$setNumber",
        workoutLogId = workout,
        exerciseName = "back_squat",
        category = "strength",
        setNumber = setNumber,
        reps = reps,
        weight = weight,
        weightUnit = "kg",
        plannedReps = plannedReps,
        plannedWeight = plannedWeight,
        date = date,
        version = 1,
    )

    private fun set(id: String, exercise: String, setNumber: Int, customLabel: String? = null) =
        ExerciseSetRow(
            id = id,
            exerciseName = exercise,
            customLabel = customLabel,
            category = "strength",
            setNumber = setNumber,
            version = 1,
        )

    @Test
    fun theSeedQuestionNamesTheWorkoutDayAndWhatItHeld() {
        assertEquals(
            "Can you walk me through your take on my Tempo run workout on Monday, Nov 9?",
            seedMessage("Tempo run", "2026-11-09"),
        )
        assertEquals(
            "Can you walk me through your take on my Legs workout on Monday, Nov 9 (2 exercises, 3 sets)?",
            seedMessage(" Legs ", "2026-11-09", listOf(set("a", "back_squat", 1), set("b", "back_squat", 2), set("c", "lunges", 1))),
        )
        assertEquals(
            "Can you walk me through your take on my Carries workout on Monday, Nov 9 (1 exercise, 1 set)?",
            seedMessage("Carries", "2026-11-09", listOf(set("a", "custom", 1, "Sandbag carry"))),
        )
    }

    @Test
    fun lastTimeLeavesOutThisWorkoutAndProgressesFromTheSessionBefore() {
        val history = listOf(
            // The workout being viewed: never "last time".
            historySet("w3", "2026-11-09", 1, 12, 20.0),
            historySet("w2", "2026-11-02", 2, 10, 20.0),
            historySet("w2", "2026-11-02", 1, 10, 20.0),
            historySet("w2", "2026-11-02", 3, 10, 20.0),
            historySet("w1", "2026-10-26", 1, 8, 20.0),
        )

        val summary =
            exerciseHistory(history, currentWorkoutId = "w3", category = "strength", exerciseName = "back_squat", defaultWeightUnit = "lbs")

        // Last time's sets come back in the order they were done, whatever order the history arrived in.
        assertEquals(listOf(1, 2, 3), summary.lastSets.map { it.setNumber })
        assertEquals("3 × 10 reps · 20 kg", lastTimeLine("back_squat", summary.lastSets))
        assertEquals(NextTarget(setCount = 3, reps = 10, weight = 21.25, step = NextTargetStep.Weight(1.25)), summary.next)
        assertEquals("kg", summary.weightUnit)
    }

    @Test
    fun aPrescriptionMissedTwiceInARowIsDeloaded() {
        val history = listOf(
            historySet("w2", "2026-11-02", 1, 5, 100.0, 5, 100.0),
            historySet("w2", "2026-11-02", 2, 4, 100.0, 5, 100.0),
            historySet("w1", "2026-10-26", 1, 5, 100.0, 5, 100.0),
            historySet("w1", "2026-10-26", 2, 3, 100.0, 5, 100.0),
        )

        val next = exerciseHistory(history, "w9", "strength", "back_squat", "kg").next!!

        assertEquals(5, next.reps)
        assertIs<NextTargetStep.Deload>(next.step)
        assertTrue(next.weight < 100.0)
    }

    @Test
    fun aLightDayBetweenTwoMissedHeavyOnesDoesNotHideTheSecondMiss() {
        val history = listOf(
            historySet("w3", "2026-11-02", 1, 4, 100.0, 5, 100.0),
            historySet("w2", "2026-10-29", 1, 5, 90.0, 5, 90.0),
            historySet("w1", "2026-10-26", 1, 3, 100.0, 5, 100.0),
        )

        val next = assertNotNull(exerciseHistory(history, "w9", "strength", "back_squat", "kg").next)

        assertIs<NextTargetStep.Deload>(next.step)
        assertEquals(90.0, next.weight)
    }

    @Test
    fun aFirstTimeOrNonStrengthExerciseHasNoTarget() {
        val first = exerciseHistory(emptyList(), "w1", "strength", "back_squat", "kg")
        assertTrue(first.lastSets.isEmpty())
        assertNull(first.next)
        assertEquals("kg", first.weightUnit)

        val running = exerciseHistory(listOf(historySet("w1", "2026-11-02", 1, 10, 20.0)), "w2", "running", "easy_run", "kg")
        assertEquals(1, running.lastSets.size)
        assertNull(running.next)
    }

    @Test
    fun theNextTargetSaysWhatMoved() {
        fun said(target: NextTarget, unit: String) = "${nextTargetLine(target, unit)} (${nextTargetReason(target, unit)})"
        assertEquals("3 × 11 reps · 60 kg (+1 rep)", said(NextTarget(3, 11, 60.0, NextTargetStep.Reps), "kg"))
        assertEquals("5 × 5 reps · 102.5 kg (+2.5 kg)", said(NextTarget(5, 5, 102.5, NextTargetStep.Weight(2.5)), "kg"))
        // Pounds are "lb" in the results, as on the web's review sheet.
        assertEquals("3 × 5 reps · 135 lb (repeat: missed last time)", said(NextTarget(3, 5, 135.0, NextTargetStep.Repeat), "lbs"))
        assertEquals("+5 lb", nextTargetReason(NextTarget(3, 5, 140.0, NextTargetStep.Weight(5.0)), "lbs"))
        assertEquals("3 × 5 reps · 90 kg (deload −10 kg)", said(NextTarget(3, 5, 90.0, NextTargetStep.Deload(10.0)), "kg"))
    }

    @Test
    fun anExerciseRowSaysItsSetsLastTimeAndTheNextTargetAsTheWebsDoes() {
        // A row counts its sets even when there is one, and gives the one figure the exercise is counted in.
        val last = listOf(historySet("w", "2026-11-02", 1, 10, 60.0), historySet("w", "2026-11-02", 2, 10, 60.0))
        assertEquals("2 × 10 reps · 60 kg", lastTimeLine("back_squat", last))
        assertEquals("1 × 10 reps · 60 kg", lastTimeLine("back_squat", last.take(1)))
        // Sets that disagree say so, as the web's summary does, in place of listing each.
        assertEquals("2 × varies · 60 kg", lastTimeLine("back_squat", listOf(last[0], historySet("w", "2026-11-02", 2, 8, 60.0))))
        assertEquals("2 × 10 reps · load varies", lastTimeLine("back_squat", listOf(last[0], historySet("w", "2026-11-02", 2, 10, 65.0))))

        val squat = set("a", "back_squat", 1).copy(reps = 5, weight = 100.0, weightUnit = "kg")
        assertEquals("3 × 5 reps · 100 kg", groupSummary(ExerciseGroup("back_squat", null, listOf(squat, squat, squat))))
        // A row or a run is counted in distance, and its time is left to the open row.
        val row = set("r", "rowing", 1).copy(distance = 500.0, time = 1.9)
        assertEquals("1 × 500 m", groupSummary(ExerciseGroup("rowing", null, listOf(row))))
        // A custom exercise goes by what its first set has.
        val carry = set("c", "custom", 1, "Sandbag carry").copy(time = 2.0)
        assertEquals("1 × 2 min", groupSummary(ExerciseGroup("custom", "Sandbag carry", listOf(carry))))

        // The target and what moved are apart: the reason is the badge beside the line.
        val heavier = NextTarget(5, 5, 102.5, NextTargetStep.Weight(2.5))
        assertEquals("5 × 5 reps · 102.5 kg", nextTargetLine(heavier, "kg"))
        assertEquals("+2.5 kg", nextTargetReason(heavier, "kg"))
        assertFalse(nextTargetEases(heavier))
        assertTrue(nextTargetEases(NextTarget(3, 5, 90.0, NextTargetStep.Deload(10.0))))
        assertTrue(nextTargetEases(NextTarget(3, 5, 135.0, NextTargetStep.Repeat)))
    }

    @Test
    fun aSetsTableHasAColumnForEachValueTheExerciseLogs() {
        val squats = ExerciseGroup("back_squat", null, listOf(set("a", "back_squat", 1).copy(reps = 5, weight = 100.0, weightUnit = "lbs")))
        assertEquals(listOf(SetColumn.Reps, SetColumn.Weight), setColumns(squats))
        assertEquals("Weight (lb)", SetColumn.Weight.heading(squats))
        assertEquals("5", SetColumn.Reps.value(squats.sets.single()))
        assertEquals("100", SetColumn.Weight.value(squats.sets.single()))
        assertNull(SetColumn.Time.value(squats.sets.single()))

        // A value the exercise doesn't usually log still gets its column when a set has one.
        val timed = squats.copy(sets = listOf(squats.sets.single().copy(time = 1.5)))
        assertEquals(listOf(SetColumn.Reps, SetColumn.Weight, SetColumn.Time), setColumns(timed))
        // An exercise the catalogue doesn't know shows every column.
        assertEquals(SetColumn.entries, setColumns(ExerciseGroup("custom_thing", "Sandbag carry", listOf(set("b", "custom_thing", 1)))))
    }

    @Test
    fun theResultsSayWhereTheyCameFromAndTheRecordingWhoseItIs() {
        val run = recorded("").copy(mainWorkout = "5 km easy", exerciseSets = listOf(set("s1", "easy_run", 1)))
        assertEquals("from Strava", resultsSource(run))
        assertEquals("from coach text", resultsSource(run.copy(source = "manual")))
        assertEquals("from Garmin", resultsSource(run.copy(source = "garmin")))
        // Nothing to say with no rows, or with no written session for them to have come from.
        assertNull(resultsSource(run.copy(exerciseSets = emptyList())))
        assertNull(resultsSource(run.copy(mainWorkout = "")))

        assertEquals("Strava", recordingSource(run))
        assertEquals("Garmin", recordingSource(run.copy(source = "garmin")))
    }

    @Test
    fun searchingTheLibraryPutsPrefixMatchesFirstAndNeverListsCustom() {
        val names = searchExercises("wall")
        assertTrue(names.isNotEmpty())
        assertTrue(names.first().startsWith("wall"), names.toString())
        assertTrue("custom" !in searchExercises(""))
        assertTrue("custom" !in searchExercises("custom"))
        assertEquals(searchExercises("").size, searchExercises("  ").size)
    }

    @Test
    fun paceSpeedAndCadenceReadAsOnTheWeb() {
        assertEquals("5:00/km", formatPace(1000.0 / 300, "km"))
        assertEquals("8:03/mi", formatPace(1000.0 / 300, "miles"))
        assertEquals("-", formatPace(0.0, "km"))
        assertEquals("30 km/h", formatSpeed(30 / 3.6, "km"))
    }

    private fun recorded(extra: String) = ApiJson.decodeFromString(
        WorkoutLogDetail.serializer(),
        """{"id":"w1","userId":"u1","date":"2026-11-10","focus":"Ride","mainWorkout":"","countsAsTraining":true,""" +
            """"autoLinkRecordingOnly":false,"deviceActivity":{},"exerciseSets":[],"structureBlocks":[],"source":"strava"$extra}""",
    )

    @Test
    fun theCadenceTakesTheServersUnit() {
        fun details(extra: String) = deviceDetails(recorded(extra), "km").map { it.text }
        assertEquals(listOf("88 rpm cadence"), details(""","avgCadence":88.4,"avgCadenceUnit":"rpm""""))
        assertEquals(listOf("171 spm cadence"), details(""","avgCadence":171,"avgCadenceUnit":"spm""""))
        // From a server too old to say, the number alone.
        assertEquals(listOf("171 cadence"), details(""","avgCadence":171"""))
    }

    @Test
    fun theRecordingsFiguresComeApartFromWhatTheyMeasure() {
        val ride = recorded(""","avgSpeed":8.3333,"avgWatts":210,"sufferScore":55""")
        assertEquals(
            listOf(DeviceDetail("30 km/h", "avg speed"), DeviceDetail("210 W", "power"), DeviceDetail("55", "relative effort")),
            deviceDetails(ride, "km"),
        )
        // Nothing for a workout no recording is linked to, whatever it carries.
        assertEquals(emptyList(), deviceDetails(ride.copy(source = "manual", stravaActivityId = null), "km"))
    }

    @Test
    fun theSummaryCardHasATileForEachFigureTheWorkoutHas() {
        val run = recorded(""","duration":23,"distanceMeters":3830,"avgHeartrate":169,"maxHeartrate":188,"calories":467,"rpe":7""")
        assertEquals(
            listOf(
                SummaryStat("Duration", "23", "min"),
                SummaryStat("Distance", "3.8", "km"),
                SummaryStat("Avg HR", "169", "bpm"),
                SummaryStat("Max HR", "188", "bpm"),
                SummaryStat("Calories", "467", "kcal"),
                SummaryStat("RPE", "7/10"),
            ),
            summaryStats(run, "km"),
        )
        assertEquals(SummaryStat("Distance", "2.4", "mi"), summaryStats(run, "miles")[1])
        // The review sheet leaves the effort to its picker under the results.
        val withoutEffort = summaryStats(run, "km", includeRpe = false).map { it.label }
        assertEquals(listOf("Duration", "Distance", "Avg HR", "Max HR", "Calories"), withoutEffort)
        // A workout with nothing measured has no card at all.
        assertEquals(emptyList(), summaryStats(recorded(""","duration":0,"calories":0"""), "km"))
    }

    @Test
    fun theHeartRateTileCarriesTheMafStatusAndSaysIt() {
        val over = recorded(
            ""","avgHeartrate":169,"mafCompliance":{"compliancePct":40,"classification":"over_ceiling",""" +
                """"nextAction":"Slow down","avgOverBy":19}""",
        )
        val tile = summaryStats(over, "km").single()
        assertEquals(MafStatus("19 over MAF", BadgeTone.Danger, "Slow down"), tile.status)
        assertEquals("Avg HR 169 bpm, 19 over MAF", tile.spoken)
        assertEquals("RPE 7/10", SummaryStat("RPE", "7/10").spoken)
    }

    @Test
    fun aRecordingThatStoodStillNamesItsDurationMovingTime() {
        val stopped = ApiJson.decodeFromString(
            WorkoutLogDetail.serializer(),
            """{"id":"w1","userId":"u1","date":"2026-11-10","focus":"Run","mainWorkout":"","countsAsTraining":true,""" +
                """"autoLinkRecordingOnly":false,"deviceActivity":{"raw":{"moving_time":1380,"elapsed_time":1500}},""" +
                """"exerciseSets":[],"structureBlocks":[],"source":"strava","duration":23}""",
        )
        assertEquals("Moving time", summaryStats(stopped, "km").single().label)
    }

    @Test
    fun theMafChipSaysHowFarOverOrUnderTheCeilingTheAverageSat() {
        fun compliance(classification: String, over: Int) = ApiJson.decodeFromString(
            SessionMafCompliance.serializer(),
            """{"compliancePct":90,"classification":"$classification","nextAction":"Cue","avgOverBy":$over}""",
        )
        assertEquals(MafStatus("4 over MAF", BadgeTone.Danger, "Cue"), mafStatus(compliance("over_ceiling", 4)))
        assertEquals(MafStatus("MAF peaks", BadgeTone.Warning, "Cue"), mafStatus(compliance("mostly_compliant", -3)))
        assertEquals(MafStatus("at MAF", BadgeTone.Success, "Cue"), mafStatus(compliance("compliant", 0)))
        assertEquals(MafStatus("2 under MAF", BadgeTone.Success, "Cue"), mafStatus(compliance("compliant", -2)))
        assertNull(mafStatus(compliance("something_new", 0)))
        assertNull(mafStatus(null))
    }

    @Test
    fun aStopOfAMinuteOrMoreMakesTheDurationMovingTime() {
        val stopped = buildJsonObject {
            put(
                "raw",
                buildJsonObject {
                    put("moving_time", 3000)
                    put("elapsed_time", 3090)
                },
            )
        }
        assertEquals(90, stoppedSeconds(stopped))
        assertTrue(reportsMovingTime(stopped))
        val brief = buildJsonObject {
            put(
                "raw",
                buildJsonObject {
                    put("moving_time", 3000)
                    put("elapsed_time", 3030)
                },
            )
        }
        assertFalse(reportsMovingTime(brief))
        assertNull(stoppedSeconds(JsonNull))
    }

    private fun day(id: String, date: String, status: TimelineEntry.Status = TimelineEntry.Status.Planned, logged: Boolean = false) =
        TimelineEntry(
            id = id,
            date = date,
            type = TimelineEntry.Type.Planned,
            status = status,
            focus = "Session $id",
            mainWorkout = "",
            planDayId = "d-$id",
            workoutLogId = if (logged) "w-$id" else null,
        )

    @Test
    fun aWorkoutCanCountTowardsNearbyPlanDaysWithoutAWorkoutYet() {
        val entries = listOf(
            day("far", "2026-11-25"),
            day("next", "2026-11-11"),
            day("done", "2026-11-10", TimelineEntry.Status.Completed, logged = true),
            day("missed", "2026-11-08", TimelineEntry.Status.Missed),
            day("skipped", "2026-11-09", TimelineEntry.Status.Skipped),
        )

        val options = planDayOptions(entries, "2026-11-09")

        assertEquals(listOf("d-missed", "d-next"), options.map { it.planDayId })
        assertEquals("Sun Nov 8 · Session missed", options.first().label)
        // The day it already counts towards is offered even when done.
        assertTrue(planDayOptions(entries, "2026-11-09", linked = "d-done").any { it.planDayId == "d-done" })
    }
}
