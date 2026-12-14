package com.fitai.coach.ui.timeline

import com.fitai.coach.core.api.generated.PlanDayRecoveryImpact
import com.fitai.coach.core.api.generated.PlanDayRecoveryPreview
import com.fitai.coach.core.api.generated.PlanDayRecoveryTarget
import com.fitai.coach.core.api.generated.TimelineEntry
import com.fitai.coach.core.data.RecoveryAction
import com.fitai.coach.core.dates.dayDiff
import com.fitai.coach.core.dates.weekdayName
import com.fitai.coach.core.js.jsRound
import com.fitai.coach.ui.format.dayMonth
import com.fitai.coach.ui.format.shortWeekday

/*
 * The wording of the missed-session prompt and its recovery sheet
 * (MissedRecoveryPrompt.tsx, MissedRecoveryDialog.tsx, recoveryFormat.ts).
 * Pure, so the numbers the athlete reads can be tested without drawing anything.
 */

/** Letting a session go reads the same on the card's button, the sheet's option and its confirm button. */
private const val LET_IT_GO = "Let it go"

/** A way forward for a missed session, as the card's buttons and the sheet's options name it. */
enum class RecoveryOption(val promptLabel: String, val title: String) {
    Fold("Fold into another day", "Fold it into another day"),
    Shorten("Shorten it", "Shorten it"),
    LetGo(LET_IT_GO, LET_IT_GO),
}

/** The card's question about a missed session (promptCopy). */
fun recoveryPrompt(entry: TimelineEntry): String = when {
    entry.recovery == TimelineEntry.Recovery.Folded || entry.recovery == TimelineEntry.Recovery.Shortened ->
        "Missed again after it was moved. What now?"
    entry.priority == TimelineEntry.Priority.Key -> "A key session — worth fitting back in."
    entry.priority == TimelineEntry.Priority.Optional -> "An optional session — fine to let this one go."
    else -> "Fit it back in, or let it go?"
}

/** The card's buttons, likeliest first: an optional session leads with letting it go (promptActions). */
fun recoveryPromptOptions(entry: TimelineEntry): List<RecoveryOption> = if (entry.priority == TimelineEntry.Priority.Optional) {
    listOf(RecoveryOption.LetGo, RecoveryOption.Fold, RecoveryOption.Shorten)
} else {
    listOf(RecoveryOption.Fold, RecoveryOption.Shorten, RecoveryOption.LetGo)
}

/** Outlined: the lead button, and both ways back in for a session that matters (isEmphasised). */
fun isEmphasised(entry: TimelineEntry, option: RecoveryOption, index: Int): Boolean =
    index == 0 || (entry.priority != TimelineEntry.Priority.Optional && option != RecoveryOption.LetGo)

/** A session's length as the recovery copy reads it: "45 min", "1h", "1h 35m" (formatSessionLength). */
fun formatSessionLength(minutes: Double): String {
    val rounded = jsRound(minutes).toLong()
    val hours = rounded / MINUTES_PER_HOUR
    val rest = rounded % MINUTES_PER_HOUR
    return when {
        rounded < MINUTES_PER_HOUR -> "$rounded min"
        rest == 0L -> "${hours}h"
        else -> "${hours}h ${rest}m"
    }
}

private const val MINUTES_PER_HOUR = 60
private const val TODAY_CHIP = "Today"
private const val TOMORROW_CHIP = "Tomorrow"
private const val DAYS_PER_WEEK = 7
private const val PERCENT = 100

/** "Today", "Tomorrow", else "Thu 25 Sep", against the athlete's own [today] (formatDayChip). */
fun formatDayChip(date: String, today: String): String = when (dayDiff(today, date)) {
    0 -> TODAY_CHIP
    1 -> TOMORROW_CHIP
    else -> "${shortWeekday(date)} ${dayMonth(date)}"
}

/** "Tuesday 22 Sep", for the sheet's subtitle (formatLongDay). */
fun formatLongDay(date: String): String = "${weekdayName(date)} ${dayMonth(date)}"

