package com.fitai.coach.ui.analytics

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.fitai.coach.core.data.AnalyticsRange
import com.fitai.coach.core.data.ExportFormat
import com.fitai.coach.ui.components.BadgeTone
import com.fitai.coach.ui.components.ButtonVariant
import com.fitai.coach.ui.components.FitaiBadge
import com.fitai.coach.ui.components.FitaiButton
import com.fitai.coach.ui.components.FitaiSelect
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing

/** The range as the web's picker names it ("Last 90 days"). */
val AnalyticsRange.title: String
    get() = when (this) {
        AnalyticsRange.Month -> "Last 30 days"
        AnalyticsRange.Quarter -> "Last 90 days"
        AnalyticsRange.HalfYear -> "Last 6 months"
        AnalyticsRange.Year -> "Last year"
        AnalyticsRange.All -> "All time"
    }

/** "Weekly goal: 5 workouts", singular for one (Analytics.tsx). */
fun weeklyGoalLabel(goal: Int): String = "Weekly goal: $goal workout${if (goal == 1) "" else "s"}"

/** The page's name, what it holds, and the athlete's weekly goal when they have set one. */
@Composable
internal fun AnalyticsTitle(weeklyGoal: Int?) {
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
        Text(
            "Analytics",
            style = FitaiTheme.typography.pageTitle,
            color = FitaiTheme.colors.text,
            modifier = Modifier.semantics { heading() },
        )
        Text(
            "Training overview, progression, and personal records",
            style = FitaiTheme.typography.body,
            color = FitaiTheme.colors.textMuted,
        )
        weeklyGoal?.takeIf { it > 0 }?.let {
            FitaiBadge(weeklyGoalLabel(it), Modifier.padding(top = Spacing.Xs), tone = BadgeTone.Outline, icon = LucideIcons.Target)
        }
    }
}

/** Exporting the athlete's training data: whether one is under way, and starting one in a format. */
internal data class ExportAction(val exporting: Boolean, val export: (ExportFormat) -> Unit)

/**
 * What the page offers beside its title, as the web lays them out at phone
 * width: the weekly review and the export side by side, then the date range
 * across the full width. [export] is null where there is nothing to hand a file to.
 */
@Composable
internal fun AnalyticsActions(range: AnalyticsRange, onRange: (AnalyticsRange) -> Unit, onReview: () -> Unit, export: ExportAction?) {
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            // A link rather than a tab: the review is one Monday-to-Sunday week, this page the range below (Analytics.tsx).
            FitaiButton(
                "Weekly review",
                onClick = onReview,
                modifier = Modifier.weight(1f),
                variant = ButtonVariant.Secondary,
                leadingIcon = LucideIcons.CalendarCheck,
            )
            export?.let { ExportMenu(it, Modifier.weight(1f)) }
        }
        FitaiSelect(
            value = range,
            options = AnalyticsRange.entries.map { it to it.title },
            onChange = onRange,
            label = RANGE_LABEL,
            showLabel = false,
        )
    }
}

/** "Export", opening the two formats the server offers. */
@Composable
private fun ExportMenu(action: ExportAction, modifier: Modifier) {
    var open by remember { mutableStateOf(false) }
    val colors = FitaiTheme.colors
    Box(modifier) {
        FitaiButton(
            if (action.exporting) "Exporting..." else "Export",
            onClick = { open = true },
            modifier = Modifier.fillMaxWidth(),
            variant = ButtonVariant.Secondary,
            loading = action.exporting,
            leadingIcon = LucideIcons.Download,
        )
        DropdownMenu(
            expanded = open,
            onDismissRequest = { open = false },
            shape = Radius.Md,
            containerColor = colors.card,
            border = BorderStroke(1.dp, colors.border),
        ) {
            ExportItem("Export as CSV", LucideIcons.FileSpreadsheet) {
                open = false
                action.export(ExportFormat.Csv)
            }
            ExportItem("Export as JSON", LucideIcons.FileJson) {
                open = false
                action.export(ExportFormat.Json)
            }
        }
    }
}

@Composable
private fun ExportItem(text: String, icon: ImageVector, onClick: () -> Unit) {
    val colors = FitaiTheme.colors
    DropdownMenuItem(
        text = { Text(text, style = FitaiTheme.typography.bodySm, color = colors.text) },
        onClick = onClick,
        leadingIcon = { Icon(icon, contentDescription = null, tint = colors.text, modifier = Modifier.size(MENU_ICON)) },
    )
}

/** What a screen reader calls the range picker (the web's aria-label). */
const val RANGE_LABEL = "Analytics date range"

private val MENU_ICON = 16.dp
