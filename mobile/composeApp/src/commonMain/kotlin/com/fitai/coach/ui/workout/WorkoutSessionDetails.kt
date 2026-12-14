package com.fitai.coach.ui.workout

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import com.fitai.coach.core.api.generated.WorkoutLogDetail
import com.fitai.coach.ui.components.ButtonSize
import com.fitai.coach.ui.components.ButtonVariant
import com.fitai.coach.ui.components.CollapsibleDetailRow
import com.fitai.coach.ui.components.DetailGroup
import com.fitai.coach.ui.components.DetailSection
import com.fitai.coach.ui.components.FitaiButton
import com.fitai.coach.ui.components.FitaiTextField
import com.fitai.coach.ui.components.HowHardLabel
import com.fitai.coach.ui.components.RpeSelector
import com.fitai.coach.ui.components.SettingDetailRow
import com.fitai.coach.ui.fuelling.FuellingAroundSessionRow
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Spacing
import kotlinx.coroutines.delay

/**
 * "Effort & notes" (ReviewEffortNotes): how hard it was on the grid, with
 * what the recording's heart rate suggests marked until one is picked, and
 * the athlete's notes. Both save as they are changed.
 */
@Composable
fun EffortNotesCard(workout: WorkoutLogDetail, onRpe: (Int?) -> Unit, onNotes: (String) -> Unit) {
    val suggested = workout.suggestedRpe?.takeIf { workout.rpe == null }
    DetailSection("Effort & notes", LucideIcons.Gauge) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            HowHardLabel()
            RpeSelector(workout.rpe, onRpe, compact = true, suggested = suggested)
            suggested?.let {
                Text(
                    "Your heart rate suggests $it. Tap it to save, or pick your own.",
                    style = FitaiTheme.typography.caption,
                    color = FitaiTheme.colors.textMuted,
                )
            }
        }
        NotesField(workout.id, workout.notes.orEmpty(), onNotes)
    }
}

/** The notes box: saved once the typing has paused, and when the screen is left mid-pause. */
@Composable
private fun NotesField(workoutId: String, saved: String, onSave: (String) -> Unit) {
    var notes by rememberSaveable(workoutId) { mutableStateOf(saved) }
    val save by rememberUpdatedState(onSave)
    LaunchedEffect(notes) {
        delay(SAVE_PAUSE_MS)
        save(notes)
    }
    DisposableEffect(workoutId) { onDispose { save(notes) } }
    FitaiTextField(
        value = notes,
        onValueChange = { notes = it },
        label = "Notes",
        placeholder = "How did it feel? Anything the coach should know?",
        singleLine = false,
        minLines = NOTES_LINES,
    )
}

/** What the session-details rows can change. */
interface SessionDetailActions {
    fun logRecoveryMeal()

    /** Minutes past midnight; null clears it. */
    fun saveTimeOfDay(minutes: Int?)

    /** Minutes trained; null clears it. */
    fun saveDuration(minutes: Int?)

    fun changePlanDay()

    fun openMaf()

    fun removeMaf()

    fun setCountsAsTraining(counts: Boolean)
}

/**
 * Everything that supports the session rather than describes it, as one card
 * of rows (the review sheet's "Session details"): the coach's reason for it,
 * fuelling, when it was and how long, the plan day it counts towards, its MAF
 * test, and whether it counts as training.
 */
@Composable
fun SessionDetailsGroup(workout: WorkoutLogDetail, state: WorkoutDetailState, actions: SessionDetailActions) {
    val rationale = state.planEntry?.aiRationale?.takeIf { it.isNotBlank() }
    val rows = buildList<@Composable () -> Unit> {
        rationale?.let { reason -> add { CoachRationaleRow(reason) } }
        if (state.showsFuelling) add { FuellingAroundSessionRow(state.fuelling, actions::logRecoveryMeal) }
        // A recording's own start time already times the recovery meal.
        if (workout.startedAt == null) add { SessionTimeRow(workout.timeOfDayMin, actions::saveTimeOfDay) }
        add { DurationRow(workout.duration, actions::saveDuration) }
        add { PlanLinkRow(state.linkedPlanDay, linked = workout.planDayId != null, onChange = actions::changePlanDay) }
        state.maf?.let { tag -> add { MafTagRow(tag, state.mafSaving, onOpenForm = actions::openMaf, onRemove = actions::removeMaf) } }
        add { CountsAsTrainingRow(workout.countsAsTraining, actions::setCountsAsTraining) }
    }
    DetailGroup(rows)
}

/** Why the coach set the session: background once it is done, so it waits behind its row. */
@Composable
private fun CoachRationaleRow(rationale: String) {
    CollapsibleDetailRow("Coach rationale", LucideIcons.Sparkles, summary = null) {
        Text(rationale, style = FitaiTheme.typography.bodySm, color = FitaiTheme.colors.text)
    }
}

