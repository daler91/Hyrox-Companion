package com.fitai.coach.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Sizes
import com.fitai.coach.ui.theme.Spacing

/**
 * A choice of one from a short list, drawn as the web's Select: a field
 * showing the current choice behind an optional [leadingIcon], with a chevron
 * at its end, that opens a menu of the [options] (each a value and its words).
 *
 * The [label] sits above the field, as a text field's does; with [showLabel]
 * off it is only spoken (the timeline's plan and status pickers, where the
 * choice itself says what the field is). [fill] off makes the field only as
 * wide as its choice, for a picker that shares a row. While nothing is chosen
 * (no option is the [value]) the field shows its [placeholder], muted.
 */
@Composable
fun <T> FitaiSelect(
    value: T,
    options: List<Pair<T, String>>,
    onChange: (T) -> Unit,
    label: String,
    modifier: Modifier = Modifier,
    showLabel: Boolean = true,
    leadingIcon: ImageVector? = null,
    fill: Boolean = true,
    placeholder: String = "",
) {
    val colors = FitaiTheme.colors
    val typography = FitaiTheme.typography
    var open by remember { mutableStateOf(false) }
    val chosen = options.firstOrNull { it.first == value }?.second
    val current = chosen ?: placeholder
    Column(modifier, verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
        if (showLabel) Text(label, style = typography.bodySm.copy(fontWeight = typography.button.fontWeight), color = colors.text)
        Box {
            Row(
                (if (fill) Modifier.fillMaxWidth() else Modifier)
                    .heightIn(min = Sizes.Input)
                    .clip(Radius.Md)
                    .border(1.dp, colors.borderStrong, Radius.Md)
                    .clickable(role = Role.DropdownList, onClickLabel = "choose") { open = true }
                    // Spoken as one thing: what the field is, then what it is set to.
                    .semantics { contentDescription = "$label, $current" }
                    .padding(horizontal = Spacing.Md),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
            ) {
                leadingIcon?.let { Icon(it, contentDescription = null, tint = colors.text, modifier = Modifier.size(SELECT_ICON)) }
                Text(
                    current,
                    style = typography.bodySm,
                    color = if (chosen == null) colors.textMuted else colors.text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = if (fill) Modifier.weight(1f) else Modifier,
                )
                Icon(LucideIcons.ChevronDown, contentDescription = null, tint = colors.textMuted, modifier = Modifier.size(SELECT_ICON))
            }
            DropdownMenu(
                expanded = open,
                onDismissRequest = { open = false },
                shape = Radius.Md,
                containerColor = colors.card,
                border = BorderStroke(1.dp, colors.border),
            ) {
                options.forEach { (option, words) ->
                    DropdownMenuItem(
                        text = { Text(words, style = typography.bodySm, color = colors.text) },
                        onClick = {
                            open = false
                            onChange(option)
                        },
                        // An option says whether it is the current one, as the web's does.
                        modifier = Modifier.semantics { selected = option == value },
                        trailingIcon = if (option == value) {
                            { SelectedMark() }
                        } else {
                            null
                        },
                    )
                }
            }
        }
    }
}

/** The tick on the menu's current choice; the option itself says it is selected. */
@Composable
private fun SelectedMark() {
    Icon(LucideIcons.Check, contentDescription = null, tint = FitaiTheme.colors.text, modifier = Modifier.size(SELECT_ICON))
}

private val SELECT_ICON = 16.dp
