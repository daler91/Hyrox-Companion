package com.fitai.coach.ui.workout

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.fitai.coach.core.api.generated.ExerciseSetRow
import com.fitai.coach.core.api.generated.SessionGrade
import com.fitai.coach.core.api.generated.WorkoutLogDetail
import com.fitai.coach.core.data.Meal
import com.fitai.coach.core.exercises.NextTarget
import com.fitai.coach.ui.coach.CoachThread
import com.fitai.coach.ui.components.BadgeTone
import com.fitai.coach.ui.components.ButtonSize
import com.fitai.coach.ui.components.ButtonVariant
import com.fitai.coach.ui.components.ErrorState
import com.fitai.coach.ui.components.FitaiBadge
import com.fitai.coach.ui.components.FitaiButton
import com.fitai.coach.ui.components.FitaiCard
import com.fitai.coach.ui.components.FitaiDialog
import com.fitai.coach.ui.components.FitaiToastHost
import com.fitai.coach.ui.components.LoadingState
import com.fitai.coach.ui.components.TitleRenameField
import com.fitai.coach.ui.format.formatClock
import com.fitai.coach.ui.format.formatSetDistance
import com.fitai.coach.ui.format.formatWeight
import com.fitai.coach.ui.format.weekdayDate
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.media.rememberPhotoPicker
import com.fitai.coach.ui.session.LocalUserSession
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Spacing
import kotlinx.coroutines.launch

/**
 * A logged workout. [onAskCoach] opens its own coach thread; [onDeleted]
 * gets the recycle-bin item once it is deleted, for the shell's undo toast.
 */
