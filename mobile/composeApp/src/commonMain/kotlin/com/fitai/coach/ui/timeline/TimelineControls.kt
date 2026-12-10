package com.fitai.coach.ui.timeline

import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.fitai.coach.core.api.generated.TimelineEntry
import com.fitai.coach.core.api.generated.TrainingPlan
import com.fitai.coach.ui.components.FitaiCard
import com.fitai.coach.ui.components.FitaiSelect
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Sizes
import com.fitai.coach.ui.theme.Spacing

/** What the timeline's controls change besides a plan's own tools. */
class ControlActions(
    val selectPlan: (String?) -> Unit,
    val filter: (TimelineEntry.Status?) -> Unit,
    val newAiPlan: () -> Unit,
    /** Starts picking sessions to delete together, or stops. */
    val toggleSelecting: () -> Unit,
)

/**
 * The timeline's controls (TimelineFilters): which plan, which sessions, and
 * the plan tools behind "more", in one row of one card. A selected plan's
 * goal sits under them.
 */
@Composable
fun TimelineControls(state: TimelineUiState, actions: ControlActions, planTools: PlanToolActions) {
    val selected = state.plans.firstOrNull { it.id == state.selectedPlanId }
    var tool by remember(selected?.id) { mutableStateOf<PlanTool?>(null) }
    FitaiCard(Modifier.fillMaxWidth(), contentPadding = Spacing.Lg) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Md)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                PlanPicker(state.plans, state.selectedPlanId, actions.selectPlan, Modifier.weight(1f))
                FitaiSelect(
                    value = state.statusFilter,
                    options = STATUS_FILTERS,
                    onChange = actions.filter,
                    label = "Filter workouts by status",
                    showLabel = false,
                    leadingIcon = LucideIcons.Filter,
                    fill = false,
                )
                PlanToolsMenu(
                    selected,
                    selecting = state.selection != null,
                    canSelect = state.hasAnyEntries,
                    onTool = { tool = it },
                    actions = actions,
                )
            }
            selected?.let { plan ->
                HorizontalDivider(color = FitaiTheme.colors.border)
                PlanGoalRow(plan, onEdit = { tool = PlanTool.Goal })
            }
        }
    }
    selected?.let { plan -> PlanToolDialogs(plan, tool, state.today, planTools, onClose = { tool = null }) }
}

/** "All Plans" or one of them (PlanSelector); "No plans yet" with none to pick from. */
@Composable
private fun PlanPicker(plans: List<TrainingPlan>, selectedPlanId: String?, onSelect: (String?) -> Unit, modifier: Modifier) {
    if (plans.isEmpty()) {
        Text("No plans yet", style = FitaiTheme.typography.bodySm, color = FitaiTheme.colors.textMuted, modifier = modifier)
        return
    }
    FitaiSelect(
        value = selectedPlanId,
        options = remember(plans) { listOf<Pair<String?, String>>(null to ALL_PLANS) + plans.map { it.id to planOptionLabel(it) } },
        onChange = onSelect,
        label = "Select training plan",
        modifier = modifier,
        showLabel = false,
    )
}

const val ALL_PLANS = "All Plans"

/**
 * "Plan tools" (PlanToolsMenu): the selected plan's own tools under its
 * name, then setting a plan up, then deleting sessions in bulk. Importing a
 * plan from a file and its template stay on the web.
 */
@Composable
private fun PlanToolsMenu(
    selected: TrainingPlan?,
    selecting: Boolean,
    canSelect: Boolean,
    onTool: (PlanTool) -> Unit,
    actions: ControlActions,
) {
    val colors = FitaiTheme.colors
    var open by remember { mutableStateOf(false) }
    fun pick(action: () -> Unit) {
        open = false
        action()
    }
    Box {
        Box(
            Modifier
                .size(Sizes.Input)
                .clip(Radius.Md)
                .border(1.dp, colors.borderStrong, Radius.Md)
                .clickable(role = Role.Button) { open = true }
                .semantics { contentDescription = "Plan tools" },
            contentAlignment = Alignment.Center,
        ) {
            Icon(LucideIcons.Ellipsis, contentDescription = null, tint = colors.text, modifier = Modifier.size(MENU_ICON))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, containerColor = colors.card) {
            selected?.let { plan ->
                val archived = plan.retiredOn != null
                MenuLabel(plan.name)
                MenuItem("Rename plan", LucideIcons.Pencil) { pick { onTool(PlanTool.Rename) } }
                MenuItem(if (plan.goal.isNullOrBlank()) "Set goal" else "Edit goal", LucideIcons.Target) { pick { onTool(PlanTool.Goal) } }
                MenuItem("Reschedule", LucideIcons.CalendarDays) { pick { onTool(PlanTool.Schedule) } }
                val archive = if (archived) LucideIcons.ArchiveRestore else LucideIcons.Archive
                MenuItem(if (archived) "Restore plan" else "Archive plan", archive) { pick { onTool(PlanTool.Archive) } }
                MenuItem("Delete plan", LucideIcons.Trash, danger = true) { pick { onTool(PlanTool.Delete) } }
                HorizontalDivider(color = colors.border)
            }
            MenuLabel("Plan setup")
            MenuItem("AI plan", LucideIcons.Sparkles) { pick(actions.newAiPlan) }
            HorizontalDivider(color = colors.border)
            MenuItem(
                if (selecting) "Exit bulk delete" else "Bulk delete",
                if (selecting) LucideIcons.X else LucideIcons.Trash,
                danger = true,
                enabled = canSelect || selecting,
            ) { pick(actions.toggleSelecting) }
        }
    }
}

/** A menu section's small heading. */
@Composable
private fun MenuLabel(text: String) {
    Text(
        text,
        style = FitaiTheme.typography.caption.copy(fontWeight = FontWeight.SemiBold),
        color = FitaiTheme.colors.text,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.padding(horizontal = Spacing.Md, vertical = Spacing.Sm).semantics { heading() },
    )
}

@Composable
private fun MenuItem(label: String, icon: ImageVector, danger: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) {
    val color = if (danger) FitaiTheme.colors.danger else FitaiTheme.colors.text
    DropdownMenuItem(
        text = { Text(label, style = FitaiTheme.typography.body, color = color) },
        onClick = onClick,
        leadingIcon = { Icon(icon, contentDescription = null, tint = color, modifier = Modifier.size(MENU_ICON)) },
        enabled = enabled,
    )
}

private val MENU_ICON = 16.dp
