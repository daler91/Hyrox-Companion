package com.fitai.coach.ui.fuelling

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import com.fitai.coach.core.api.generated.GetNutritionSessionFuellingByWorkoutIdResponse
import com.fitai.coach.core.api.generated.NutritionMacroTotals
import com.fitai.coach.ui.components.ButtonSize
import com.fitai.coach.ui.components.ButtonVariant
import com.fitai.coach.ui.components.CollapsibleDetailRow
import com.fitai.coach.ui.components.FitaiButton
import com.fitai.coach.ui.format.formatNumber
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing

/**
 * What was eaten either side of a logged workout against what the session
 * called for (FuellingAroundSessionPanel.tsx, as a row of the session
 * details): closed, it says what recovery is still owed; open, it shows the
 * pre-session (carb-forward) and post-session (recovery) windows, how far each
 * is from its target and, while recovery fuel is owed, the way to log it.
 */
@Composable
fun FuellingAroundSessionRow(fuelling: GetNutritionSessionFuellingByWorkoutIdResponse?, onLogRecovery: () -> Unit) {
    CollapsibleDetailRow(
        title = "Fuelling",
        icon = LucideIcons.UtensilsCrossed,
        summary = fuelling?.let { sessionFuellingSummary(it.gap.postCarbG, it.gap.postProteinG) },
    ) { FuellingAroundSession(fuelling, onLogRecovery) }
}

/** Both windows against their targets, the way to log recovery while it is owed, and what the targets rest on. */
@Composable
private fun ColumnScope.FuellingAroundSession(fuelling: GetNutritionSessionFuellingByWorkoutIdResponse?, onLogRecovery: () -> Unit) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    if (fuelling == null) {
        Text("Loading…", style = type.bodySm, color = colors.textMuted)
        return
    }
    val target = fuelling.target
    val gap = fuelling.gap
    FuellingGroup("Pre-session fuelling", fuelling.pre.size, fuelling.preTotals, emphasizeProtein = false) {
        PreCarbTargetLine(target.preCarbG, remaining = gap.preCarbG, showRemaining = true)
    }
    FuellingGroup("Post-session recovery", fuelling.post.size, fuelling.postTotals, emphasizeProtein = true) {
        PostTargetLine(target.postCarbG, target.postProteinG, carbRemaining = gap.postCarbG, proteinRemaining = gap.postProteinG)
    }
    if (gap.postCarbG > 0 || gap.postProteinG > 0) {
        FitaiButton(
            "Log recovery meal",
            onClick = onLogRecovery,
            variant = ButtonVariant.Secondary,
            size = ButtonSize.Sm,
            leadingIcon = LucideIcons.UtensilsCrossed,
        )
    }
    FuellingGuidanceNote(target.explanation)
    if (!fuelling.usedStartTime) {
        Text(
            "Based on your pre/post-workout meal tags. Connect Strava or Garmin for exact session timing.",
            style = type.caption,
            color = colors.textMuted,
        )
    }
}

@Composable
internal fun FuellingTitle(text: String) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        Icon(LucideIcons.UtensilsCrossed, contentDescription = null, tint = FitaiTheme.colors.textMuted, modifier = Modifier.size(16.dp))
        Text(text, style = FitaiTheme.typography.bodySm.copy(fontWeight = FontWeight.SemiBold), color = FitaiTheme.colors.text)
    }
}

/** One window's food: how many items, their macros, and the target line under them. */
@Composable
private fun FuellingGroup(
    title: String,
    count: Int,
    totals: NutritionMacroTotals,
    emphasizeProtein: Boolean,
    targetLine: @Composable () -> Unit,
) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
        val items = when (count) {
            0 -> ""
            1 -> " · 1 item"
            else -> " · $count items"
        }
        // The web's text-xs font-medium: a quiet line, not a small-capitals label.
        Text("$title$items", style = type.caption.copy(fontWeight = FontWeight.Medium), color = colors.textMuted)
        if (count > 0) {
            MacroChips(title, totals, emphasizeProtein)
        } else {
            Text("Nothing logged", style = type.caption, color = colors.textMuted)
        }
        targetLine()
    }
}