@Composable
fun WorkoutDetailScreen(
    workoutId: String,
    onBack: () -> Unit,
    onAskCoach: (CoachThread) -> Unit,
    onDeleted: (recycleBinItemId: String) -> Unit,
    onOpenNutrition: (date: String, meal: Meal?) -> Unit = { _, _ -> },
    onCombined: (workoutId: String) -> Unit = {},
) {
    val session = LocalUserSession.current
    val vm = viewModel(key = "workout-$workoutId") { WorkoutDetailViewModel(session, workoutId) }
    val state by vm.state.collectAsStateWithLifecycle()
    val prefs by session.preferences.preferences.collectAsStateWithLifecycle(null)
    val toasts = remember { SnackbarHostState() }
    LaunchedEffect(vm) { vm.messages.collect { toasts.showSnackbar(it) } }
    // Each time the workout shows, so a recovery meal logged since counts.
    LaunchedEffect(vm) { vm.refreshFuelling() }
    var sheet by remember { mutableStateOf<DetailSheet?>(null) }
    var confirm by remember { mutableStateOf<Confirm?>(null) }
    val scope = rememberCoroutineScope()
    val pickPhoto = rememberPhotoPicker(onPicked = vm::parsePhoto, onError = { scope.launch { toasts.showSnackbar(it) } })
    // Reading text or a photo replaces the sets, so ask first when there are some.
    var replacing by remember { mutableStateOf<(() -> Unit)?>(null) }
    val replaceSets: (read: () -> Unit) -> Unit = { read ->
        if (state.workout?.exerciseSets.isNullOrEmpty()) {
            read()
        } else {
            replacing = read
        }
    }

    Box(Modifier.fillMaxSize()) {
        val workout = state.workout
        when {
            workout != null -> WorkoutContent(
                workout = workout,
                state = state,
                units = DisplayUnits(prefs?.distanceUnit, prefs?.weightUnit),
                actions = object : WorkoutActions {
                    override fun back() = onBack()

                    override fun askCoach() = onAskCoach(CoachThread.of(workout))

                    override fun open(opened: DetailSheet) {
                        sheet = opened
                    }

                    override fun rename(title: String) = vm.rename(title)

                    override fun saveRpe(rpe: Int?) = vm.saveRpe(rpe)

                    override fun saveNotes(notes: String) = vm.saveNotes(notes)

                    override val readsPhotos = pickPhoto != null

                    override fun readText() = replaceSets(vm::parseText)

                    override fun readPhoto() {
                        pickPhoto?.let(replaceSets)
                    }

                    override fun confirm(asked: Confirm) {
                        confirm = asked
                    }
                },
                results = object : ResultsActions {
                    override fun addExercise() {
                        sheet = DetailSheet.AddExercise
                    }

                    override fun editSet(set: ExerciseSetRow) {
                        sheet = DetailSheet.EditSet(set)
                    }

                    override fun addSet(sets: List<ExerciseSetRow>) = vm.addSet(sets)

                    override fun useLast(group: ExerciseGroup, history: ExerciseHistory) = vm.useLast(group.sets, history)

                    override fun useNext(group: ExerciseGroup, target: NextTarget) = vm.useNext(group.sets, target)

                    override fun changeExercise(group: ExerciseGroup) {
                        sheet = DetailSheet.ChangeExercise(group)
                    }

                    override fun deleteExercise(group: ExerciseGroup) {
                        confirm = Confirm.DeleteExercise(group)
                    }

                    override fun move(index: Int, offset: Int) = vm.moveExercise(exerciseGroups(workout.exerciseSets), index, offset)
                },
                details = object : SessionDetailActions {
                    override fun logRecoveryMeal() {
                        state.fuelling?.let { onOpenNutrition(it.date, Meal.PostWorkout) }
                    }

                    override fun saveTimeOfDay(minutes: Int?) = vm.saveTimeOfDay(minutes)

                    override fun saveDuration(minutes: Int?) = vm.saveDuration(minutes)

                    override fun changePlanDay() {
                        sheet = DetailSheet.PlanDay
                    }

                    override fun openMaf() {
                        sheet = DetailSheet.Maf
                    }

                    override fun removeMaf() {
                        confirm = Confirm.RemoveMaf
                    }

                    override fun setCountsAsTraining(counts: Boolean) = vm.setCountsAsTraining(counts)
                },
            )
            state.loadFailed -> ErrorState("Couldn't load this workout", Modifier.fillMaxSize(), onRetry = vm::refresh)
            else -> LoadingState(Modifier.fillMaxSize())
        }
        FitaiToastHost(toasts, Modifier.align(Alignment.BottomCenter))
    }

    val close = { sheet = null }
    when (val open = sheet) {
        is DetailSheet.EditSet -> SetEditorSheet(
            set = open.set,
            onSave = {
                vm.saveSet(open.set.id, it)
                close()
            },
            onDelete = {
                vm.deleteSet(open.set.id)
                close()
            },
            onDismiss = close,
        )
        DetailSheet.PlanDay -> PlanDayPickerSheet(
            options = state.planDayOptions,
            selected = state.workout?.planDayId,
            onPick = {
                vm.linkPlanDay(it)
                close()
            },
            onDismiss = close,
        )
        DetailSheet.Maf -> state.workout?.let { workout ->
            state.maf?.let { tag ->
                val unit = prefs?.distanceUnit
                MafFormSheet(
                    initial = if (tag.tagged) MafForm.forTest(tag.saved, unit) else MafForm.forWorkout(workout, unit),
                    tagged = tag.tagged,
                    distanceUnit = unit,
                    saving = state.mafSaving,
                    onSave = { form -> vm.saveMaf(form, unit) { if (sheet == DetailSheet.Maf) close() } },
                    onDismiss = close,
                )
            }
        }
        is DetailSheet.BlockResult -> BlockResultSheetFor(
            blocks = state.workout?.structureBlocks.orEmpty(),
            blockId = open.blockId,
            saving = state.scoring,
            onScore = { blockId, score -> vm.scoreBlock(blockId, score) { if (sheet == open) close() } },
            onDismiss = close,
        )
        is DetailSheet.ChangeExercise -> ExercisePickerSheet(
            onPick = { name, label ->
                vm.changeExercise(open.group, name, label)
                close()
            },
            onDismiss = close,
            title = "Change exercise",
            description = "Replace ${open.group.label} with another exercise. Your reps, weight, and other set values stay the same.",
            customRow = { "Use \"$it\" as a custom exercise" },
        )
        DetailSheet.Combine -> state.workout?.let { workout ->
            CombineSheet(
                workout = workout,
                candidates = state.combineCandidates,
                busy = state.busy,
                onCombine = { other, draft -> vm.combine(other, draft, onCombined) },
                onDismiss = close,
            )
        }
        DetailSheet.AddExercise -> ExercisePickerSheet(
            onPick = { name, label ->
                vm.addExercise(name, label)
                close()
            },
            onDismiss = close,
        )
        null -> Unit
    }

    when (val asked = confirm) {
        Confirm.Reopen -> FitaiDialog(
            title = "Reopen this workout?",
            text = "The plan day goes back to planned and this logged workout is deleted.",
            confirmLabel = "Reopen",
            onConfirm = {
                confirm = null
                vm.reopen(onBack)
            },
            onDismiss = { confirm = null },
            destructive = true,
        )
        Confirm.RemoveMaf -> FitaiDialog(
            title = "Remove MAF test?",
            text = "This removes the workout from your MAF trend, including its compliance score. You can tag it again later.",
            confirmLabel = "Remove",
            onConfirm = {
                confirm = null
                vm.untagMaf()
            },
            onDismiss = { confirm = null },
            destructive = true,
        )
        is Confirm.DeleteExercise -> FitaiDialog(
            title = "Delete exercise?",
            text = deleteExerciseText(asked.group, "this workout"),
            confirmLabel = "Delete",
            onConfirm = {
                confirm = null
                vm.deleteExercise(asked.group)
            },
            onDismiss = { confirm = null },
            destructive = true,
        )
        Confirm.Delete -> FitaiDialog(
            title = "Delete workout?",
            text = deleteWorkoutText(planLinked = state.workout?.planDayId != null),
            confirmLabel = "Delete",
            onConfirm = {
                confirm = null
                vm.delete(onDeleted)
            },
            onDismiss = { confirm = null },
            destructive = true,
        )
        null -> Unit
    }

    replacing?.let { read ->
        val count = state.workout?.exerciseSets?.size ?: 0
        FitaiDialog(
            title = "Replace the sets?",
            text = "The workout's $count ${if (count == 1) "set is" else "sets are"} replaced with the ones read in. " +
                "Edits you've made to them are lost.",
            confirmLabel = "Replace",
            onConfirm = {
                replacing = null
                read()
            },
            onDismiss = { replacing = null },
            destructive = true,
        )
    }
}

