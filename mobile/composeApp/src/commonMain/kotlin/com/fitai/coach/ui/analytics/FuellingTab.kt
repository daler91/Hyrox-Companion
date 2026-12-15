package com.fitai.coach.ui.analytics

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.fitai.coach.core.api.generated.GetNutritionBlockResponse
import com.fitai.coach.ui.components.FitaiCard
import com.fitai.coach.ui.format.formatNumber
import com.fitai.coach.ui.format.shortDate
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Sizes
import com.fitai.coach.ui.theme.Spacing

/** The Fuelling tab (FuellingTab): daily intake against training load over the range, and how fuelling lines up with sessions. */
fun LazyListScope.fuelling(block: GetNutritionBlockResponse) {
    if (!hasIntake(block.points)) {
        item {
            AnalyticsEmptyCard(
                LucideIcons.UtensilsCrossed,
                "No nutrition logged in this range",
                "Log food on the Nutrition page to see how your daily intake tracks against training load.",
            )
        }
        return
    }
    item { IntakeVsTrainingCard(block.points) }
    item { FuellingCorrelationCard(block.correlation) }
}

/** Calories as bars against the left axis and UTSS as a line against the right (IntakeVsTrainingChart). */
@Composable
private fun IntakeVsTrainingCard(points: List<GetNutritionBlockResponse.PointsItem>) {
    ChartBox("Intake vs training load", subtitle = "Daily calories (bars) against training UTSS (line)") {
        if (points.size <= 1) {
            ChartEmptyNote("Log food across a few training days to see intake against load.")
            return@ChartBox
        }
        val maxCalories = points.maxOf { it.calories }
        val maxLoad = points.maxOf { it.utss }
        AxisChart(
            xLabels = points.map { shortDate(it.date) },
            series = listOf(
                AxisSeries("Calories", points.map { it.calories }, CalorieOrange),
                AxisSeries("UTSS", points.map { it.utss }, LoadGreen, bars = false, rightAxis = true, dots = false),
            ),
            description = "Daily calorie intake against training UTSS over ${points.size} days, ${shortDate(points.first().date)} to " +
                "${shortDate(points.last().date)}: up to ${formatLoad(maxCalories)} kcal and UTSS ${formatLoad(maxLoad)}",
            options = AxisOptions(height = INTAKE_CHART),
        )
    }
}

/**
 * Session RPE and compliance on carb-hit days against missed days; nothing
 * until a day has food, a carb target and an outcome (FuellingCorrelationCard).
 */
@Composable
private fun FuellingCorrelationCard(correlation: GetNutritionBlockResponse.Correlation) {
    val result = remember(correlation) { FuellingCorrelation.of(correlation) }
    if (result.eligibleDays == 0L) return
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    var explained by rememberSaveable { mutableStateOf(false) }
    FitaiCard(Modifier.fillMaxWidth(), contentPadding = Spacing.Lg) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Md)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                Icon(LucideIcons.Gauge, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(HEAD_ICON))
                Text(
                    "Fuelling and performance",
                    style = type.bodySm.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.text,
                    modifier = Modifier.semantics { heading() },
                )
                // The web's tooltip: how the comparison is made, shown under the card's title when asked for.
                IconButton(onClick = { explained = !explained }, modifier = Modifier.size(Sizes.TouchTarget)) {
                    Icon(
                        LucideIcons.Info,
                        contentDescription = if (explained) "Hide how this is worked out" else "How this is worked out",
                        tint = colors.textMuted,
                        modifier = Modifier.size(HEAD_ICON),
                    )
                }
            }
            if (explained) Text(result.explanation, style = type.caption, color = colors.textMuted)
            if (result.ok) {
                result.rpe?.let { Comparison("Session RPE", comparisonLine(it, ::formatNumber, rpeDeltaText(it))) }
                result.compliance?.let {
                    Comparison("Workout compliance", comparisonLine(it, { n -> "${formatNumber(n)}%" }, complianceDeltaText(it)))
                }
                Text(
                    "${result.eligibleDays} training days with food logged compared (carb target hit = ≥${result.carbHitPct}% of " +
                        "that day's target). Association, not causation.",
                    style = type.caption,
                    color = colors.textMuted,
                )
            } else {
                Text(
                    "Not enough overlap yet between carb-target days and recorded RPE or compliance — keep logging food and workouts " +
                        "to unlock this comparison.",
                    style = type.bodySm,
                    color = colors.textMuted,
                )
            }
        }
    }
}

@Composable
private fun Comparison(label: String, line: String) {
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xxs)) {
        Text(label, style = FitaiTheme.typography.bodySm, color = FitaiTheme.colors.text)
        Text(line, style = FitaiTheme.typography.bodySm, color = FitaiTheme.colors.textMuted)
    }
}

/** The web's chart orange for calories (COLOR_PRIMARY) and green for load (COLOR_GREEN), which are not the brand's. */
private val CalorieOrange = Color(0xFFEA580C)
private val LoadGreen = Color(0xFF22C55E)
private val INTAKE_CHART = 200.dp
private val HEAD_ICON = 16.dp
