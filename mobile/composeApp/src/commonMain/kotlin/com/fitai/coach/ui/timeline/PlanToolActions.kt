package com.fitai.coach.ui.timeline

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.fitai.coach.core.api.generated.TimelineEntry
import com.fitai.coach.core.api.generated.TrainingPlan
import com.fitai.coach.core.data.PlanTools
import com.fitai.coach.core.dates.nextPlanStartDate
import com.fitai.coach.ui.components.FitaiBottomSheet
import com.fitai.coach.ui.components.FitaiButton
import com.fitai.coach.ui.components.FitaiDateField
import com.fitai.coach.ui.components.FitaiDialog
import com.fitai.coach.ui.components.FitaiTextField
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.onboarding.weekOneStartNote
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Spacing

/** What the plan tools do (the timeline's view model). */
class PlanToolActions(
    val rename: (planId: String, name: String) -> Unit,
    val setGoal: (planId: String, goal: String) -> Unit,
    val schedule: (planId: String, startDate: String) -> Unit,
    val setArchived: (plan: TrainingPlan, archived: Boolean) -> Unit,
    val delete: (planId: String) -> Unit,
)

/** What the timeline's controls change besides a plan's own tools. */
data class ControlActions(
    val selectPlan: (String?) -> Unit,
    val filter: (TimelineEntry.Status?) -> Unit,
    val newAiPlan: () -> Unit,
    /** Starts picking sessions to delete together, or stops. */
    val toggleSelecting: () -> Unit,
)

/** A tool of the selected plan that opens something: a sheet to fill in, or a question to confirm. */
enum class PlanTool { Rename, Goal, Schedule, Archive, Delete }

/**
 * The selected plan's goal under the controls (PlanGoalRow): the goal, or
 * that none is set, and a pencil; either opens it for editing.
 */
@Composable
fun PlanGoalRow(plan: TrainingPlan, onEdit: () -> Unit) {
    val colors = FitaiTheme.colors
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        Icon(LucideIcons.Target, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(14.dp))
        val goal = plan.goal?.takeIf { it.isNotBlank() }
        Text(
            goal ?: "No plan goal set",
            style = FitaiTheme.typography.bodySm.copy(fontStyle = if (goal == null) FontStyle.Italic else FontStyle.Normal),
            color = colors.textMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .weight(1f)
                .clickable(role = Role.Button, onClickLabel = "Edit plan goal", onClick = onEdit)
                .padding(vertical = Spacing.Xs),
        )
        IconButton(onClick = onEdit) {
            Icon(LucideIcons.Pencil, contentDescription = "Edit plan goal", tint = colors.textMuted, modifier = Modifier.size(14.dp))
        }
    }
}

/**
 * What a plan tool opens. Rename, goal and reschedule each open a sheet;
 * archive, restore and delete ask first.
 */
@Composable
fun PlanToolDialogs(plan: TrainingPlan, tool: PlanTool?, today: String, actions: PlanToolActions, onClose: () -> Unit) {
    when (tool) {
        PlanTool.Rename -> RenameSheet(plan, onSave = { name ->
            actions.rename(plan.id, name)
            onClose()
        }, onDismiss = onClose)
        PlanTool.Goal -> GoalSheet(plan, onSave = { goal ->
            actions.setGoal(plan.id, goal)
            onClose()
        }, onDismiss = onClose)
        PlanTool.Schedule -> ScheduleSheet(plan, today, onSchedule = { date ->
            actions.schedule(plan.id, date)
            onClose()
        }, onDismiss = onClose)
        PlanTool.Archive -> ArchiveDialog(plan, onConfirm = {
            actions.setArchived(plan, plan.retiredOn == null)
            onClose()
        }, onDismiss = onClose)
        PlanTool.Delete -> FitaiDialog(
            title = "Delete training plan?",
            text = "\"${plan.name}\" and all of its workout days are deleted. You can undo straight after.",
            confirmLabel = "Delete",
            onConfirm = {
                actions.delete(plan.id)
                onClose()
            },
            onDismiss = onClose,
            destructive = true,
        )
        null -> Unit
    }
}