private sealed interface DetailSheet {
    data object PlanDay : DetailSheet

    data object AddExercise : DetailSheet

    data object Maf : DetailSheet

    data object Combine : DetailSheet

    data class ChangeExercise(val group: ExerciseGroup) : DetailSheet

    data class BlockResult(val blockId: String) : DetailSheet

    data class EditSet(val set: ExerciseSetRow) : DetailSheet
}

private sealed interface Confirm {
    data object Reopen : Confirm

    data object Delete : Confirm

    data object RemoveMaf : Confirm

    data class DeleteExercise(val group: ExerciseGroup) : Confirm
}

/** The units the athlete reads distances and weights in. */
private data class DisplayUnits(val distance: String?, val weight: String?)

/** What the workout's own controls do; its results and session details carry theirs. */
private interface WorkoutActions {
    fun back()

    fun askCoach()

    /** Opens a sheet: the plan-day picker, the exercise library, the MAF form, a block's result or combining. */
    fun open(opened: DetailSheet)

    fun rename(title: String)

    fun saveRpe(rpe: Int?)

    fun saveNotes(notes: String)

    /** Whether there's a photo picker to read a photo of the session from. */
    val readsPhotos: Boolean

    /** Reads the workout's text into sets, asking first when it has sets to replace. */
    fun readText()

    /** Picks a photo of the session to read into sets, asking first when it has sets to replace. */
    fun readPhoto()

