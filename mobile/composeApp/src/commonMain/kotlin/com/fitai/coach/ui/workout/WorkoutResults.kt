package com.fitai.coach.ui.workout

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.fitai.coach.core.api.generated.ExerciseSetRow
import com.fitai.coach.core.exercises.NextTarget
import com.fitai.coach.core.exercises.generated.EXERCISE_DEFINITIONS
import com.fitai.coach.ui.components.BadgeTone
import com.fitai.coach.ui.components.ButtonSize
import com.fitai.coach.ui.components.ButtonVariant
import com.fitai.coach.ui.components.DetailSection
import com.fitai.coach.ui.components.DetailSummary
import com.fitai.coach.ui.components.FitaiBadge
import com.fitai.coach.ui.components.FitaiButton
import com.fitai.coach.ui.format.formatNumber
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Sizes
import com.fitai.coach.ui.theme.Spacing
import com.fitai.coach.ui.theme.categoryChipColors

/** What the results card's rows can do to the workout's exercises and sets. */
interface ResultsActions {
    fun addExercise()

    fun editSet(set: ExerciseSetRow)

    /** Adds a set after an exercise's last. */
    fun addSet(sets: List<ExerciseSetRow>)

    fun useLast(group: ExerciseGroup, history: ExerciseHistory)

    fun useNext(group: ExerciseGroup, target: NextTarget)

    fun changeExercise(group: ExerciseGroup)

    fun deleteExercise(group: ExerciseGroup)

    /** Moves the exercise at an index by an offset (-1 up, 1 down). */
    fun move(index: Int, offset: Int)
}

/** What the card shows besides the exercises themselves. */
data class ResultsState(
    val groups: List<ExerciseGroup>,
    val histories: Map<String, ExerciseHistory>,
    /** "from Strava", "from coach text"; null when there's nothing to say. */
    val source: String?,
    val busy: Boolean,
    val showsPlannedDiffs: Boolean,
)

/**
 * "Results" (ReviewActualsSection): the exercises as one-line rows that open
 * into their sets, a way to add one, and under them the written session and
 * its structure, folded away once there are rows. [tools] is what that fold
 * holds.
 */
@Composable
fun ResultsCard(state: ResultsState, actions: ResultsActions, tools: @Composable ColumnScope.() -> Unit) {
    val colors = FitaiTheme.colors
    DetailSection("Results", LucideIcons.Dumbbell, action = state.source?.let { { DetailSummary(it) } }) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("EXERCISES", style = FitaiTheme.typography.label, color = colors.textMuted, modifier = Modifier.weight(1f))
            FitaiButton(
                "Add",
                onClick = actions::addExercise,
                variant = ButtonVariant.Ghost,
                size = ButtonSize.Sm,
                enabled = !state.busy,
                leadingIcon = LucideIcons.Plus,
            )
        }
        if (state.groups.isNotEmpty()) {
            Column(Modifier.fillMaxWidth().clip(Radius.Md).border(1.dp, colors.border, Radius.Md)) {
                state.groups.forEachIndexed { index, group ->
                    if (index > 0) HorizontalDivider(color = colors.border)
                    ExerciseRow(
                        group = group,
                        history = state.histories[group.exerciseName].takeIf { group.exerciseName != CUSTOM_EXERCISE },
                        state = state,
                        actions = actions,
                        move = GroupMove(
                            up = if (index > 0) ({ actions.move(index, -1) }) else null,
                            down = if (index < state.groups.lastIndex) ({ actions.move(index, 1) }) else null,
                        ),
                    )
                }
            }
        } else {
            Text("No structured sets for this workout.", style = FitaiTheme.typography.bodySm, color = colors.textMuted)
        }
        FitaiButton(
            "Add exercise",
            onClick = actions::addExercise,
            variant = ButtonVariant.Secondary,
            enabled = !state.busy,
            leadingIcon = LucideIcons.Plus,
            modifier = Modifier.fillMaxWidth(),
        )
        // With no rows yet the description is how the workout gets filled in, so it starts open.
        EditingTools(openWhileEmpty = state.groups.isEmpty(), content = tools)
    }
}

/** "Description & structure" (ResultsEditingTools): one quiet line that opens the written session and its blocks. */
@Composable
private fun EditingTools(openWhileEmpty: Boolean, content: @Composable ColumnScope.() -> Unit) {
    var open by rememberSaveable { mutableStateOf(openWhileEmpty) }
    // Losing every row opens it again; rows arriving leave it as the athlete has it.
    var wasEmpty by rememberSaveable { mutableStateOf(openWhileEmpty) }
    if (openWhileEmpty != wasEmpty) {
        wasEmpty = openWhileEmpty
        if (openWhileEmpty) open = true
    }
    val colors = FitaiTheme.colors
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Md)) {
        Row(
            Modifier
                .heightIn(min = Sizes.TouchTarget)
                .clickable(role = Role.Button) { open = !open }
                .semantics { stateDescription = if (open) "expanded" else "collapsed" },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Spacing.Xs),
        ) {
            Icon(
                LucideIcons.ChevronRight,
                contentDescription = null,
                tint = colors.textMuted,
                modifier = Modifier.size(TOOL_ICON).rotate(if (open) QUARTER_TURN else 0f),
            )
            Text(
                "Description & structure",
                style = FitaiTheme.typography.caption.copy(fontWeight = FontWeight.Medium),
                color = colors.textMuted,
            )
        }
        if (open) content()
    }
}