/** "This week", "Last week", "Next week", or "Week of 29 Sep" (formatWeekLabel). */
fun formatWeekLabel(weekStart: String, today: String): String {
    val days = dayDiff(weekStart, today)
    return when {
        days == null -> "Week of ${dayMonth(weekStart)}"
        days in 0 until DAYS_PER_WEEK -> "This week"
        days in DAYS_PER_WEEK until 2 * DAYS_PER_WEEK -> "Last week"
        days in -DAYS_PER_WEEK until 0 -> "Next week"
        else -> "Week of ${dayMonth(weekStart)}"
    }
}

/** Whether [date] falls in the Monday-to-Sunday week that starts [weekStart]. */
fun weekContains(weekStart: String, date: String): Boolean = dayDiff(weekStart, date)?.let { it in 0 until DAYS_PER_WEEK } == true

/** "+12%", "−24%" (a real minus sign), "new load" from nothing, or "unchanged" (formatLoadChange). */
fun formatLoadChange(loadBefore: Double, loadAfter: Double): String {
    if (loadBefore <= 0) return if (loadAfter > 0) "new load" else "unchanged"
    val percent = jsRound((loadAfter - loadBefore) / loadBefore * PERCENT).toLong()
    return when {
        percent == 0L -> "unchanged"
        percent > 0 -> "+$percent%"
        else -> "−${-percent}%"
    }
}

/** "Key session", "Supporting session", "Optional session"; null for a tier this build doesn't know. */
fun priorityLabel(priority: TimelineEntry.Priority?): String? = when (priority) {
    TimelineEntry.Priority.Key -> "Key session"
    TimelineEntry.Priority.Supporting -> "Supporting session"
    TimelineEntry.Priority.Optional -> "Optional session"
    else -> null
}

/** The sheet's subtitle: "Friday 4 Dec · Supporting session". */
fun recoverySubtitle(entry: TimelineEntry): String =
    listOfNotNull(formatLongDay(entry.date), priorityLabel(entry.priority)).joinToString(" · ")

/** What is already on a candidate day, in a few words (describeDay). */
fun describeDay(sessions: List<PlanDayRecoveryTarget.SessionsItem>): String {
    val first = sessions.singleOrNull()
    return when {
        sessions.isEmpty() -> "Free"
        first == null -> "${sessions.size} sessions"
        first.status == PlanDayRecoveryTarget.SessionsItem.Status.Completed -> "${first.focus} (done)"
        else -> first.focus
    }
}

/** How much of the missed session an option keeps, for the impact panel (describeKept). */
fun describeKept(keptFraction: Double, keptMinutes: Double, fullMinutes: Double): String = when {
    keptFraction >= 1 -> "Keeps all of it (${formatSessionLength(keptMinutes)})"
    keptFraction <= 0 -> "Drops it (${formatSessionLength(fullMinutes)})"
    else -> "Keeps about ${percentOf(keptFraction)}% (${formatSessionLength(keptMinutes)} of ${formatSessionLength(fullMinutes)})"
}

private fun percentOf(fraction: Double): Long = jsRound(fraction * PERCENT).toLong()

/** A week's line in the impact panel: "2h 6m → 3h 6m · load +48%". */
fun weekChange(week: PlanDayRecoveryImpact.WeeksItem): String {
    val minutes = "${formatSessionLength(week.minutesBefore)} → ${formatSessionLength(week.minutesAfter)}"
    return "$minutes · load ${formatLoadChange(week.loadBefore, week.loadAfter)}"
}

/** The days an option can move the session to: folding and shortening offer the same shape of choice. */
data class RecoveryMove(
    val available: Boolean,
    val unavailableReason: String?,
    val suggestedDate: String?,
    val targets: List<PlanDayRecoveryTarget>,
)

