package com.fitai.coach.ui.analytics

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.fitai.coach.core.api.generated.RacePrediction
import com.fitai.coach.ui.components.BadgeTone
import com.fitai.coach.ui.components.ButtonSize
import com.fitai.coach.ui.components.ButtonVariant
import com.fitai.coach.ui.components.FitaiBadge
import com.fitai.coach.ui.components.FitaiButton
import com.fitai.coach.ui.components.FitaiCard
import com.fitai.coach.ui.components.FitaiToastHost
import com.fitai.coach.ui.components.LoadingState
import com.fitai.coach.ui.components.badgeColors
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.markdown.MarkdownText
import com.fitai.coach.ui.session.LocalUserSession
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing

/** The predicted HYROX finish, its splits and how race-ready the athlete is (RacePredictorTab.tsx). */
@Composable
fun RacePredictorPanel(timeZone: String?, openSettings: () -> Unit) {
    val session = LocalUserSession.current
    val vm = viewModel(key = "race-predictor-${session.userId}") { RacePredictorViewModel(session.analytics) }
    val state by vm.state.collectAsStateWithLifecycle()
    val toasts = remember { SnackbarHostState() }
    LaunchedEffect(vm) { vm.messages.collect { toasts.showSnackbar(it) } }
    val prediction = state.prediction
    Box {
        when {
            prediction != null && hasNoRaceData(prediction) -> AnalyticsEmptyPanel(LucideIcons.Timer) {
                PanelLine("Log some runs and HYROX stations to predict your finish time.")
            }
            prediction != null -> Prediction(prediction, state.regenerating, timeZone, vm::regenerate, openSettings)
            state.failed -> AnalyticsEmptyPanel(LucideIcons.TriangleAlert) {
                PanelLine("Couldn't load your race prediction. Please try again.")
                FitaiButton(
                    "Retry",
                    onClick = vm::retry,
                    modifier = Modifier.padding(top = Spacing.Sm),
                    variant = ButtonVariant.Secondary,
                    size = ButtonSize.Sm,
                    leadingIcon = LucideIcons.RefreshCw,
                )
            }
            else -> LoadingState(Modifier.fillMaxWidth().padding(vertical = Spacing.Xl))
        }
        FitaiToastHost(toasts, Modifier.align(Alignment.BottomCenter))
    }
}

@Composable
private fun PanelLine(text: String) {
    Text(text, style = FitaiTheme.typography.body, color = FitaiTheme.colors.textMuted, textAlign = TextAlign.Center)
}

@Composable
private fun Prediction(
    prediction: RacePrediction,
    regenerating: Boolean,
    timeZone: String?,
    onRegenerate: () -> Unit,
    openSettings: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xl)) {
        FinishCard(prediction, regenerating, timeZone, onRegenerate)
        prediction.raceReadiness?.let { Readiness(it) }
        if (!prediction.aiUsed) {
            Notice(aiNotice(prediction.aiUnavailableReason)) {
                if (prediction.aiUnavailableReason == RacePrediction.AiUnavailableReason.AiConsentOff) {
                    FitaiButton("Enable AI Coach", onClick = openSettings, variant = ButtonVariant.Secondary, size = ButtonSize.Sm)
                }
            }
        }
        prediction.narrative?.takeIf {
            it.isNotBlank()
        }?.let { FitaiCard(Modifier.fillMaxWidth(), contentPadding = Spacing.Xxl) { MarkdownText(it) } }
        Segments(prediction)
    }
}