/**
 * One exercise (ExerciseRows): closed, its name over what was done, last
 * time and the next target; open, the same with the fills beside them and
 * its sets to edit.
 */
@Composable
private fun ExerciseRow(group: ExerciseGroup, history: ExerciseHistory?, state: ResultsState, actions: ResultsActions, move: GroupMove) {
    var open by rememberSaveable(group.key) { mutableStateOf(false) }
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Column(Modifier.fillMaxWidth().padding(bottom = Spacing.Sm)) {
        Row(Modifier.padding(start = Spacing.Md), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(CATEGORY_DOT).background(categoryChipColors(group.sets.firstOrNull()?.category, colors).content, CircleShape))
            Text(
                group.label,
                style = type.bodySm.copy(fontWeight = FontWeight.Medium),
                color = colors.text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).padding(start = Spacing.Sm),
            )
            IconButton(onClick = { open = !open }) {
                Icon(
                    LucideIcons.ChevronDown,
                    contentDescription = "${if (open) "Collapse" else "Expand"} ${group.label}",
                    tint = colors.textMuted,
                    modifier = Modifier.size(ROW_ICON).rotate(if (open) HALF_TURN else 0f),
                )
            }
            ExerciseMenu(group.label, state.busy, move, actions, group)
        }
        Column(Modifier.padding(horizontal = Spacing.Md), verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
            // Under the name, clear of the dot beside it.
            if (!open) {
                Text(groupSummary(group), style = type.bodySm, color = colors.textMuted, modifier = Modifier.padding(start = NAME_INDENT))
            }
            if (state.showsPlannedDiffs) plannedDiffSummary(group.sets)?.let { Text(it, style = type.caption, color = colors.textMuted) }
            history?.let { HistoryLines(group, it, fillable = open && group.sets.isNotEmpty(), actions) }
        }
        if (open) {
            HorizontalDivider(Modifier.padding(top = Spacing.Sm), color = colors.border)
            SetTable(group, state.busy, actions)
        }
    }
}

/** "Last time: …" and, where the maths has footing, "Next: … [+2.5 kg]"; each with its fill while the row is open. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HistoryLines(group: ExerciseGroup, history: ExerciseHistory, fillable: Boolean, actions: ResultsActions) {
    if (history.lastSets.isEmpty()) return
    HistoryLine(LucideIcons.History, "Last time: ${lastTimeLine(group.exerciseName, history.lastSets)}") {
        if (fillable) FillButton("Use last") { actions.useLast(group, history) }
    }
    history.next?.let { next ->
        HistoryLine(LucideIcons.TrendingUp, "Next: ${nextTargetLine(next, history.weightUnit)}") {
            val tone = if (nextTargetEases(next)) BadgeTone.Neutral else BadgeTone.Accent
            FitaiBadge(nextTargetReason(next, history.weightUnit), tone = tone)
            if (fillable) FillButton("Use next") { actions.useNext(group, next) }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HistoryLine(icon: ImageVector, text: String, trailing: @Composable () -> Unit) {
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
        verticalArrangement = Arrangement.spacedBy(Spacing.Xs),
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            Icon(icon, contentDescription = null, tint = FitaiTheme.colors.textMuted, modifier = Modifier.size(HISTORY_ICON))
            Text(text, style = FitaiTheme.typography.caption, color = FitaiTheme.colors.textMuted)
        }
        trailing()
    }
}

@Composable
private fun FillButton(label: String, onClick: () -> Unit) {
    FitaiButton(label, onClick = onClick, variant = ButtonVariant.Ghost, size = ButtonSize.Sm)
}

/**
 * The exercise's sets as the web's table: a number, then a cell for each
 * value the exercise logs. A row opens that set's editor; its note shows under it.
 */
