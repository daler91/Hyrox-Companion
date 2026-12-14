package com.fitai.coach.ui.timeline

import com.fitai.coach.core.api.generated.PlanDayRecoveryImpact
import com.fitai.coach.core.api.generated.PlanDayRecoveryMoveOption
import com.fitai.coach.core.api.generated.PlanDayRecoveryPreview
import com.fitai.coach.core.api.generated.PlanDayRecoveryTarget
import com.fitai.coach.core.api.generated.TimelineEntry
import com.fitai.coach.core.data.RecoveryAction
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The missed-session prompt's and the recovery sheet's wording, case for case with the web's recoveryFormat tests. */
class RecoveryFormatTest {
    private fun entry(priority: TimelineEntry.Priority? = null, recovery: TimelineEntry.Recovery? = null) = TimelineEntry(
        id = "plan-d1",
        date = MISSED_ON,
        type = TimelineEntry.Type.Planned,
        status = TimelineEntry.Status.Missed,
        focus = "Tempo run",
        mainWorkout = "",
        planDayId = "d1",
        priority = priority,
        recovery = recovery,
        recoverable = true,
    )

    private fun note(tone: PlanDayRecoveryImpact.NotesItem.Tone) =
        PlanDayRecoveryImpact.NotesItem(PlanDayRecoveryImpact.NotesItem.Code.LongDay, tone, "A long day.")

    private fun impact(vararg tones: PlanDayRecoveryImpact.NotesItem.Tone) = PlanDayRecoveryImpact(
        summary = "Moves the session.",
        keptFraction = 1.0,
        keptMinutes = 50.0,
        weeks = emptyList(),
        notes = tones.map(::note),
    )

    private fun target(date: String, vararg tones: PlanDayRecoveryImpact.NotesItem.Tone) =
        PlanDayRecoveryTarget(date = date, sessions = emptyList(), impact = impact(*tones))

    private fun preview(
        recommended: PlanDayRecoveryPreview.Recommendation.Action = PlanDayRecoveryPreview.Recommendation.Action.Fold,
        recommendedDate: String? = TOMORROW,
        foldAvailable: Boolean = true,
        changes: List<PlanDayRecoveryPreview.Shorten.ChangesItem> = emptyList(),
    ) = PlanDayRecoveryPreview(
        planDayId = "d1",
        missedDate = MISSED_ON,
        focus = "Tempo run",
        priority = PlanDayRecoveryPreview.Priority.Supporting,
        today = TODAY,
        session = PlanDayRecoveryPreview.Session(durationMin = 50.0, estimated = false, rpe = 6.0, hard = false),
        recommendation = PlanDayRecoveryPreview.Recommendation(recommended, recommendedDate, "Friday is free."),
        fold = PlanDayRecoveryMoveOption(
            available = foldAvailable,
            unavailableReason = "No day left this week.".takeUnless { foldAvailable },
            suggestedDate = TOMORROW.takeIf { foldAvailable },
            targets = if (foldAvailable) listOf(target(TOMORROW), target(SUNDAY)) else emptyList(),
        ),
        shorten = PlanDayRecoveryPreview.Shorten(
            available = true,
            suggestedDate = SUNDAY,
            targets = listOf(target(SUNDAY)),
            durationMin = 30.0,
            keptFraction = 0.6,
            changes = changes,
        ),
        letGo = PlanDayRecoveryPreview.LetGo(impact()),
    )

    @Test
    fun aSessionsLengthReadsInMinutesThenHours() {
        assertEquals("45 min", formatSessionLength(45.0))
        assertEquals("1h", formatSessionLength(60.0))
        assertEquals("2h 15m", formatSessionLength(135.0))
        // A length is rounded before it is split, so 59.6 minutes is an hour and not "60 min".
        assertEquals("1h", formatSessionLength(59.6))
    }

    @Test
    fun candidateDaysAndWeeksAreNamedAgainstToday() {
        assertEquals("Today", formatDayChip(TODAY, TODAY))
        assertEquals("Tomorrow", formatDayChip(TOMORROW, TODAY))
        assertEquals("Sun 27 Sep", formatDayChip(SUNDAY, TODAY))
        assertEquals("Tuesday 22 Sep", formatLongDay(MISSED_ON))

        assertEquals("This week", formatWeekLabel(THIS_MONDAY, TODAY))
        assertEquals("Last week", formatWeekLabel("2026-09-14", TODAY))
        assertEquals("Next week", formatWeekLabel("2026-09-28", TODAY))
        assertEquals("Week of 5 Oct", formatWeekLabel("2026-10-05", TODAY))
        assertTrue(weekContains(THIS_MONDAY, SUNDAY))
        assertFalse(weekContains(THIS_MONDAY, "2026-09-28"))
    }

