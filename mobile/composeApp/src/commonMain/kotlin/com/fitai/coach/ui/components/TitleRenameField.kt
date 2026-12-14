package com.fitai.coach.ui.components

import androidx.compose.foundation.layout.Row
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme

/**
 * A workout's title as a field, with save and cancel (EditableWorkoutTitle):
 * what the pencil beside the title turns it into. A blank title can't be
 * saved, and an unchanged one saves nothing.
 */
@Composable
fun TitleRenameField(title: String, onSave: (String) -> Unit, onCancel: () -> Unit, modifier: Modifier = Modifier) {
    var text by rememberSaveable(title) { mutableStateOf(title) }
    val colors = FitaiTheme.colors
    val trimmed = text.trim()
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        FitaiTextField(text, { text = it }, "Workout title", Modifier.weight(1f), showLabel = false)
        IconButton(onClick = { if (trimmed == title) onCancel() else onSave(trimmed) }, enabled = trimmed.isNotEmpty()) {
            Icon(LucideIcons.Check, contentDescription = "Save title", tint = colors.accentText)
        }
        IconButton(onClick = onCancel) {
            Icon(LucideIcons.X, contentDescription = "Cancel renaming", tint = colors.textMuted)
        }
    }
}
