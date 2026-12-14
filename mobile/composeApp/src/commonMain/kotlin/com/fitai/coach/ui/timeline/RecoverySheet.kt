package com.fitai.coach.ui.timeline

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.fitai.coach.core.api.generated.PlanDayRecoveryImpact
import com.fitai.coach.core.api.generated.PlanDayRecoveryPreview
import com.fitai.coach.core.api.generated.PlanDayRecoveryTarget
import com.fitai.coach.core.data.RecoveryAction
import com.fitai.coach.ui.components.BadgeTone
import com.fitai.coach.ui.components.ButtonSize
import com.fitai.coach.ui.components.ButtonVariant
import com.fitai.coach.ui.components.FitaiBadge
import com.fitai.coach.ui.components.FitaiBottomSheet
import com.fitai.coach.ui.components.FitaiButton
import com.fitai.coach.ui.components.LoadingState
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing

/**
 * "Missed: {focus}" (MissedRecoveryDialog): the coach's recommendation, the
 * three ways forward as a choice of one, the day to move to, and what the
 * choice does to the plan. The confirm and cancel buttons stay under the
 * scrolling part, so the decision is one tap away while the athlete reads.
 */
@Composable
fun RecoverySheet(state: RecoveryState, onAction: (RecoveryAction) -> Unit, onDismiss: () -> Unit) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val entry = state.entry
    FitaiBottomSheet(onDismissRequest = onDismiss) {
        Column(Modifier.fillMaxWidth().padding(horizontal = Spacing.Lg)) {
            Row(Modifier.padding(bottom = Spacing.Lg), verticalAlignment = Alignment.Top) {
                Column(Modifier.weight(1f).padding(top = Spacing.Sm), verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
                    Text(
                        "Missed: ${entry.focus.ifBlank { "session" }}",
                        style = type.h3,
                        color = colors.text,
                        modifier = Modifier.semantics { heading() },
                    )
                    Text(recoverySubtitle(entry), style = type.bodySm, color = colors.textMuted)
                }
                IconButton(onClick = onDismiss) {
                    Icon(LucideIcons.X, contentDescription = "Close", tint = colors.textMuted, modifier = Modifier.size(CLOSE_ICON))
                }
            }
            when (state) {
                is RecoveryState.Loading -> LoadingState(message = "Working out what each option does to your plan…")
                is RecoveryState.Failed -> Column(
                    Modifier.padding(bottom = Spacing.Lg),
                    verticalArrangement = Arrangement.spacedBy(Spacing.Md),
                ) {
                    Text(state.message, style = type.bodySm, color = colors.danger)
                    FitaiButton("Close", onClick = onDismiss, variant = ButtonVariant.Secondary, size = ButtonSize.Sm)
                }
                is RecoveryState.Ready -> RecoveryChooser(state, onAction, onDismiss)
            }
        }
    }
}

/** The choice itself: what to do, which day, and what that does; the buttons pinned below. */
@Composable
private fun ColumnScope.RecoveryChooser(state: RecoveryState.Ready, onAction: (RecoveryAction) -> Unit, onCancel: () -> Unit) {
    val preview = state.preview
    var option by remember(preview.planDayId, state.tapped) { mutableStateOf(startingOption(preview, state.tapped)) }
    // Each way of moving keeps the day picked for it, so going from one to the other and back loses nothing.
    var foldDate by remember(preview.planDayId) { mutableStateOf(startingDate(preview, RecoveryOption.Fold)) }
    var shortenDate by remember(preview.planDayId) { mutableStateOf(startingDate(preview, RecoveryOption.Shorten)) }
    val move = moveFor(preview, option)
    val date = when (option) {
        RecoveryOption.Fold -> foldDate
        RecoveryOption.Shorten -> shortenDate
        RecoveryOption.LetGo -> null
    }
    val target = move?.targets?.firstOrNull { it.date == date }
    val impact = if (option == RecoveryOption.LetGo) preview.letGo.impact else target?.impact

    Column(
        Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(bottom = Spacing.Lg),
        verticalArrangement = Arrangement.spacedBy(Spacing.Xl),
    ) {
        Recommendation(preview.recommendation.reason)
        Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            RecoveryOption.entries.forEach { choice ->
                OptionCard(choice, preview, selected = option == choice, onSelect = { option = choice })
            }
        }
        if (move?.available == true) {
            DayPicker(move, preview.today, date) { picked ->
                if (option == RecoveryOption.Fold) foldDate = picked else shortenDate = picked
            }
        }
        impact?.let { ImpactPanel(it, preview) }
    }
    HorizontalDivider(color = FitaiTheme.colors.border)
    Column(Modifier.padding(vertical = Spacing.Md), verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        FitaiButton(
            confirmLabel(option, date, preview.today),
            onClick = { recoveryAction(option, date)?.let(onAction) },
            enabled = option == RecoveryOption.LetGo || target != null,
            loading = state.saving,
            modifier = Modifier.fillMaxWidth(),
        )
        FitaiButton("Cancel", onClick = onCancel, variant = ButtonVariant.Secondary, modifier = Modifier.fillMaxWidth())
    }
}