/** Calories, protein, carbs and fat as small chips, protein picked out in the recovery window. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MacroChips(title: String, totals: NutritionMacroTotals, emphasizeProtein: Boolean) {
    val described = "$title: ${formatNumber(totals.calories)} kcal, ${grams(totals.protein)} g protein, " +
        "${grams(totals.carb)} g carbs, ${grams(totals.fat)} g fat"
    FlowRow(
        Modifier.clearAndSetSemantics { contentDescription = described },
        horizontalArrangement = Arrangement.spacedBy(Spacing.Xs),
        verticalArrangement = Arrangement.spacedBy(Spacing.Xs),
    ) {
        MacroChip(formatNumber(totals.calories), "kcal")
        MacroChip(grams(totals.protein), "P", emphasized = emphasizeProtein)
        MacroChip(grams(totals.carb), "C")
        MacroChip(grams(totals.fat), "F")
    }
}

@Composable
private fun MacroChip(value: String, label: String, emphasized: Boolean = false) {
    val colors = FitaiTheme.colors
    val background = if (emphasized) colors.accentSoft else colors.muted
    val valueColor = if (emphasized) colors.onAccentSoft else colors.text
    Text(
        buildAnnotatedString {
            withStyle(SpanStyle(fontWeight = if (emphasized) FontWeight.SemiBold else FontWeight.Medium, color = valueColor)) {
                append(value)
            }
            append(" $label")
        },
        style = FitaiTheme.typography.bodySm,
        color = if (emphasized) colors.onAccentSoft else colors.textMuted,
        modifier = Modifier.background(background, Radius.Sm).padding(horizontal = Spacing.Sm, vertical = 2.dp),
    )
}

/** "Aim ~30g carbs", with what's left when [showRemaining]; "No pre-fuelling needed" for a session that doesn't call for any. */
@Composable
internal fun PreCarbTargetLine(preCarbG: Double, remaining: Double? = null, showRemaining: Boolean = false) {
    val colors = FitaiTheme.colors
    if (preCarbG <= 0) {
        Text("No pre-fuelling needed", style = FitaiTheme.typography.bodySm, color = colors.textMuted)
        return
    }
    val suffix = if (showRemaining) " (${gapText(remaining)})" else ""
    TargetText(
        buildAnnotatedString {
            append("Aim ~")
            strong(colors.text, "${grams(preCarbG)}g")
            append(" carbs$suffix")
        },
    )
}

/** "Aim ~60g carbs · ~25g protein", each with what's left when the remainders are given. */
@Composable
internal fun PostTargetLine(postCarbG: Double, postProteinG: Double, carbRemaining: Double? = null, proteinRemaining: Double? = null) {
    val colors = FitaiTheme.colors
    val showRemaining = carbRemaining != null || proteinRemaining != null
    TargetText(
        buildAnnotatedString {
            append("Aim ~")
            strong(colors.text, "${grams(postCarbG)}g")
            append(" carbs")
            if (showRemaining) append(" (${gapText(carbRemaining)})")
            append(" · ~")
            strong(colors.text, "${grams(postProteinG)}g")
            append(" protein")
            if (showRemaining) append(" (${gapText(proteinRemaining)})")
        },
    )
}

@Composable
private fun TargetText(text: AnnotatedString) {
    Text(text, style = FitaiTheme.typography.caption, color = FitaiTheme.colors.textMuted)
}

private fun AnnotatedString.Builder.strong(color: Color, text: String) {
    withStyle(SpanStyle(fontWeight = FontWeight.Medium, color = color)) { append(text) }
}

/** The caveat under a set of session targets, with how they were worked out behind its info button (FuellingGuidanceNote.tsx). */
@Composable
internal fun FuellingGuidanceNote(explanation: String) {
    var open by remember(explanation) { mutableStateOf(false) }
    Column {
        ExplainedLine(
            "Targets are guidance based on this session.",
            open = open,
            showLabel = "How these targets are worked out",
            hideLabel = "Hide how these targets are worked out",
            onToggle = { open = !open },
        )
        if (open) Text(explanation, style = FitaiTheme.typography.caption, color = FitaiTheme.colors.textMuted)
    }
}