    /** Asks before reopening the plan day, deleting the workout or taking it out of the MAF trend. */
    fun confirm(asked: Confirm)
}

/**
 * The review sheet's column (ReviewDetailsColumn), read-first: the figures,
 * the verdict on a planned session, the results as rows that open, effort and
 * notes, then everything that only supports the session as one card of rows.
 * Its actions stay pinned under the scroll.
 */
@Composable
private fun WorkoutContent(
    workout: WorkoutLogDetail,
    state: WorkoutDetailState,
    units: DisplayUnits,
    actions: WorkoutActions,
    results: ResultsActions,
    details: SessionDetailActions,
) {
    val groups = exerciseGroups(workout.exerciseSets)
    Column(Modifier.fillMaxSize()) {
        LazyColumn(
            Modifier.weight(1f),
            contentPadding = PaddingValues(Spacing.Lg),
            verticalArrangement = Arrangement.spacedBy(Spacing.Lg),
        ) {
            item(key = "header") { DetailHeader(workout, onBack = actions::back, onRename = actions::rename) }
            item(key = "summary") { SummaryCard(workout, units.distance) }
            state.grade?.let { grade -> item(key = "grade") { GradeCard(grade) } }
            item(key = "results") {
                ResultsCard(
                    ResultsState(groups, state.histories, resultsSource(workout), state.busy, state.showsPlannedDiffs),
                    results,
                ) { EditingToolsBody(workout, state, units, actions) }
            }
            item(key = "effort") { EffortNotesCard(workout, onRpe = actions::saveRpe, onNotes = actions::saveNotes) }
            item(key = "details") { SessionDetailsGroup(workout, state, details) }
        }
        ActionBar(state, actions)
    }
}

/**
 * What "Description & structure" holds: reading the written session (or a
 * photo of it) into sets, the text itself, and its blocks with their results.
 */
@Composable
private fun EditingToolsBody(workout: WorkoutLogDetail, state: WorkoutDetailState, units: DisplayUnits, actions: WorkoutActions) {
    ReadIntoSets(hasText = hasReadableText(workout), hasSets = workout.exerciseSets.isNotEmpty(), state = state, actions = actions)
    Description(workout)
    orderedBlocks(workout.structureBlocks).forEachIndexed { index, block ->
        StructureBlockCard(block, index, units.weight, busy = state.scoring) { actions.open(DetailSheet.BlockResult(block.id)) }
    }
}

/**
 * The review sheet's footer (ReviewActionButtons), pinned under the page so
 * it stays in reach on a long workout: ask the coach, reopen a planned
 * session, combine with another log that day, delete.
 */
@Composable
private fun ActionBar(state: WorkoutDetailState, actions: WorkoutActions) {
    val colors = FitaiTheme.colors
    Column(Modifier.background(colors.background)) {
        HorizontalDivider(color = colors.border)
        Row(
            Modifier.padding(horizontal = Spacing.Lg, vertical = Spacing.Md),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
        ) {
            FitaiButton("Ask coach", onClick = actions::askCoach, leadingIcon = LucideIcons.MessageSquare, modifier = Modifier.weight(1f))
            if (state.planEntry != null) {
                FitaiButton(
                    "Reopen",
                    onClick = { actions.confirm(Confirm.Reopen) },
                    variant = ButtonVariant.Secondary,
                    leadingIcon = LucideIcons.RotateCcw,
                )
            }
            if (state.combineCandidates.isNotEmpty()) {
                IconButton(onClick = { actions.open(DetailSheet.Combine) }, enabled = !state.busy) {
                    ActionIcon(LucideIcons.Merge, "Combine with another workout")
                }
            }
            IconButton(onClick = { actions.confirm(Confirm.Delete) }, enabled = !state.busy) {
                ActionIcon(LucideIcons.Trash, "Delete workout")
            }
        }
    }
}

/** A quiet icon for an icon button, named for a screen reader. */
@Composable
private fun ActionIcon(icon: ImageVector, description: String) {
    Icon(icon, contentDescription = description, tint = FitaiTheme.colors.textMuted, modifier = Modifier.size(ACTION_ICON))
}

