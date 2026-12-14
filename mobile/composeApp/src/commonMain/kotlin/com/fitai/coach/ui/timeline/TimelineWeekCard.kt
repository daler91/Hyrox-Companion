package com.fitai.coach.ui.timeline

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.fitai.coach.ui.components.FitaiCard
import com.fitai.coach.ui.components.FitaiProgressBar
import com.fitai.coach.ui.components.badgeColors
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing

/**
 * The "This Week" card (TimelineSummaryCard), laid out as the web's at phone
 * width: today's session and the weekly goal with its bar across the card,
 * the streak beside where the plan is, the race countdown, and under a rule
 * how fresh each station is. Each figure sits under an icon and its name.
 */
@Composable
fun WeekCard(week: WeekSummary) {
    val colors = FitaiTheme.colors
    FitaiCard(Modifier.fillMaxWidth()) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xl)) {
            Text(
                "This Week",
                style = FitaiTheme.typography.h3,
                color = colors.text,
                modifier = Modifier.semantics { heading() },
            )
            WeekStat(LucideIcons.CalendarDays, "Today", week.todayValue, week.todayDetail)
            WeeklyGoal(week.weeklyCompleted, week.weeklyGoal)
            Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Xl)) {
                WeekStat(
                    LucideIcons.Flame,
                    "Streak",
                    "${week.streak} ${if (week.streak == 1) "day" else "days"}",
                    if (week.streak > 0) "Current streak" else "No active streak",
                    Modifier.weight(1f),
                )
                week.phase?.let { phase ->
                    WeekStat(
                        LucideIcons.CalendarRange,
                        "Plan",
                        "Week ${phase.currentWeek} of ${phase.totalWeeks}",
                        "${phaseName(phase.phaseLabel)} phase",
                        Modifier.weight(1f),
                    )
                }
            }
            WeekStat(LucideIcons.Flag, "Race", week.raceValue, week.raceDetail)
            week.radar?.let { radar ->
                HorizontalDivider(color = colors.border)
                StationRadarRow(radar)
            }
        }
    }
}

/** An icon and the figure's name, as each of the card's tiles is headed. */
@Composable
private fun StatLabel(icon: ImageVector, label: String) {
    val colors = FitaiTheme.colors
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        Icon(icon, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(16.dp))
        Text(label, style = FitaiTheme.typography.bodySm, color = colors.textMuted)
    }
}

@Composable
private fun WeekStat(icon: ImageVector, label: String, value: String, detail: String?, modifier: Modifier = Modifier) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Column(modifier, verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        StatLabel(icon, label)
        Text(
            value,
            style = type.body.copy(fontWeight = FontWeight.SemiBold),
            color = colors.text,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        detail?.let { Text(it, style = type.bodySm, color = colors.textMuted, maxLines = 2, overflow = TextOverflow.Ellipsis) }
    }
}

/** "2 of 5 this week" over a bar of how far along that is. The words carry the count; the bar repeats it. */
@Composable
private fun WeeklyGoal(completed: Int, goal: Int) {
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        StatLabel(LucideIcons.Target, "Weekly goal")
        Text(
            "$completed of $goal this week",
            style = FitaiTheme.typography.body.copy(fontWeight = FontWeight.SemiBold),
            color = FitaiTheme.colors.text,
        )
        FitaiProgressBar(
            fraction = if (goal > 0) completed.toFloat() / goal else 0f,
            modifier = Modifier
                .height(WEEK_BAR_HEIGHT)
                .clip(CircleShape)
                .clearAndSetSemantics { contentDescription = "$completed of $goal workouts completed this week" },
        )
    }
}

private val WEEK_BAR_HEIGHT = 8.dp

/**
 * "Station radar" (StationRadar): the coldest station in a sentence, then a
 * chip for each, coloured by how long ago it was trained. Each chip says its
 * freshness in words, so the colour repeats it.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun StationRadarRow(radar: StationRadar) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
        StatLabel(LucideIcons.Radar, "Station radar")
        Text(radar.headline, style = type.bodySm, color = colors.text)
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(STATION_CHIP_GAP),
            verticalArrangement = Arrangement.spacedBy(STATION_CHIP_GAP),
        ) {
            radar.chips.forEach { chip ->
                val chipColors = badgeColors(chip.tone, colors)
                Row(
                    Modifier
                        .background(chipColors.container, Radius.Md)
                        .border(1.dp, chipColors.content.copy(alpha = STATION_CHIP_BORDER), Radius.Md)
                        .padding(horizontal = Spacing.Sm, vertical = Spacing.Xs)
                        .semantics(mergeDescendants = true) {},
                    horizontalArrangement = Arrangement.spacedBy(STATION_CHIP_GAP),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(chip.label, style = type.caption.copy(fontWeight = FontWeight.Medium), color = chipColors.content)
                    Text(chip.freshness, style = type.caption, color = chipColors.content)
                }
            }
        }
    }
}

private val STATION_CHIP_GAP = 6.dp
private const val STATION_CHIP_BORDER = 0.4f

/**
 * "Coach is reviewing your workout" (CoachReviewingIndicator): shown while
 * the auto-coach may still change upcoming sessions.
 */
@Composable
fun CoachReviewingBanner() {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Row(
        Modifier
            .fillMaxWidth()
            .border(1.dp, colors.accent, Radius.Lg)
            .padding(Spacing.Md)
            .semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(Spacing.Md),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(LucideIcons.Sparkles, contentDescription = null, tint = colors.accentText, modifier = Modifier.size(20.dp))
        Column(Modifier.weight(1f)) {
            Text("Coach is reviewing your workout", style = type.label, color = colors.text)
            Text("Your upcoming sessions may be adjusted. You'll see updates here shortly.", style = type.bodySm, color = colors.textMuted)
        }
    }
}