    @Test
    fun aLoadChangeReadsAsASignedPercentage() {
        assertEquals("+12%", formatLoadChange(200.0, 224.0))
        assertEquals("−24%", formatLoadChange(200.0, 152.0))
        assertEquals("unchanged", formatLoadChange(200.0, 200.0))
        assertEquals("new load", formatLoadChange(0.0, 80.0))
        assertEquals("unchanged", formatLoadChange(0.0, 0.0))

        val week = PlanDayRecoveryImpact.WeeksItem(THIS_MONDAY, 126.0, 186.0, 200.0, 296.0, keyBefore = 1, keyAfter = 2, keyScheduled = 2)
        assertEquals("2h 6m → 3h 6m · load +48%", weekChange(week))
    }

    @Test
    fun aDaySaysWhatIsAlreadyOnIt() {
        fun session(focus: String, status: PlanDayRecoveryTarget.SessionsItem.Status) =
            PlanDayRecoveryTarget.SessionsItem(focus = focus, durationMin = 40.0, status = status)
        val easy = session("Easy run", PlanDayRecoveryTarget.SessionsItem.Status.Planned)

        assertEquals("Free", describeDay(emptyList()))
        assertEquals("Easy run", describeDay(listOf(easy)))
        assertEquals("Strength (done)", describeDay(listOf(session("Strength", PlanDayRecoveryTarget.SessionsItem.Status.Completed))))
        assertEquals("2 sessions", describeDay(listOf(easy, easy)))
    }

    @Test
    fun anOptionSaysHowMuchOfTheSessionItKeeps() {
        assertEquals("Keeps all of it (50 min)", describeKept(1.0, 50.0, 50.0))
        assertEquals("Keeps about 60% (30 min of 50 min)", describeKept(0.6, 30.0, 50.0))
        assertEquals("Drops it (50 min)", describeKept(0.0, 0.0, 50.0))
    }

    @Test
    fun eachPriorityIsNamedAndTheSubtitleCarriesItAfterTheDay() {
        assertEquals("Key session", priorityLabel(TimelineEntry.Priority.Key))
        assertEquals("Supporting session", priorityLabel(TimelineEntry.Priority.Supporting))
        assertEquals("Optional session", priorityLabel(TimelineEntry.Priority.Optional))
        assertNull(priorityLabel(null))

        assertEquals("Tuesday 22 Sep · Key session", recoverySubtitle(entry(TimelineEntry.Priority.Key)))
        assertEquals("Tuesday 22 Sep", recoverySubtitle(entry()))
    }

    @Test
    fun theCardsQuestionAndItsButtonsFollowHowMuchTheSessionMatters() {
        val key = entry(TimelineEntry.Priority.Key)
        assertEquals("A key session — worth fitting back in.", recoveryPrompt(key))
        assertEquals(listOf(RecoveryOption.Fold, RecoveryOption.Shorten, RecoveryOption.LetGo), recoveryPromptOptions(key))
        // Both ways back in are outlined for a session that matters; letting it go stays quiet.
        assertEquals(listOf(true, true, false), recoveryPromptOptions(key).mapIndexed { index, option -> isEmphasised(key, option, index) })

        val optional = entry(TimelineEntry.Priority.Optional)
        assertEquals("An optional session — fine to let this one go.", recoveryPrompt(optional))
        assertEquals(listOf(RecoveryOption.LetGo, RecoveryOption.Fold, RecoveryOption.Shorten), recoveryPromptOptions(optional))
        assertEquals(
            listOf(true, false, false),
            recoveryPromptOptions(optional).mapIndexed { index, option -> isEmphasised(optional, option, index) },
        )

        assertEquals("Fit it back in, or let it go?", recoveryPrompt(entry(TimelineEntry.Priority.Supporting)))
        // Missed again after a move asks a different question, whatever the tier.
        val movedBefore = entry(TimelineEntry.Priority.Key, TimelineEntry.Recovery.Folded)
        assertEquals("Missed again after it was moved. What now?", recoveryPrompt(movedBefore))
    }