/** What deleting says it does (deleteConfirmDescription): a planned session's log goes, its plan day stays. */
internal fun deleteWorkoutText(planLinked: Boolean): String = if (planLinked) {
    "This removes the logged workout from your timeline. The planned session stays on your plan and shows as planned again, " +
        "or missed if its date has passed."
} else {
    "This removes the workout and all of its data from your timeline."
}

/** Reading the workout's text, or a photo of the session, into sets (PrescriptionEditor's parse). */
@Composable
private fun ReadIntoSets(hasText: Boolean, hasSets: Boolean, state: WorkoutDetailState, actions: WorkoutActions) {
    if (!hasText && !actions.readsPhotos) return
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
        if (!hasSets) {
            Text(
                "Read the workout's text, or a photo of it, into sets you can edit.",
                style = FitaiTheme.typography.bodySm,
                color = FitaiTheme.colors.textMuted,
            )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            if (hasText) {
                FitaiButton(
                    "Read the text",
                    onClick = actions::readText,
                    variant = ButtonVariant.Secondary,
                    size = ButtonSize.Sm,
                    enabled = !state.busy,
                    loading = state.parsing,
                    leadingIcon = LucideIcons.Sparkles,
                )
            }
            if (actions.readsPhotos) {
                FitaiButton(
                    "From a photo",
                    onClick = actions::readPhoto,
                    variant = ButtonVariant.Ghost,
                    size = ButtonSize.Sm,
                    enabled = !state.busy,
                    leadingIcon = LucideIcons.Camera,
                )
            }
        }
    }
}

/**
 * The back arrow on a line of its own (where the web's sheet has its handle
 * and close), then the sheet's title: the status, the workout's name and the
 * pencil that renames it in place, over its date.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DetailHeader(workout: WorkoutLogDetail, onBack: () -> Unit, onRename: (String) -> Unit) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    var renaming by rememberSaveable(workout.id) { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
        // The button's own padding is taken back, so the arrow sits on the content's left edge.
        IconButton(onClick = onBack, modifier = Modifier.offset(x = -Spacing.Md)) {
            Icon(LucideIcons.ArrowLeft, contentDescription = "back", tint = colors.text)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (renaming) {
                TitleRenameField(workout.focus, onSave = {
                    renaming = false
                    onRename(it)
                }, onCancel = { renaming = false }, modifier = Modifier.weight(1f))
            } else {
                FlowRow(
                    Modifier.weight(1f),
                    horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
                    verticalArrangement = Arrangement.spacedBy(Spacing.Xs),
                    itemVerticalAlignment = Alignment.CenterVertically,
                ) {
                    FitaiBadge("Completed", tone = BadgeTone.Success, icon = LucideIcons.CircleCheck)
                    if (!workout.countsAsTraining) FitaiBadge("Not counted as training")
                    Text(workout.focus, style = type.h3, color = colors.text, modifier = Modifier.semantics { heading() })
                }
                IconButton(onClick = { renaming = true }) {
                    ActionIcon(LucideIcons.Pencil, "Rename workout")
                }
            }
        }
        Text(
            listOfNotNull(weekdayDate(workout.date), workout.timeOfDayMin?.let(::formatTimeOfDay)).joinToString(" · "),
            style = type.bodySm,
            color = colors.textMuted,
        )
    }
}

/**
 * The session's figures as a grid of tiles over what the recording measured
 * (WorkoutSummaryHeader). Each tile is a label, its figure and its unit, so no
 * number has to be picked out of a sentence. The effort isn't one of them:
 * the picker under the results shows it.
 */