@Composable
private fun SetTable(group: ExerciseGroup, busy: Boolean, actions: ResultsActions) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val columns = setColumns(group)
    Column(Modifier.padding(horizontal = Spacing.Md, vertical = Spacing.Sm), verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            Text("#", style = type.label, color = colors.textMuted, textAlign = TextAlign.Center, modifier = Modifier.width(SET_NUMBER))
            columns.forEach { column ->
                Text(column.heading(group).uppercase(), style = type.label, color = colors.textMuted, modifier = Modifier.weight(1f))
            }
        }
        group.sets.forEach { set ->
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(Radius.Md)
                    .clickable(role = Role.Button, onClickLabel = "edit set ${set.setNumber}") { actions.editSet(set) },
                verticalArrangement = Arrangement.spacedBy(Spacing.Xs),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                    Text(
                        "${set.setNumber}",
                        style = type.bodySm,
                        color = colors.textMuted,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.width(SET_NUMBER).semantics { contentDescription = "Set ${set.setNumber}" },
                    )
                    columns.forEach { SetCell(it.value(set), Modifier.weight(1f)) }
                }
                set.notes?.takeIf { it.isNotBlank() }?.let {
                    Row(Modifier.padding(start = SET_NUMBER + Spacing.Sm), horizontalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
                        Icon(
                            LucideIcons.MessageSquarePlus,
                            contentDescription = null,
                            tint = colors.textMuted,
                            modifier = Modifier.size(HISTORY_ICON),
                        )
                        Text(it, style = type.caption, color = colors.textMuted)
                    }
                }
            }
        }
        FitaiButton(
            "Add set",
            onClick = { actions.addSet(group.sets) },
            variant = ButtonVariant.Secondary,
            size = ButtonSize.Sm,
            enabled = !busy,
            leadingIcon = LucideIcons.Plus,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

/** One value of a set in its bordered cell, as the web's inputs sit; a dash where nothing was logged. */
@Composable
private fun SetCell(value: String?, modifier: Modifier) {
    val colors = FitaiTheme.colors
    Box(
        modifier.heightIn(min = SET_CELL).border(1.dp, colors.borderStrong, Radius.Md).padding(horizontal = Spacing.Sm),
        contentAlignment = Alignment.Center,
    ) {
        val color = if (value == null) colors.textMuted else colors.text
        Text(value ?: "—", style = FitaiTheme.typography.bodySm, color = color, maxLines = 1)
    }
}

/** A value an exercise's sets carry, as a column of the table. */
enum class SetColumn(private val field: String) {
    Reps("reps"),
    Weight("weight"),
    Distance("distance"),
    Time("time"),
    ;

    /** "Reps", "Weight (lb)", "Distance (m)", "Time (min)": the unit is the sets' own. */
    fun heading(group: ExerciseGroup): String = when (this) {
        Reps -> "Reps"
        Weight -> "Weight (${loadUnit(group.sets.firstNotNullOfOrNull { it.weightUnit })})"
        Distance -> "Distance (${if (group.sets.any { it.distanceUnit == "ft" }) "ft" else "m"})"
        Time -> "Time (min)"
    }

    fun value(set: ExerciseSetRow): String? = when (this) {
        Reps -> set.reps?.toString()
        Weight -> set.weight?.let(::formatNumber)
        Distance -> set.distance?.let(::formatNumber)
        Time -> set.time?.let(::formatNumber)
    }

    /** Whether [group] shows this column: the exercise logs it, or one of its sets has a value for it anyway. */
    fun shownFor(group: ExerciseGroup): Boolean {
        val logged = EXERCISE_DEFINITIONS[group.exerciseName]?.fields
        return logged == null || field in logged || group.sets.any { value(it) != null }
    }
}

/** The columns [group]'s table has, in the web's order. */
fun setColumns(group: ExerciseGroup): List<SetColumn> = SetColumn.entries.filter { it.shownFor(group) }

/** The row's menu (the web's "Row actions"): swap the exercise, move it, or delete it with its sets. */
@Composable
private fun ExerciseMenu(label: String, busy: Boolean, move: GroupMove, actions: ResultsActions, group: ExerciseGroup) {
    var open by remember { mutableStateOf(false) }
    val colors = FitaiTheme.colors
    fun pick(action: () -> Unit) {
        open = false
        action()
    }
    Box {
        IconButton(onClick = { open = true }, enabled = !busy) {
            Icon(
                LucideIcons.MoreVertical,
                contentDescription = "options for $label",
                tint = colors.textMuted,
                modifier = Modifier.size(ROW_ICON),
            )
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, shape = Radius.Md, containerColor = colors.card) {
            MenuRow("Change exercise", LucideIcons.Repeat, colors.text) { pick { actions.changeExercise(group) } }
            move.up?.let { up -> MenuRow("Move up", LucideIcons.ArrowUp, colors.text) { pick(up) } }
            move.down?.let { down -> MenuRow("Move down", LucideIcons.ArrowDown, colors.text) { pick(down) } }
            HorizontalDivider(color = colors.border)
            MenuRow("Delete", LucideIcons.Trash, colors.danger) { pick { actions.deleteExercise(group) } }
        }
    }
}

@Composable
private fun MenuRow(label: String, icon: ImageVector, color: Color, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(label, style = FitaiTheme.typography.bodySm, color = color) },
        onClick = onClick,
        leadingIcon = { Icon(icon, contentDescription = null, tint = color, modifier = Modifier.size(ROW_ICON)) },
    )
}

private val CATEGORY_DOT = 8.dp

/** The dot and the gap after it: where an exercise's name starts. */
private val NAME_INDENT = 16.dp
private val ROW_ICON = 16.dp
private val HISTORY_ICON = 12.dp
private val TOOL_ICON = 14.dp
private val SET_NUMBER = 24.dp
private val SET_CELL = 40.dp
private const val HALF_TURN = 180f
private const val QUARTER_TURN = 90f