/** "Predicted finish": who it is for, the way to ask for a fresh one, then the time and where it stands. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun FinishCard(prediction: RacePrediction, regenerating: Boolean, timeZone: String?, onRegenerate: () -> Unit) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    FitaiCard(Modifier.fillMaxWidth(), contentPadding = Spacing.Xxl) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Md)) {
            Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                    Icon(LucideIcons.Timer, contentDescription = null, tint = colors.accentText, modifier = Modifier.size(HEAD_ICON))
                    Text("Predicted finish", style = type.sectionTitle, color = colors.text, modifier = Modifier.semantics { heading() })
                }
                Text(predictionSubtitle(prediction), style = type.bodySm, color = colors.textMuted)
            }
            Column(
                Modifier.align(Alignment.End),
                horizontalAlignment = Alignment.End,
                verticalArrangement = Arrangement.spacedBy(Spacing.Xs),
            ) {
                FitaiButton(
                    if (regenerating) "Regenerating…" else "Regenerate",
                    onClick = onRegenerate,
                    variant = ButtonVariant.Secondary,
                    loading = regenerating,
                    leadingIcon = LucideIcons.RefreshCw,
                )
                LastUpdated(prediction.generatedAt, prediction.stale, timeZone)
            }
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(Spacing.Lg),
                verticalArrangement = Arrangement.spacedBy(Spacing.Sm),
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    formatFinishTime(prediction.totalFinishSeconds),
                    style = type.metricXl.copy(fontSize = FINISH_SIZE, lineHeight = FINISH_LINE),
                    color = colors.text,
                )
                val (label, tone) = confidenceBadge(prediction.overallConfidence)
                FitaiBadge(label, tone = tone)
                if (prediction.aiUsed) FitaiBadge("AI-refined", tone = BadgeTone.Secondary)
            }
            percentileParts(prediction)?.let { (before, figure, after) ->
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                    Icon(LucideIcons.Trophy, contentDescription = null, tint = colors.warning, modifier = Modifier.size(ROW_ICON))
                    Text(
                        buildAnnotatedString {
                            append(before)
                            withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = colors.text)) { append(figure) }
                            append(after)
                        },
                        style = type.bodySm,
                        color = colors.textMuted,
                    )
                }
            }
            if (prediction.genderAssumed) {
                Text(
                    "Gender not set — using a neutral standard. Set it in Settings for division-correct loads.",
                    style = type.caption,
                    color = colors.textMuted,
                )
            }
        }
    }
}

/** "Race readiness" (ReadinessCard): the status as a dot and a word in its colour, the form figure, and how to taper. */
@Composable
private fun Readiness(readiness: RacePrediction.RaceReadiness) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    val (label, tone) = readinessBadge(readiness.status)
    val hue = if (tone == BadgeTone.Neutral) colors.textMuted else badgeColors(tone, colors).content
    FitaiCard(Modifier.fillMaxWidth(), contentPadding = Spacing.Xxl) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
            CardTitle("Race readiness", LucideIcons.Gauge)
            Text("Your current training form (TSB) and how to taper into race day.", style = type.bodySm, color = colors.textMuted)
            Row(
                Modifier.padding(top = Spacing.Xs),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
            ) {
                Box(Modifier.size(STATUS_DOT).background(hue, CircleShape))
                Text(label, style = type.bodySm.copy(fontWeight = FontWeight.SemiBold), color = hue)
                readiness.tsb?.let { Text("Form ${formatTsb(it)}", style = type.bodySm, color = colors.textMuted) }
            }
            Text(readiness.guidance, style = type.bodySm, color = colors.textMuted)
        }
    }
}

@Composable
private fun Segments(prediction: RacePrediction) {
    val colors = FitaiTheme.colors
    FitaiCard(Modifier.fillMaxWidth(), contentPadding = Spacing.Xxl) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Md)) {
            Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
                CardTitle("Segment breakdown")
                Text("8 runs and 8 stations, in race order", style = FitaiTheme.typography.bodySm, color = colors.textMuted)
            }
            Column(verticalArrangement = Arrangement.spacedBy(SEGMENT_GAP)) {
                prediction.segments.forEach { segment ->
                    val run = segment.kind == RacePrediction.SegmentsItem.Kind.Run
                    SplitRow(
                        icon = if (run) LucideIcons.Footprints else LucideIcons.Dumbbell,
                        tint = if (run) colors.textMuted else colors.accentText,
                        label = segment.label,
                        // Where the split came from isn't shown at phone width, as on the web; it is still read out.
                        basis = segmentBasis(segment),
                        split = formatSplit(segment.estimatedSeconds),
                        shaded = run,
                    )
                }
                if (prediction.transitionSeconds > 0) {
                    SplitRow(
                        LucideIcons.Timer,
                        colors.textMuted,
                        "Transitions (roxzone)",
                        null,
                        formatSplit(prediction.transitionSeconds),
                        shaded = true,
                    )
                }
            }
        }
    }
}

@Composable
private fun SplitRow(icon: ImageVector, tint: Color, label: String, basis: String?, split: String, shaded: Boolean) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Row(
        Modifier
            .fillMaxWidth()
            .clip(Radius.Md)
            .background(if (shaded) colors.muted.copy(alpha = RUN_FILL) else Color.Transparent)
            .padding(horizontal = Spacing.Md, vertical = Spacing.Sm)
            .clearAndSetSemantics { contentDescription = listOfNotNull(label, split, basis).joinToString(", ") },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
    ) {
        Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(ROW_ICON))
        Text(
            label,
            style = type.bodySm.copy(fontWeight = FontWeight.Medium),
            color = colors.text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(split, style = type.mono, color = colors.text)
    }
}

private val HEAD_ICON = 20.dp
private val ROW_ICON = 16.dp
private val STATUS_DOT = 10.dp
private val SEGMENT_GAP = 6.dp

/** The web's text-4xl for the finish time. */
private val FINISH_SIZE = 36.sp
private val FINISH_LINE = 40.sp

/** How strongly a run's row is filled (the web's bg-muted/40). */
private const val RUN_FILL = 0.4f