@Composable
private fun SummaryCard(workout: WorkoutLogDetail, distanceUnit: String?) {
    val stats = summaryStats(workout, distanceUnit, includeRpe = false)
    val details = deviceDetails(workout, distanceUnit)
    if (stats.isEmpty() && details.isEmpty()) return
    val colors = FitaiTheme.colors
    FitaiCard(Modifier.fillMaxWidth()) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Lg)) {
            stats.chunked(STAT_COLUMNS).forEach { row ->
                Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Lg)) {
                    row.forEach { StatTile(it, Modifier.weight(1f)) }
                    repeat(STAT_COLUMNS - row.size) { Spacer(Modifier.weight(1f)) }
                }
            }
            stats.firstNotNullOfOrNull { it.status }?.let {
                Text(it.cue, style = FitaiTheme.typography.bodySm, color = colors.textMuted)
            }
            if (details.isNotEmpty()) {
                if (stats.isNotEmpty()) HorizontalDivider(color = colors.border)
                RecordingDetails(recordingSource(workout), details)
            }
        }
    }
}

/** One figure of a summary card: its name, the number and its unit. */
@Composable
internal fun StatTile(stat: SummaryStat, modifier: Modifier) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Column(
        modifier.semantics(mergeDescendants = true) { contentDescription = stat.spoken },
        verticalArrangement = Arrangement.spacedBy(Spacing.Xs),
    ) {
        Text(stat.label.uppercase(), style = type.label, color = colors.textMuted)
        Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
            Text(stat.value, style = type.metricSm, color = colors.text, modifier = Modifier.alignByBaseline())
            stat.unit?.let { Text(it, style = type.bodySm, color = colors.textMuted, modifier = Modifier.alignByBaseline()) }
        }
        stat.status?.let { FitaiBadge(it.label, tone = it.tone) }
    }
}

/** "STRAVA 6:02/km pace · 74 spm cadence": each figure in the text colour, what it measures beside it in the muted one. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RecordingDetails(source: String, details: List<DeviceDetail>) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    FlowRow(horizontalArrangement = Arrangement.spacedBy(Spacing.Md), verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
        Text(source.uppercase(), style = type.label, color = colors.textMuted, modifier = Modifier.alignByBaseline())
        details.forEach { detail ->
            Row(
                Modifier.alignByBaseline().semantics(mergeDescendants = true) {},
                horizontalArrangement = Arrangement.spacedBy(Spacing.Xs),
            ) {
                Text(detail.value, style = type.bodySm, color = colors.text, modifier = Modifier.alignByBaseline())
                Text(detail.label, style = type.bodySm, color = colors.textMuted, modifier = Modifier.alignByBaseline())
            }
        }
    }
}

/** What was written for the session, under "Workout description" (the web's reference text). */
@Composable
private fun Description(workout: WorkoutLogDetail) {
    val text = listOfNotNull(
        (workout.prescribedMainWorkout ?: workout.mainWorkout).takeIf { it.isNotBlank() },
        (workout.prescribedAccessory ?: workout.accessory)?.takeIf { it.isNotBlank() },
    )
    if (text.isEmpty()) return
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
        Text("WORKOUT DESCRIPTION", style = type.label, color = colors.textMuted)
        text.forEach { Text(it, style = type.bodySm, color = colors.text) }
    }
}

/** "Did the session do its job": the verdict, its headline and the evidence (SessionGradeCard). */
@Composable
private fun GradeCard(grade: SessionGrade) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    FitaiCard(Modifier.fillMaxWidth()) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
            FitaiBadge(gradeLabel(grade.intent, grade.verdict), tone = gradeTone(grade.verdict))
            Text(grade.headline, style = type.body, color = colors.text)
            grade.evidence.forEach { Text("• $it", style = type.bodySm, color = colors.textMuted) }
        }
    }
}

/** "10 reps · 80 kg · 400 m · 1:30", from the values a set has. */
fun setSummary(set: ExerciseSetRow): String = buildList {
    set.reps?.let { add("$it reps") }
    set.weight?.let { add(formatWeight(it, set.weightUnit)) }
    set.distance?.let { add(formatSetDistance(it, set.distanceUnit)) }
    set.time?.let { add(formatClock(it)) }
}.ifEmpty { listOf("—") }.joinToString(" · ")

/** Tiles to a row of the summary card. */
private const val STAT_COLUMNS = 2

private val ACTION_ICON = 18.dp
