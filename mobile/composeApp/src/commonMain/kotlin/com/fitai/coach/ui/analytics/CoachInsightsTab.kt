package com.fitai.coach.ui.analytics

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.fitai.coach.ui.components.ButtonSize
import com.fitai.coach.ui.components.ButtonVariant
import com.fitai.coach.ui.components.FitaiButton
import com.fitai.coach.ui.components.FitaiCard
import com.fitai.coach.ui.components.LoadingState
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.markdown.MarkdownText
import com.fitai.coach.ui.session.LocalUserSession
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing

/** The AI's analysis of training so far against the goal (CoachInsightsTab.tsx). */
@Composable
fun CoachInsightsPanel(timeZone: String?, openSettings: () -> Unit) {
    val session = LocalUserSession.current
    val vm = viewModel(key = "coach-insights-${session.userId}") { CoachInsightsViewModel(session.analytics, session.account.user) }
    val state by vm.state.collectAsStateWithLifecycle()
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    FitaiCard(Modifier.fillMaxWidth(), contentPadding = Spacing.Xxl) {
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Lg)) {
            Column(verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                    Icon(LucideIcons.Sparkles, contentDescription = null, tint = colors.accentText, modifier = Modifier.size(HEAD_ICON))
                    Text("Coach Insights", style = type.sectionTitle, color = colors.text, modifier = Modifier.semantics { heading() })
                }
                // The button and when it last ran sit at the card's far edge, under the title at phone width.
                Column(
                    Modifier.align(Alignment.End),
                    horizontalAlignment = Alignment.End,
                    verticalArrangement = Arrangement.spacedBy(Spacing.Xs),
                ) {
                    GenerateButton(state, vm::generate)
                    LastUpdated(state.insights?.generatedAt, state.insights?.stale, timeZone)
                }
                Text(
                    "AI-generated analysis of your training so far and how you're tracking against your goal.",
                    style = type.bodySm,
                    color = colors.textMuted,
                )
            }
            if (state.aiCoachOff) {
                Notice("The AI Coach is turned off. Enable it in Settings to get personalized coach insights.") {
                    FitaiButton("Enable AI Coach", onClick = openSettings, variant = ButtonVariant.Secondary, size = ButtonSize.Sm)
                }
            }
            InsightsBody(state)
        }
    }
}

@Composable
private fun GenerateButton(state: CoachInsightsState, onGenerate: () -> Unit) {
    val (label, icon) = when {
        state.generating -> "Analyzing…" to null
        state.hasInsights -> "Regenerate" to LucideIcons.RefreshCw
        else -> "Generate insights" to LucideIcons.Sparkles
    }
    FitaiButton(
        label,
        onClick = onGenerate,
        variant = if (state.hasInsights) ButtonVariant.Secondary else ButtonVariant.Primary,
        enabled = !state.aiCoachOff,
        loading = state.generating,
        leadingIcon = icon,
    )
}

/** What the card holds: the analysis, or why there isn't one yet. */
@Composable
private fun InsightsBody(state: CoachInsightsState) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    when {
        !state.hasInsights && (state.generating || state.loading) -> LoadingState(
            Modifier.fillMaxWidth().padding(vertical = Spacing.Xxl),
            message = "Reviewing your workouts, plan progress, and goal…",
        )
        !state.hasInsights && state.error != null -> ErrorBox(state.error, small = false)
        // The notice above already says what to do.
        !state.hasInsights && state.aiCoachOff -> Unit
        !state.hasInsights -> AnalyticsEmptyPanel(LucideIcons.Sparkles) {
            Text(
                "Generate a personalized analysis of your progress toward your goal, what's working, and what to focus on next.",
                style = type.bodySm,
                color = colors.textMuted,
                textAlign = TextAlign.Center,
            )
        }
        else -> Column(verticalArrangement = Arrangement.spacedBy(Spacing.Lg)) {
            state.error?.let { ErrorBox(it, small = true) }
            MarkdownText(state.insights?.insights.orEmpty())
        }
    }
}

/** Why the analysis didn't arrive, in a tinted box (the web's border-destructive/30 bg-destructive/5). */
@Composable
internal fun ErrorBox(message: String, small: Boolean) {
    val colors = FitaiTheme.colors
    Text(
        message,
        style = if (small) FitaiTheme.typography.caption else FitaiTheme.typography.bodySm,
        color = colors.danger,
        modifier = Modifier
            .fillMaxWidth()
            .clip(Radius.Lg)
            .background(colors.danger.copy(alpha = ERROR_FILL))
            .border(1.dp, colors.danger.copy(alpha = ERROR_BORDER), Radius.Lg)
            .padding(if (small) Spacing.Md else Spacing.Lg),
    )
}

private val HEAD_ICON = 20.dp
private const val ERROR_FILL = 0.05f
private const val ERROR_BORDER = 0.3f
