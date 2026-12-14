package com.fitai.coach.ui.workout

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import com.fitai.coach.ui.components.FitaiBottomSheet
import com.fitai.coach.ui.components.FitaiButton
import com.fitai.coach.ui.components.FitaiTextField
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Spacing

/**
 * The heart rate, duration and distance a MAF test is scored from (MafTestForm),
 * seeded from the run when tagging and from the saved test when correcting.
 * Distance is typed in the athlete's unit.
 */
@Composable
fun MafFormSheet(
    initial: MafForm,
    tagged: Boolean,
    distanceUnit: String?,
    saving: Boolean,
    onSave: (MafForm) -> Unit,
    onDismiss: () -> Unit,
) {
    var form by remember { mutableStateOf(initial) }
    var error by remember { mutableStateOf<String?>(null) }
    val whole = KeyboardOptions(keyboardType = KeyboardType.Number)
    val decimal = KeyboardOptions(keyboardType = KeyboardType.Decimal)
    // A field changed since the last try clears its complaint.
    val edit = { next: MafForm ->
        form = next
        error = null
    }
    FitaiBottomSheet(onDismissRequest = onDismiss) {
        Column(
            Modifier.padding(horizontal = Spacing.Lg).verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(Spacing.Md),
        ) {
            Text(if (tagged) "Edit MAF test" else "Tag as MAF test", style = FitaiTheme.typography.h3, color = FitaiTheme.colors.text)
            Text(
                "Enter the heart rate, duration, and distance for this run. Leave a field blank if you don't have it — " +
                    "an average heart rate is needed for a compliance score.",
                style = FitaiTheme.typography.bodySm,
                color = FitaiTheme.colors.textMuted,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Md)) {
                FitaiTextField(
                    form.avgHr,
                    { edit(form.copy(avgHr = it)) },
                    "Avg heart rate (bpm)",
                    Modifier.weight(1f),
                    placeholder = "$MIN_HEART_RATE–$MAX_HEART_RATE",
                    keyboardOptions = whole,
                )
                FitaiTextField(
                    form.maxHr,
                    { edit(form.copy(maxHr = it)) },
                    "Max heart rate (bpm)",
                    Modifier.weight(1f),
                    placeholder = "optional",
                    keyboardOptions = whole,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Md)) {
                FitaiTextField(form.duration, {
                    edit(form.copy(duration = it))
                }, "Duration (mm:ss)", Modifier.weight(1f), placeholder = "28:30")
                FitaiTextField(
                    form.distance,
                    { edit(form.copy(distance = it)) },
                    "Distance (${if (distanceUnit == "miles") "mi" else "km"})",
                    Modifier.weight(1f),
                    placeholder = "optional",
                    keyboardOptions = decimal,
                )
            }
            error?.let {
                Text(
                    it,
                    style = FitaiTheme.typography.bodySm,
                    color = FitaiTheme.colors.danger,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
            FitaiButton(
                if (tagged) "Save changes" else "Tag as MAF test",
                onClick = {
                    error = form.error(distanceUnit)
                    if (error == null) onSave(form)
                },
                enabled = !saving,
                loading = saving,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}