@Composable
private fun RenameSheet(plan: TrainingPlan, onSave: (String) -> Unit, onDismiss: () -> Unit) {
    var name by remember(plan.id) { mutableStateOf(plan.name) }
    val trimmed = name.trim()
    ToolSheet("Rename training plan", onDismiss) {
        FitaiTextField(name, { name = it.take(PlanTools.MAX_NAME) }, "Plan name")
        FitaiButton(
            "Save",
            onClick = { onSave(trimmed) },
            enabled = trimmed.isNotEmpty() && trimmed != plan.name,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun GoalSheet(plan: TrainingPlan, onSave: (String) -> Unit, onDismiss: () -> Unit) {
    var goal by remember(plan.id) { mutableStateOf(plan.goal.orEmpty()) }
    ToolSheet("Plan goal", onDismiss) {
        FitaiTextField(
            goal,
            { goal = it.take(PlanTools.MAX_GOAL) },
            "What are you training towards?",
            placeholder = "e.g. complete Hyrox in under 90 minutes",
            supportingText = "${goal.length}/${PlanTools.MAX_GOAL}",
            singleLine = false,
        )
        FitaiButton("Save goal", onClick = { onSave(goal) }, modifier = Modifier.fillMaxWidth())
    }
}

/** Picks the plan's start date; also opened from the empty timeline. */
@Composable
fun ScheduleSheet(plan: TrainingPlan, today: String, onSchedule: (String) -> Unit, onDismiss: () -> Unit) {
    var startDate by remember(plan.id) { mutableStateOf(plan.startDate ?: nextPlanStartDate(today)) }
    ToolSheet("Schedule your training plan", onDismiss) {
        Text(
            "Choose when the plan should start. No session is scheduled before this date.",
            style = FitaiTheme.typography.bodySm,
            color = FitaiTheme.colors.textMuted,
        )
        FitaiDateField(startDate, { startDate = it }, "Start date", supportingText = weekOneStartNote(startDate))
        FitaiButton(
            "Schedule plan",
            onClick = { onSchedule(startDate) },
            enabled = startDate.isNotEmpty(),
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun ArchiveDialog(plan: TrainingPlan, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    if (plan.retiredOn == null) {
        FitaiDialog(
            title = "Archive this plan?",
            text = "Its remaining sessions stop counting towards your adherence from today, and drop off the all-plans timeline. " +
                "Everything you have already logged is kept.",
            confirmLabel = "Archive",
            onConfirm = onConfirm,
            onDismiss = onDismiss,
        )
    } else {
        FitaiDialog(
            title = "Restore this plan?",
            text = "Its past sessions will count towards your adherence again, and any that have already gone by will be marked missed.",
            confirmLabel = "Restore",
            onConfirm = onConfirm,
            onDismiss = onDismiss,
        )
    }
}

@Composable
private fun ToolSheet(title: String, onDismiss: () -> Unit, content: @Composable () -> Unit) {
    FitaiBottomSheet(onDismissRequest = onDismiss) {
        Column(
            Modifier.padding(horizontal = Spacing.Lg).padding(bottom = Spacing.Lg),
            verticalArrangement = Arrangement.spacedBy(Spacing.Md),
        ) {
            Text(title, style = FitaiTheme.typography.h2, color = FitaiTheme.colors.text, modifier = Modifier.semantics { heading() })
            content()
        }
    }
}

/** A plan in the plan picker (PlanSelector): its name and length, and "Archived" once it's been put away. */
fun planOptionLabel(plan: TrainingPlan): String =
    "${plan.name} (${plan.totalWeeks} weeks)" + if (plan.retiredOn != null) " — Archived" else ""