    @Test
    fun theSheetOpensOnTheTappedOptionWhenItCanBeDoneElseOnTheRecommendation() {
        val open = preview()
        assertEquals(RecoveryOption.Fold, recommendedOption(open))
        assertEquals(RecoveryOption.Shorten, startingOption(open, RecoveryOption.Shorten))
        assertEquals(RecoveryOption.LetGo, startingOption(open, RecoveryOption.LetGo))
        assertEquals(RecoveryOption.Fold, startingOption(open, tapped = null))

        // Folding with no day left falls back to what the server recommends.
        val full = preview(PlanDayRecoveryPreview.Recommendation.Action.LetGo, recommendedDate = null, foldAvailable = false)
        assertEquals(RecoveryOption.LetGo, startingOption(full, RecoveryOption.Fold))
        assertEquals(false, moveFor(full, RecoveryOption.Fold)?.available)
        assertNull(moveFor(full, RecoveryOption.LetGo))
    }

    @Test
    fun anOptionOpensOnTheRecommendedDayOnlyWhenItIsTheRecommendedOption() {
        val recommendsSunday = preview(recommendedDate = SUNDAY)
        assertEquals(SUNDAY, startingDate(recommendsSunday, RecoveryOption.Fold))
        // Shortening isn't the recommendation here, so it opens on its own best day.
        assertEquals(SUNDAY, startingDate(preview(recommendedDate = TOMORROW), RecoveryOption.Shorten))
        assertEquals(TOMORROW, startingDate(preview(recommendedDate = null), RecoveryOption.Fold))
        assertNull(startingDate(preview(), RecoveryOption.LetGo))
    }

    @Test
    fun theConfirmButtonNamesWhatItDoesAndWhere() {
        assertEquals("Let it go", confirmLabel(RecoveryOption.LetGo, date = null, today = TODAY))
        assertEquals("Choose a day", confirmLabel(RecoveryOption.Fold, date = null, today = TODAY))
        assertEquals("Fold into today", confirmLabel(RecoveryOption.Fold, TODAY, TODAY))
        assertEquals("Fold into tomorrow", confirmLabel(RecoveryOption.Fold, TOMORROW, TODAY))
        assertEquals("Shorten and move to Sun 27 Sep", confirmLabel(RecoveryOption.Shorten, SUNDAY, TODAY))

        assertEquals(RecoveryAction.LetGo, recoveryAction(RecoveryOption.LetGo, date = null))
        assertEquals(RecoveryAction.Fold(TOMORROW), recoveryAction(RecoveryOption.Fold, TOMORROW))
        assertEquals(RecoveryAction.Shorten(SUNDAY), recoveryAction(RecoveryOption.Shorten, SUNDAY))
        assertNull(recoveryAction(RecoveryOption.Fold, date = null))
    }

    @Test
    fun eachOptionSaysWhatItDoesAndShorteningListsItsChanges() {
        val changes = listOf(
            PlanDayRecoveryPreview.Shorten.ChangesItem("Run", "50 min", "30 min"),
            PlanDayRecoveryPreview.Shorten.ChangesItem("Sets", "5", "3"),
        )
        val shortened = preview(changes = changes)
        assertEquals("Do the whole session (50 min) on another day.", describeOption(shortened, RecoveryOption.Fold))
        assertEquals("Do about 60% of it (30 min) on another day.", describeOption(shortened, RecoveryOption.Shorten))
        assertEquals("Leave it missed. No session moves to make up for it.", describeOption(shortened, RecoveryOption.LetGo))
        assertEquals("Run: 50 min → 30 min · Sets: 5 → 3", shortenChanges(shortened))
        assertNull(shortenChanges(preview()))
    }

    @Test
    fun aDaysCautionsAreItsWarningsNotItsNotes() {
        val warning = PlanDayRecoveryImpact.NotesItem.Tone.Warning
        val info = PlanDayRecoveryImpact.NotesItem.Tone.Info
        assertEquals(0, cautions(target(TOMORROW, info)))
        assertEquals(2, cautions(target(TOMORROW, warning, info, warning)))
        assertEquals("1 caution", cautionsLabel(1))
        assertEquals("2 cautions", cautionsLabel(2))
    }
}

// The week the cases share: the session was missed on the Tuesday, and today is the Thursday.
private const val THIS_MONDAY = "2026-09-21"
private const val MISSED_ON = "2026-09-22"
private const val TODAY = "2026-09-24"
private const val TOMORROW = "2026-09-25"
private const val SUNDAY = "2026-09-27"
