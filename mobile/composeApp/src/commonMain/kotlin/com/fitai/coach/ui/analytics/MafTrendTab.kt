package com.fitai.coach.ui.analytics

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import com.fitai.coach.core.api.generated.GetMafTestsResponse
import com.fitai.coach.ui.components.BadgeTone
import com.fitai.coach.ui.components.FitaiBadge
import com.fitai.coach.ui.components.FitaiCard
import com.fitai.coach.ui.format.shortDate
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.DataColors
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Spacing

/** The web's chart green for the compliance line (COLOR_GREEN). */
private val ComplianceGreen = Color(0xFF22C55E)

/**
 * MAF ceiling compliance and pace across tagged MAF tests, with the test
 * history under them (MafTrendTab.tsx).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun MafTrend(tests: GetMafTestsResponse, timeZone: String?, distanceUnit: String?) {
    val rows = remember(tests, timeZone) { mafRows(tests, timeZone) }
    if (rows.isEmpty()) {
        AnalyticsEmptyCard(
            LucideIcons.HeartPulse,
            "No MAF tests yet",
            "Run a fixed distance or time at your MAF heart-rate ceiling, then open that workout and tag it as a MAF test. " +
                "Your compliance trend builds here over time.",
        )
        return
    }
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val compliance = remember(tests, timeZone) { mafComplianceTrend(tests, timeZone) }
    val pace = remember(rows, distanceUnit) { mafPaceTrend(rows, distanceUnit) }
    val latest = rows.first()
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xl)) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(Spacing.Sm), verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            FitaiBadge(mafCountLabel(rows.size), tone = BadgeTone.Outline, icon = LucideIcons.Activity)
            mafLatestLabel(latest)?.let { ToneBadge(it, mafClassification(latest.classification).second) }
        }
        latest.date?.let {
            lastUpdatedNote(mafTestDate(it), stale = false)
        }?.let { Text(it, style = type.caption, color = colors.textMuted) }
        if (compliance.isLine()) {
            TrendChart("MAF ceiling compliance (%)", compliance, ComplianceGreen)
        } else {
            Text(
                "Log at least two MAF tests with heart-rate data to see your compliance trend.",
                style = type.bodySm,
                color = colors.textMuted,
            )
        }
        if (pace.isLine()) {
            @Suppress("MagicNumber") // Azure, first in the data palette.
            TrendChart("Pace (min/${if (distanceUnit == "miles") "mi" else "km"}) — lower is faster", pace, DataColors[0], ::formatSplit)
        }
        FitaiCard(Modifier.fillMaxWidth(), contentPadding = Spacing.Xxl) {
            Column(verticalArrangement = Arrangement.spacedBy(Spacing.Lg)) {
                CardTitle("Test history")
                Column {
                    rows.forEachIndexed { i, row ->
                        if (i > 0) HorizontalDivider(color = colors.border)
                        TestRow(row, distanceUnit, first = i == 0, last = i == rows.lastIndex)
                    }
                }
            }
        }
    }
}

/** One of the tab's two trends as a line in its own box, the value axis in [format]. */
@Composable
private fun TrendChart(title: String, points: List<Point>, color: Color, format: (Double) -> String = { it.toInt().toString() }) {
    ChartBox(title) {
        AxisChart(
            xLabels = points.map { shortDate(it.date) },
            series = listOf(AxisSeries(title, points.map { it.value }, color, bars = false)),
            description = "$title, line chart: " + points.joinToString { "${shortDate(it.date)} ${format(it.value)}" },
            options = AxisOptions(format = format),
        )
    }
}

/** A badge tinted and ringed in a classification's colour (TONE_BADGE_CLASS); the words carry the meaning. */
@Composable
private fun ToneBadge(text: String, tone: BadgeTone) {
    FitaiBadge(text, tone = tone, outlined = true)
}

@Composable
private fun TestRow(row: MafRow, distanceUnit: String?, first: Boolean, last: Boolean) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Row(
        Modifier.fillMaxWidth().padding(top = if (first) Spacing.Xxs else Spacing.Md, bottom = if (last) Spacing.Xxs else Spacing.Md),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Spacing.Md),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Spacing.Xxs)) {
            Text(mafTestDate(row.date), style = type.bodySm.copy(fontWeight = FontWeight.Medium), color = colors.text)
            mafRowDetail(row, distanceUnit).takeIf { it.isNotEmpty() }?.let { Text(it, style = type.caption, color = colors.textMuted) }
        }
        if (row.compliancePct == null) {
            Text("No HR data", style = type.caption, color = colors.textMuted)
        } else {
            val (label, tone) = mafClassification(row.classification)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                Text("${row.compliancePct}%", style = type.bodySm, color = colors.text)
                ToneBadge(label, tone)
            }
        }
    }
}