/** What the coach would do, and why: the lightbulb box that opens the sheet. */
@Composable
private fun Recommendation(reason: String) {
    val colors = FitaiTheme.colors
    Row(
        Modifier.fillMaxWidth().background(colors.muted.copy(alpha = RECOVERY_RECOMMENDATION_FILL), Radius.Md).padding(Spacing.Md),
        horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
    ) {
        Icon(
            LucideIcons.Lightbulb,
            contentDescription = null,
            tint = colors.accentText,
            modifier = Modifier.padding(top = Spacing.Xxs).size(SMALL_ICON),
        )
        Text(reason, style = FitaiTheme.typography.bodySm, color = colors.text)
    }
}

/** One of the three ways forward, as a radio card: its icon and title, what it does, and why not when it can't be done. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun OptionCard(option: RecoveryOption, preview: PlanDayRecoveryPreview, selected: Boolean, onSelect: () -> Unit) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val move = moveFor(preview, option)
    val disabled = move != null && !move.available
    Row(
        Modifier
            .fillMaxWidth()
            .alpha(if (disabled) UNAVAILABLE_ALPHA else 1f)
            .clip(Radius.Md)
            .background(if (selected) colors.accentText.copy(alpha = RECOVERY_SELECTED_FILL) else Color.Transparent)
            .border(1.dp, if (selected) colors.accentText else colors.border, Radius.Md)
            .selectable(selected = selected, enabled = !disabled, role = Role.RadioButton, onClick = onSelect)
            .padding(Spacing.Md),
        horizontalArrangement = Arrangement.spacedBy(Spacing.Md),
    ) {
        RadioDot(selected)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
                verticalArrangement = Arrangement.spacedBy(Spacing.Xs),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(recoveryIcon(option), contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(SMALL_ICON))
                Text(option.title, style = type.body.copy(fontWeight = FontWeight.Medium), color = colors.text)
                if (recommendedOption(preview) == option) FitaiBadge("Recommended", tone = BadgeTone.Accent)
            }
            Text(
                if (disabled) move.unavailableReason.orEmpty() else describeOption(preview, option),
                style = type.bodySm,
                color = colors.textMuted,
            )
            if (option == RecoveryOption.Shorten && !disabled) {
                shortenChanges(preview)?.let { Text(it, style = type.caption, color = colors.textMuted) }
            }
        }
    }
}

/** The web's radio: a small ring in the brand colour, filled at its centre when chosen. The card around it is the control. */
@Composable
private fun RadioDot(selected: Boolean) {
    val color = FitaiTheme.colors.primary
    Box(
        Modifier.padding(top = Spacing.Xs).size(RADIO).border(1.dp, color, CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        if (selected) Box(Modifier.size(RADIO_DOT).background(color, CircleShape))
    }
}

/** "Which day?": the days the session can move to, two to a row, each saying what is already on it. */
@Composable
private fun DayPicker(move: RecoveryMove, today: String, value: String?, onChange: (String) -> Unit) {
    val type = FitaiTheme.typography
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        Text(
            "Which day?",
            style = type.bodySm.copy(fontWeight = FontWeight.Medium),
            color = FitaiTheme.colors.text,
            modifier = Modifier.semantics { heading() },
        )
        Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            move.targets.chunked(DAY_COLUMNS).forEach { row ->
                // Cells in a row are as tall as the tallest: "Best fit" adds a line to one of them.
                Row(Modifier.height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                    row.forEach { target ->
                        DayCell(
                            target,
                            today,
                            selected = target.date == value,
                            best = target.date == move.suggestedDate,
                            modifier = Modifier.weight(1f).fillMaxHeight(),
                            onClick = { onChange(target.date) },
                        )
                    }
                    repeat(DAY_COLUMNS - row.size) { Spacer(Modifier.weight(1f)) }
                }
            }
        }
    }
}

