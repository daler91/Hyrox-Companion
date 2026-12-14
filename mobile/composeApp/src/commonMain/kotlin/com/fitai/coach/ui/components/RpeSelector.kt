package com.fitai.coach.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.ChipColors
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing

private const val MAX_RPE = 10

/** The web lays the ten out five to a row at phone width. */
private const val RPE_COLUMNS = 5
private val RPE_ROWS = (1..MAX_RPE).chunked(RPE_COLUMNS)

/** The effort band the web labels each RPE with. */
fun rpeLabel(rpe: Int): String = when (rpe) {
    in 1..3 -> "Easy"
    in 4..6 -> "Moderate"
    in 7..8 -> "Hard"
    else -> "Max effort"
}

private val EasyGreen = Color(0xFF15803D)
private val ModerateYellow = Color(0xFFFACC15)
private val HardOrange = Color(0xFFC2410C)
private val MaxRed = Color(0xFFDC2626)

/**
 * A chosen effort's fill and text, by band (getRpeColor): white on the darker
 * green, orange and red, black on the light yellow, so each meets 4.5:1. The
 * number itself and the band's name under the grid say it too, so colour is
 * never the only cue.
 */
fun rpeColors(rpe: Int): ChipColors = when (rpe) {
    in 1..3 -> ChipColors(EasyGreen, Color.White)
    in 4..6 -> ChipColors(ModerateYellow, Color.Black)
    in 7..8 -> ChipColors(HardOrange, Color.White)
    else -> ChipColors(MaxRed, Color.White)
}

/**
 * RPE 1–10 as the web's grid of squares (RpeSelector.tsx): two rows of five,
 * the chosen one filled in its band's colour with a clear button beside the
 * grid, and the band's name underneath. Tapping the chosen one clears it too.
 * [compact] is the denser grid the web uses inside a sheet. [suggested] is
 * the effort a recording's heart rate points to: outlined while nothing is
 * chosen, and saved only if the athlete taps it, like any other.
 */
@Composable
fun RpeSelector(
    value: Int?,
    onChange: (Int?) -> Unit,
    modifier: Modifier = Modifier,
    compact: Boolean = false,
    suggested: Int? = null,
) {
    val haptics = LocalHapticFeedback.current
    val cell = if (compact) RPE_CELL_COMPACT else RPE_CELL
    val gap = if (compact) RPE_GAP_COMPACT else RPE_GAP
    Column(modifier, verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(gap)) {
            Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(gap)) {
                RPE_ROWS.forEach { row ->
                    Row(horizontalArrangement = Arrangement.spacedBy(gap)) {
                        row.forEach { rpe ->
                            RpeCell(rpe, selected = value == rpe, suggested = value == null && suggested == rpe, size = cell) {
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                onChange(if (value == rpe) null else rpe)
                            }
                        }
                    }
                }
            }
            if (value != null) ClearRpe(cell) { onChange(null) }
        }
        value?.let { Text(rpeLabel(it), style = FitaiTheme.typography.caption, color = FitaiTheme.colors.textMuted) }
    }
}

@Composable
private fun RpeCell(rpe: Int, selected: Boolean, suggested: Boolean, size: Dp, onClick: () -> Unit) {
    val colors = FitaiTheme.colors
    val fill = when {
        selected -> rpeColors(rpe)
        suggested -> ChipColors(colors.muted, colors.accentText)
        else -> ChipColors(colors.muted, colors.textMuted)
    }
    val outline = colors.accentText
    Box(
        Modifier
            .size(size)
            .clip(Radius.Md)
            .background(fill.container)
            .then(if (suggested) Modifier.drawBehind { drawSuggestedOutline(outline) } else Modifier)
            .selectable(selected = selected, role = Role.RadioButton, onClick = onClick)
            .semantics {
                contentDescription = "RPE $rpe, ${rpeLabel(rpe)}" + if (suggested) ", suggested by your heart rate" else ""
            },
        contentAlignment = Alignment.Center,
    ) {
        Text(rpe.toString(), style = FitaiTheme.typography.bodySm.copy(fontWeight = FontWeight.Medium), color = fill.content)
    }
}

/** The dashed ring round the suggested effort (the web's border-dashed border-primary). */
private fun DrawScope.drawSuggestedOutline(color: Color) {
    val stroke = SUGGESTED_STROKE.toPx()
    val corner = SUGGESTED_CORNER.toPx()
    drawRoundRect(
        color = color,
        topLeft = Offset(stroke / 2, stroke / 2),
        size = Size(size.width - stroke, size.height - stroke),
        cornerRadius = CornerRadius(corner, corner),
        style = Stroke(stroke, pathEffect = PathEffect.dashPathEffect(floatArrayOf(SUGGESTED_DASH.toPx(), SUGGESTED_GAP.toPx()))),
    )
}

private val SUGGESTED_STROKE = 1.5.dp
private val SUGGESTED_CORNER = 8.dp
private val SUGGESTED_DASH = 4.dp
private val SUGGESTED_GAP = 3.dp

/** "HOW HARD? (optional)" over the effort grid (RpePrompt): small capitals behind a gauge, the aside in ordinary case. */
@Composable
fun HowHardLabel() {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
        Icon(LucideIcons.Gauge, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(LABEL_ICON))
        Text(
            "HOW HARD?",
            style = type.caption.copy(fontWeight = FontWeight.Medium, letterSpacing = LABEL_TRACKING),
            color = colors.textMuted,
            modifier = Modifier.semantics {
                heading()
                contentDescription = "How hard? Optional"
            },
        )
        Text("(optional)", style = type.caption, color = colors.textMuted, modifier = Modifier.clearAndSetSemantics {})
    }
}

private val LABEL_ICON = 14.dp

/** The web's tracking-wide on a small-capitals label. */
private val LABEL_TRACKING = 0.4.sp

/** The "x" beside the grid that takes the chosen effort away again. */
@Composable
private fun ClearRpe(size: Dp, onClick: () -> Unit) {
    Box(
        Modifier
            .size(size)
            .clip(Radius.Md)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "Clear RPE selection" },
        contentAlignment = Alignment.Center,
    ) {
        Icon(LucideIcons.X, contentDescription = null, tint = FitaiTheme.colors.textMuted, modifier = Modifier.size(CLEAR_ICON))
    }
}

/**
 * The web's 44 px squares, and the 28 px ones of its compact grid opened up
 * to 40 dp: with the wider gap each still has 48 dp of its own to be tapped in.
 */
private val RPE_CELL = 44.dp
private val RPE_CELL_COMPACT = 40.dp
private val RPE_GAP = 6.dp
private val RPE_GAP_COMPACT = 8.dp
private val CLEAR_ICON = 14.dp