/** A small muted line with an info mark after it; tapping the line shows or hides more (the web's tooltip). */
@Composable
internal fun ExplainedLine(text: String, open: Boolean, showLabel: String, hideLabel: String, onToggle: () -> Unit) {
    val colors = FitaiTheme.colors
    Row(
        Modifier.clickable(role = Role.Button, onClick = onToggle).padding(vertical = Spacing.Xs),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Spacing.Xs),
    ) {
        Text(text, style = FitaiTheme.typography.caption, color = colors.textMuted, modifier = Modifier.weight(1f, fill = false))
        Icon(
            LucideIcons.Info,
            contentDescription = if (open) hideLabel else showLabel,
            tint = colors.textMuted,
            modifier = Modifier.size(14.dp),
        )
    }
}

/**
 * A planned session's fuel plan on its timeline card (FuellingTargetChip.tsx).
 * Reads out how the targets were worked out; a tap opens the card, whose
 * sheet holds the full panel.
 */
@Composable
fun FuellingTargetChip(target: FuellingTarget) {
    val colors = FitaiTheme.colors
    Row(
        Modifier
            .clearAndSetSemantics { contentDescription = target.explanation }
            .border(1.dp, colors.border, Radius.Md)
            .background(colors.card, Radius.Md)
            .padding(horizontal = Spacing.Sm, vertical = Spacing.Xxs),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Spacing.Xs),
    ) {
        Icon(LucideIcons.UtensilsCrossed, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(12.dp))
        Text(fuellingTargetText(target, colors.text), style = FitaiTheme.typography.caption, color = colors.textMuted)
    }
}

/** "Fuel ~40g carbs before · ~60g C + 25g P after", the figures in [emphasis]. */
internal fun fuellingTargetText(target: FuellingTarget, emphasis: Color): AnnotatedString = buildAnnotatedString {
    append("Fuel ")
    if (target.hasPre) {
        append("~")
        strong(emphasis, "${grams(target.preCarbG)}g")
        append(" carbs before")
    }
    if (target.hasPre && target.hasPost) append(" · ")
    if (target.hasPost) {
        append("~")
        strong(emphasis, "${grams(target.postCarbG)}g")
        append(" C + ")
        strong(emphasis, "${grams(target.postProteinG)}g")
        append(" P after")
    }
}

/**
 * A day's fuelling beside its date on the timeline (FuellingDayChip.tsx):
 * calories against the day's target (amber once past it), protein against
 * its own, and a tick when a post-workout meal was logged. Opens the day in
 * Nutrition.
 */
@Composable
fun FuellingDayChip(day: DayFuelling, onClick: () -> Unit) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val open = onClick
    Surface(
        onClick = open,
        // One button that reads the day out in words, not the figures it shows.
        modifier = Modifier.clearAndSetSemantics {
            contentDescription = day.description
            role = Role.Button
            onClick {
                open()
                true
            }
        },
        shape = Radius.Md,
        color = colors.card,
        border = BorderStroke(1.dp, colors.border),
    ) {
        Row(
            Modifier.heightIn(min = DAY_CHIP_HEIGHT).padding(horizontal = Spacing.Sm),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Spacing.Xs),
        ) {
            Icon(LucideIcons.Flame, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(14.dp))
            Text(
                buildAnnotatedString {
                    strong(if (day.caloriesOver) colors.warning else colors.text, day.calories.toString())
                    day.caloriesTarget?.let { append("/$it") }
                },
                style = type.caption,
                color = colors.textMuted,
            )
            if (day.protein != null && day.proteinTarget != null) {
                Text(
                    buildAnnotatedString {
                        append("P ")
                        strong(colors.text, grams(day.protein))
                        append("/${grams(day.proteinTarget)}")
                    },
                    style = type.caption,
                    color = colors.textMuted,
                )
            }
            if (day.postWorkoutLogged) {
                Icon(
                    LucideIcons.Check,
                    contentDescription = null,
                    tint = colors.accentText,
                    modifier = Modifier.size(14.dp),
                )
            }
        }
    }
}

/** The web chip's `h-8`. */
private val DAY_CHIP_HEIGHT = 32.dp