@Composable
private fun DayCell(
    target: PlanDayRecoveryTarget,
    today: String,
    selected: Boolean,
    best: Boolean,
    modifier: Modifier,
    onClick: () -> Unit,
) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val warnings = cautions(target)
    Column(
        modifier
            .heightIn(min = DAY_CELL_MIN)
            .clip(Radius.Md)
            .background(if (selected) colors.accentText.copy(alpha = RECOVERY_SELECTED_FILL) else Color.Transparent)
            .border(1.dp, if (selected) colors.accentText else colors.border, Radius.Md)
            .selectable(selected = selected, role = Role.RadioButton, onClick = onClick)
            .padding(horizontal = Spacing.Md, vertical = Spacing.Sm),
        verticalArrangement = Arrangement.spacedBy(Spacing.Xxs),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
            Text(
                formatDayChip(target.date, today),
                style = type.bodySm.copy(fontWeight = FontWeight.Medium),
                color = colors.text,
                maxLines = 1,
                modifier = Modifier.weight(1f),
            )
            if (warnings > 0) {
                Icon(
                    LucideIcons.TriangleAlert,
                    contentDescription = cautionsLabel(warnings),
                    tint = colors.warning,
                    modifier = Modifier.size(CAUTION_ICON),
                )
            }
        }
        Text(describeDay(target.sessions), style = type.caption, color = colors.textMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (best) Text("Best fit", style = type.caption.copy(fontWeight = FontWeight.Medium), color = colors.accentText)
    }
}

/**
 * "What this does to your plan" (ImpactPanel): the day, what staying missed
 * changes after it, how much of the session is kept, each week it touches,
 * and anything to watch. Read out again when the choice changes it.
 */
@Composable
private fun ImpactPanel(impact: PlanDayRecoveryImpact, preview: PlanDayRecoveryPreview) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val missedWeek = impact.weeks.firstOrNull { weekContains(it.weekStart, preview.missedDate) }
    Column(
        Modifier
            .fillMaxWidth()
            .border(1.dp, colors.border, Radius.Md)
            .padding(Spacing.Md)
            .semantics { liveRegion = LiveRegionMode.Polite },
        verticalArrangement = Arrangement.spacedBy(Spacing.Md),
    ) {
        Text(
            "What this does to your plan",
            style = type.bodySm.copy(fontWeight = FontWeight.SemiBold),
            color = colors.text,
            modifier = Modifier.semantics { heading() },
        )
        Text(impact.summary, style = type.bodySm, color = colors.text)
        impact.followOn?.takeIf { it.isNotEmpty() }?.let { lines ->
            Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
                lines.forEach { IconLine(LucideIcons.CornerDownRight, it, iconTint = colors.textMuted, textColor = colors.text) }
            }
        }
        Text(
            describeKept(impact.keptFraction, impact.keptMinutes, preview.session.durationMin) +
                if (preview.session.estimated) " — an estimate: nothing in the session says how long it is" else "",
            style = type.bodySm,
            color = colors.textMuted,
        )
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
            impact.weeks.forEach { week -> ImpactRow(formatWeekLabel(week.weekStart, preview.today), weekChange(week)) }
            missedWeek?.takeIf { it.keyScheduled > 0 }?.let { week ->
                ImpactRow("Key sessions that week", "${week.keyBefore} → ${week.keyAfter} of ${week.keyScheduled}")
            }
        }
        if (impact.notes.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                impact.notes.forEach { note ->
                    val warning = note.tone == PlanDayRecoveryImpact.NotesItem.Tone.Warning
                    val tint = if (warning) colors.warning else colors.textMuted
                    IconLine(if (warning) LucideIcons.TriangleAlert else LucideIcons.Info, note.message, iconTint = tint, textColor = tint)
                }
            }
        }
    }
}

/** A week's name with what changes in it at the other edge; the change drops to its own line when both won't fit. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ImpactRow(label: String, change: String) {
    val type = FitaiTheme.typography
    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(label, style = type.bodySm.copy(fontWeight = FontWeight.Medium), color = FitaiTheme.colors.text)
        Text(change, style = type.bodySm, color = FitaiTheme.colors.textMuted)
    }
}

/** A line of the impact panel behind a small icon. */
@Composable
private fun IconLine(icon: ImageVector, text: String, iconTint: Color, textColor: Color) {
    Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        Icon(icon, contentDescription = null, tint = iconTint, modifier = Modifier.padding(top = Spacing.Xxs).size(SMALL_ICON))
        Text(text, style = FitaiTheme.typography.bodySm, color = textColor)
    }
}

private const val DAY_COLUMNS = 2
private val DAY_CELL_MIN = 56.dp
private val SMALL_ICON = 16.dp
private val CLOSE_ICON = 18.dp
private val RADIO = 16.dp
private val RADIO_DOT = 8.dp
private val CAUTION_ICON = 14.dp

/** The web's bg-muted/60, bg-primary/5 and opacity-60. */
const val RECOVERY_RECOMMENDATION_FILL = 0.6f
const val RECOVERY_SELECTED_FILL = 0.05f
private const val UNAVAILABLE_ALPHA = 0.6f