/** When in the day a session with no recording was, typed as a 24-hour time. */
@Composable
private fun SessionTimeRow(timeOfDayMin: Int?, onSave: (Int?) -> Unit) {
    var text by rememberSaveable(timeOfDayMin) { mutableStateOf(timeOfDayMin?.let(::formatTimeOfDay).orEmpty()) }
    val typed = if (text.isBlank()) null else parseTimeOfDay(text)
    val readable = text.isBlank() || typed != null
    SaveAfterPause(text) { if (readable && typed != timeOfDayMin) onSave(typed) }
    SettingDetailRow("Session time", LucideIcons.Clock, "Sets the recovery-meal timing for this day.") {
        FitaiTextField(
            text,
            { text = it },
            "Session time",
            Modifier.width(SHORT_FIELD),
            placeholder = "07:30",
            error = if (readable) null else "Like 07:30",
            showLabel = false,
        )
    }
}

/** How long the session took. The web sets this only when logging; here it can be put right afterwards too. */
@Composable
private fun DurationRow(duration: Int?, onSave: (Int?) -> Unit) {
    var text by rememberSaveable(duration) { mutableStateOf(duration?.toString().orEmpty()) }
    val typed = text.toIntOrNull()
    SaveAfterPause(text) { if ((text.isBlank() || typed != null) && typed != duration) onSave(typed) }
    SettingDetailRow("Duration", LucideIcons.Timer, "Minutes trained.") {
        FitaiTextField(
            text,
            { text = it.filter(Char::isDigit).take(MAX_DURATION_DIGITS) },
            "Duration (min)",
            Modifier.width(SHORT_FIELD),
            placeholder = "min",
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            showLabel = false,
        )
    }
}

/** Runs [save] once [value] has stood still for a moment, not on every keystroke (the web's EDIT_SAVE_DEBOUNCE_MS). */
@Composable
private fun SaveAfterPause(value: String, save: () -> Unit) {
    val latest by rememberUpdatedState(save)
    LaunchedEffect(value) {
        delay(SAVE_PAUSE_MS)
        latest()
    }
}

/** The plan day the workout counts towards (ReviewPlanLinkSection): closed it says whether there is one; open, which, and changing it. */
@Composable
private fun PlanLinkRow(linkedDay: PlanDayOption?, linked: Boolean, onChange: () -> Unit) {
    CollapsibleDetailRow("Training plan", LucideIcons.Link2, summary = if (linked) "Linked" else "Not linked") {
        Text(
            when {
                linkedDay != null -> "Counts towards ${linkedDay.label}"
                linked -> "Counts towards a plan day"
                else -> "Not part of the plan"
            },
            style = FitaiTheme.typography.bodySm,
            color = FitaiTheme.colors.textMuted,
        )
        FitaiButton(if (linked) "Change" else "Link to plan", onClick = onChange, variant = ButtonVariant.Secondary, size = ButtonSize.Sm)
    }
}

/**
 * "MAF test" on a run (MafTestTagSection, as a row): tag it to track pace at
 * the same heart rate over time; once tagged, correct or remove it.
 */
@Composable
fun MafTagRow(tag: MafTag, saving: Boolean, onOpenForm: () -> Unit, onRemove: () -> Unit) {
    val colors = FitaiTheme.colors
    val hint = "Track your pace at the same heart rate over time.".takeUnless { tag.tagged }
    SettingDetailRow("MAF test", LucideIcons.Activity, hint) {
        if (tag.tagged) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(LucideIcons.CircleCheck, contentDescription = null, tint = colors.success, modifier = Modifier.size(ROW_ICON))
                Text(
                    "Tracked",
                    style = FitaiTheme.typography.caption,
                    color = colors.textMuted,
                    modifier = Modifier.padding(start = Spacing.Xs).semantics { contentDescription = "Tracked in your MAF trend" },
                )
                IconButton(onClick = onOpenForm, enabled = !saving) {
                    Icon(LucideIcons.Pencil, contentDescription = "Edit MAF test", tint = colors.text, modifier = Modifier.size(ROW_ICON))
                }
                IconButton(onClick = onRemove, enabled = !saving) {
                    Icon(LucideIcons.Trash, contentDescription = "Remove MAF test", tint = colors.text, modifier = Modifier.size(ROW_ICON))
                }
            }
        } else {
            FitaiButton(
                "Tag",
                onClick = onOpenForm,
                variant = ButtonVariant.Secondary,
                size = ButtonSize.Sm,
                enabled = !saving,
                loading = saving,
                leadingIcon = LucideIcons.Activity,
            )
        }
    }
}

@Composable
private fun CountsAsTrainingRow(counts: Boolean, onChange: (Boolean) -> Unit) {
    val haptics = LocalHapticFeedback.current
    SettingDetailRow("Counts as training", LucideIcons.ListChecks, "Off for walks and easy days. Calories and load still count.") {
        Switch(
            checked = counts,
            onCheckedChange = { on ->
                haptics.performHapticFeedback(if (on) HapticFeedbackType.ToggleOn else HapticFeedbackType.ToggleOff)
                onChange(on)
            },
            modifier = Modifier.semantics { contentDescription = "Counts as training" },
            colors = SwitchDefaults.colors(checkedTrackColor = FitaiTheme.colors.primary, checkedThumbColor = FitaiTheme.colors.onPrimary),
        )
    }
}

private val ROW_ICON = 16.dp

/** Wide enough for "07:30" or four digits, beside its row's name. */
private val SHORT_FIELD = 104.dp
private const val MAX_DURATION_DIGITS = 4

/** The web's three-row notes box. */
private const val NOTES_LINES = 3

/** How long typing rests before it is saved. */
private const val SAVE_PAUSE_MS = 600L
