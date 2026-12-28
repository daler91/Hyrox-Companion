package com.fitai.coach.ui.workout

import com.fitai.coach.core.api.generated.TimelineEntry
import com.fitai.coach.core.api.generated.WorkoutLogDetail
import com.fitai.coach.core.data.CombinedWorkout

/** Where a combined field's text comes from (FieldSource). */
enum class FieldPick(val label: String) {
    First("This workout"),
    Second("The other"),
    Both("Combine both"),
    Custom("Custom"),
}

/** One field's choice; [custom] is the text typed for [FieldPick.Custom]. */
data class FieldChoice(val pick: FieldPick = FieldPick.Both, val custom: String = "") {
    /** The field's text from the two workouts' (getFieldValue): both joined by [separator], blanks left out. */
    fun text(first: String?, second: String?, separator: String): String = when (pick) {
        FieldPick.First -> first.orEmpty()
        FieldPick.Second -> second.orEmpty()
        FieldPick.Both -> listOfNotNull(first, second).filter { it.isNotEmpty() }.joinToString(separator)
        FieldPick.Custom -> custom
    }
}

/** What the two workouts are to each other, which decides whether they add up (CombineKind). */
enum class CombineKind(val label: String, val hint: String) {
    Parts("Two parts of one workout", "Time and calories add up, and the sets of both are kept."),
    SameSession("The same session, recorded twice", "Time and calories count once, and the sets you logged are kept."),
}

/** What the athlete chose for the combined workout (CombineWorkoutsDialog); null where they haven't, for [filledFor] to fill in. */
data class CombineDraft(
    val kind: CombineKind? = null,
    val title: FieldChoice? = null,
    val description: FieldChoice? = null,
    val notes: FieldChoice? = null,
)

/** A [CombineDraft] with every field chosen; [kind] stays null while the athlete still has to say. */
data class FilledCombine(val kind: CombineKind?, val title: FieldChoice, val description: FieldChoice, val notes: FieldChoice)

const val TITLE_SEPARATOR = " + "
const val DESCRIPTION_SEPARATOR = "\n---\n"
const val NOTES_SEPARATOR = "\n\n"

/** A log a device sync created, as opposed to one the athlete logged. */
private fun isImport(source: String?): Boolean = source != null && source != "manual"

/**
 * [this] with what the athlete hasn't chosen filled in (initialKind,
 * defaultSource): the text of both, or for one session the athlete's own,
 * where they wrote any. No kind once an import is involved: a run typed in and
 * recorded is one session, a recorded run and a typed lift are two.
 */
fun CombineDraft.filledFor(first: WorkoutLogDetail, second: TimelineEntry): FilledCombine {
    val imported = isImport(first.source) || isImport(second.source)
    val answer = kind ?: CombineKind.Parts.takeUnless { imported }
    fun start(firstText: String, secondText: String): FieldChoice {
        val own = if (secondIsTheirs(first, second)) FieldPick.Second else FieldPick.First
        val ownText = if (own == FieldPick.First) firstText else secondText
        return FieldChoice(if (answer == CombineKind.SameSession && ownText.isNotEmpty()) own else FieldPick.Both)
    }
    return FilledCombine(
        kind = answer,
        title = title ?: start(first.focus, second.focus),
        description = description ?: start(first.mainWorkout, second.mainWorkout),
        notes = notes ?: FieldChoice(),
    )
}

/** Only the second is the athlete's own log; the first is an import. */
private fun secondIsTheirs(first: WorkoutLogDetail, second: TimelineEntry) = isImport(first.source) && !isImport(second.source)

/** The combined workout: [first]'s day, the chosen text, and the time and calories of [CombineDraft.kind]. */
fun combinedWorkout(first: WorkoutLogDetail, second: TimelineEntry, draft: CombineDraft): CombinedWorkout {
    val filled = draft.filledFor(first, second)
    return CombinedWorkout(
        date = first.date,
        focus = filled.title.text(first.focus, second.focus, TITLE_SEPARATOR),
        mainWorkout = filled.description.text(first.mainWorkout, second.mainWorkout, DESCRIPTION_SEPARATOR),
        duration = combinedAmount(first, second, filled.kind, first.duration, second.duration),
        calories = combinedAmount(first, second, filled.kind, first.calories, second.calories),
        notes = filled.notes.text(first.notes, second.notes, NOTES_SEPARATOR).ifEmpty { null },
        sameSession = filled.kind == CombineKind.SameSession,
    )
}

/** The combined time and calories (CombinedResultSummary); null when neither has any, or [CombineDraft.kind] is still open. */
fun combinedTotals(first: WorkoutLogDetail, second: TimelineEntry, draft: CombineDraft): String? {
    if (draft.filledFor(first, second).kind == null) return null
    val combined = combinedWorkout(first, second, draft)
    return listOfNotNull(
        combined.duration?.let { "$it min" },
        combined.calories?.let { "$it kcal" },
    ).joinToString(" · ").ifEmpty { null }
}

/** Added up for two parts; for one session the athlete's own figure, or the other's where they left it empty. */
private fun combinedAmount(first: WorkoutLogDetail, second: TimelineEntry, kind: CombineKind?, a: Int?, b: Int?): Int? {
    if (kind != CombineKind.SameSession) return ((a ?: 0) + (b ?: 0)).takeIf { it > 0 }
    val inOrder = if (secondIsTheirs(first, second)) listOf(b, a) else listOf(a, b)
    return inOrder.firstOrNull { it != null && it > 0 }
}

/**
 * The other logged workouts on [workout]'s day, the ones it can be combined
 * with: only logged workouts can be, as the server deletes the sources by id.
 */
fun combineCandidates(entries: List<TimelineEntry>, workout: WorkoutLogDetail): List<TimelineEntry> = entries
    .filter { it.date == workout.date && it.workoutLogId != null && it.workoutLogId != workout.id }
    .distinctBy { it.workoutLogId }