/** Where [option] can move the session; null for letting it go, which moves nothing (moveOptionFor). */
fun moveFor(preview: PlanDayRecoveryPreview, option: RecoveryOption): RecoveryMove? = when (option) {
    RecoveryOption.Fold -> preview.fold.let { RecoveryMove(it.available, it.unavailableReason, it.suggestedDate, it.targets) }
    RecoveryOption.Shorten -> preview.shorten.let { RecoveryMove(it.available, it.unavailableReason, it.suggestedDate, it.targets) }
    RecoveryOption.LetGo -> null
}

/** The option the server recommends. */
fun recommendedOption(preview: PlanDayRecoveryPreview): RecoveryOption = when (preview.recommendation.action) {
    PlanDayRecoveryPreview.Recommendation.Action.Shorten -> RecoveryOption.Shorten
    PlanDayRecoveryPreview.Recommendation.Action.LetGo -> RecoveryOption.LetGo
    else -> RecoveryOption.Fold
}

/** The option the sheet opens on: the one tapped on the card when it can be done, else the recommendation. */
fun startingOption(preview: PlanDayRecoveryPreview, tapped: RecoveryOption?): RecoveryOption =
    tapped?.takeIf { moveFor(preview, it)?.available != false } ?: recommendedOption(preview)

/** The day an option opens on: the recommended one when it is the recommended option, else its own best day (startingDate). */
fun startingDate(preview: PlanDayRecoveryPreview, option: RecoveryOption): String? =
    preview.recommendation.targetDate?.takeIf { recommendedOption(preview) == option } ?: moveFor(preview, option)?.suggestedDate

/** What an option says it does, under its title (OPTIONS[].describe). */
fun describeOption(preview: PlanDayRecoveryPreview, option: RecoveryOption): String = when (option) {
    RecoveryOption.Fold -> "Do the whole session (${formatSessionLength(preview.session.durationMin)}) on another day."
    RecoveryOption.Shorten ->
        "Do about ${percentOf(preview.shorten.keptFraction)}% of it (${formatSessionLength(preview.shorten.durationMin)}) on another day."
    RecoveryOption.LetGo -> "Leave it missed. No session moves to make up for it."
}

/** What shortening changes, on one line: "Run: 60 min → 36 min · Sets: 5 → 3"; null with nothing to list. */
fun shortenChanges(preview: PlanDayRecoveryPreview): String? =
    preview.shorten.changes.takeIf { it.isNotEmpty() }?.joinToString(" · ") { "${it.label}: ${it.from} → ${it.to}" }

/** The confirm button: "Let it go", "Choose a day", "Fold into today", "Shorten and move to Thu 25 Sep" (confirmLabel). */
fun confirmLabel(option: RecoveryOption, date: String?, today: String): String {
    val day = date?.let { formatDayChip(it, today) }
    return when {
        option == RecoveryOption.LetGo -> LET_IT_GO
        day == null -> "Choose a day"
        else -> moveLabel(option, day)
    }
}

/** "Fold into today", "Shorten and move to Thu 25 Sep": a relative day reads in lower case mid-sentence. */
private fun moveLabel(option: RecoveryOption, dayChip: String): String {
    val day = if (dayChip == TODAY_CHIP || dayChip == TOMORROW_CHIP) dayChip.lowercase() else dayChip
    return if (option == RecoveryOption.Fold) "Fold into $day" else "Shorten and move to $day"
}

/** What confirming does; null while a move still has no day picked. */
fun recoveryAction(option: RecoveryOption, date: String?): RecoveryAction? = when (option) {
    RecoveryOption.LetGo -> RecoveryAction.LetGo
    RecoveryOption.Fold -> date?.let { RecoveryAction.Fold(it) }
    RecoveryOption.Shorten -> date?.let { RecoveryAction.Shorten(it) }
}

/** How many of a day's notes are warnings: the triangle on its cell in "Which day?". */
fun cautions(target: PlanDayRecoveryTarget): Int = target.impact.notes.count { it.tone == PlanDayRecoveryImpact.NotesItem.Tone.Warning }

/** "1 caution", "2 cautions". */
fun cautionsLabel(count: Int): String = "$count caution${if (count == 1) "" else "s"}"
