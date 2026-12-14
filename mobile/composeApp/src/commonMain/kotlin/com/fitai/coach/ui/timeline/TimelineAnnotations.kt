package com.fitai.coach.ui.timeline

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.fitai.coach.core.api.generated.TimelineAnnotation
import com.fitai.coach.core.data.AnnotationDraft
import com.fitai.coach.ui.components.ButtonVariant
import com.fitai.coach.ui.components.FitaiBadge
import com.fitai.coach.ui.components.FitaiBottomSheet
import com.fitai.coach.ui.components.FitaiButton
import com.fitai.coach.ui.components.FitaiDateField
import com.fitai.coach.ui.components.FitaiDialog
import com.fitai.coach.ui.components.FitaiSelect
import com.fitai.coach.ui.components.FitaiTextField
import com.fitai.coach.ui.components.badgeColors
import com.fitai.coach.ui.format.mediumDate
import com.fitai.coach.ui.icons.generated.LucideIcons
import com.fitai.coach.ui.theme.FitaiTheme
import com.fitai.coach.ui.theme.Radius
import com.fitai.coach.ui.theme.Spacing

/** The kinds of note the editor offers, in the web's order. */
val ANNOTATION_TYPES: List<TimelineAnnotation.Type> = listOf(
    TimelineAnnotation.Type.Injury,
    TimelineAnnotation.Type.Illness,
    TimelineAnnotation.Type.Travel,
    TimelineAnnotation.Type.Rest,
)

/** The longest note the server keeps. */
const val MAX_ANNOTATION_NOTE = 500

/** Why a note can't be saved yet, or null when it can. */
fun annotationProblem(draft: AnnotationDraft): String? = when {
    draft.startDate.isBlank() || draft.endDate.isBlank() -> "Pick a start and an end date."
    draft.endDate < draft.startDate -> "The end date can't be before the start date."
    else -> null
}

/** The icon each kind of note carries (AnnotationTypeIcon); a rest block shares the heart until it has one of its own. */
fun annotationIcon(type: TimelineAnnotation.Type): ImageVector = when (type) {
    TimelineAnnotation.Type.Illness -> LucideIcons.Stethoscope
    TimelineAnnotation.Type.Travel -> LucideIcons.Plane
    else -> LucideIcons.Heart
}

/** A note's kind as the web's tinted, outlined badge behind its icon. */
@Composable
private fun AnnotationBadge(type: TimelineAnnotation.Type) {
    val tone = annotationTone(type)
    val edge = badgeColors(tone, FitaiTheme.colors).content.copy(alpha = NOTE_BADGE_BORDER)
    FitaiBadge(annotationLabel(type), Modifier.border(1.dp, edge, NoteBadgeShape), tone = tone, icon = annotationIcon(type))
}

/** The badge's own 6 dp corners, for the border drawn round it. */
private val NoteBadgeShape = RoundedCornerShape(6.dp)
private const val NOTE_BADGE_BORDER = 0.3f

/** A note's badge, the days it covers, and what was written. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AnnotationSummary(annotation: TimelineAnnotation, modifier: Modifier = Modifier, range: String = annotationRange(annotation)) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    Column(modifier, verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(Spacing.Sm),
            verticalArrangement = Arrangement.spacedBy(Spacing.Xs),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            AnnotationBadge(annotation.type)
            Text(range, style = type.caption, color = colors.textMuted)
        }
        annotation.note?.takeIf { it.isNotBlank() }?.let { Text(it, style = type.bodySm, color = colors.text) }
    }
}

/**
 * A note on the day it starts (TimelineAnnotationCard): a quiet box with its
 * kind's colour down the leading edge, and edit and delete at the other.
 */
@Composable
fun AnnotationCard(annotation: TimelineAnnotation, onEdit: () -> Unit, onDelete: () -> Unit) {
    val colors = FitaiTheme.colors
    val label = annotationLabel(annotation.type)
    val stripe = badgeColors(annotationTone(annotation.type), colors).content
    var confirming by rememberSaveable { mutableStateOf(false) }
    Row(
        Modifier
            .fillMaxWidth()
            .clip(Radius.Md)
            .background(colors.muted.copy(alpha = ANNOTATION_FILL))
            .border(1.dp, colors.border, Radius.Md)
            .drawBehind { drawRect(stripe, size = Size(NOTE_STRIPE.toPx(), size.height)) }
            .padding(start = Spacing.Md + NOTE_STRIPE, top = Spacing.Xs, bottom = Spacing.Xs),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        AnnotationSummary(annotation, Modifier.weight(1f).padding(vertical = Spacing.Sm))
        IconButton(onClick = onEdit) { NoteIcon(LucideIcons.Pencil, "Edit $label annotation") }
        IconButton(onClick = { confirming = true }) { NoteIcon(LucideIcons.Trash, "Delete $label annotation") }
    }
    if (confirming) DeleteAnnotationDialog(label, onConfirm = onDelete, onDismiss = { confirming = false })
}

/** A note's edit or delete icon, named for a screen reader. */
@Composable
private fun NoteIcon(icon: ImageVector, description: String) {
    Icon(icon, contentDescription = description, tint = FitaiTheme.colors.text, modifier = Modifier.size(NOTE_ICON))
}

private val NOTE_STRIPE = 4.dp
private val NOTE_ICON = 16.dp

/** The web's bg-muted/20. */
const val ANNOTATION_FILL = 0.2f

@Composable
private fun DeleteAnnotationDialog(label: String, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    FitaiDialog(
        title = "Delete annotation?",
        text = "The $label annotation will be removed from your timeline.",
        confirmLabel = "Delete",
        onConfirm = {
            onDismiss()
            onConfirm()
        },
        onDismiss = onDismiss,
        destructive = true,
    )
}

/** What the note sheet can do: save a new note or the one being edited ([id] null for a new one), and delete one. */
data class AnnotationActions(val onSave: (id: String?, draft: AnnotationDraft) -> Unit, val onDelete: (id: String) -> Unit)

/**
 * "Training annotations" (AnnotationsDialog): the form for a new note, or
 * for [editing] one a card opened, then every note there is, each with its
 * delete.
 */
@Composable
fun AnnotationSheet(
    editing: TimelineAnnotation?,
    startDate: String,
    existing: List<TimelineAnnotation>,
    actions: AnnotationActions,
    onDismiss: () -> Unit,
) {
    val colors = FitaiTheme.colors
    val type = FitaiTheme.typography
    FitaiBottomSheet(onDismissRequest = onDismiss) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = Spacing.Lg).padding(bottom = Spacing.Lg),
            verticalArrangement = Arrangement.spacedBy(Spacing.Lg),
        ) {
            Box(Modifier.fillMaxWidth()) {
                Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
                    Text(
                        "Training annotations",
                        style = type.h3,
                        color = colors.text,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.fillMaxWidth().semantics { heading() },
                    )
                    Text(
                        "Mark periods where injury, illness, travel, or rest affected your training " +
                            "so charts and future reviews have the context.",
                        style = type.bodySm,
                        color = colors.textMuted,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                // In the corner beside the title, as the web's dialog has it.
                IconButton(onClick = onDismiss, modifier = Modifier.align(Alignment.TopEnd).offset(x = Spacing.Md, y = -Spacing.Md)) {
                    NoteIcon(LucideIcons.X, "Close")
                }
            }
            AnnotationForm(editing, startDate, actions.onSave)
            Column(verticalArrangement = Arrangement.spacedBy(Spacing.Sm)) {
                Text(
                    "Existing annotations",
                    style = type.bodySm.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.text,
                    modifier = Modifier.semantics { heading() },
                )
                if (existing.isEmpty()) {
                    Text(
                        "No annotations yet.",
                        style = type.bodySm,
                        color = colors.textMuted,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.fillMaxWidth().padding(vertical = Spacing.Lg),
                    )
                }
                existing.forEach { annotation -> ExistingAnnotation(annotation, onDelete = { actions.onDelete(annotation.id) }) }
            }
        }
    }
}

/** The bordered form: what kind, the days it covers side by side, an optional note with its count, and saving it. */
@Composable
private fun AnnotationForm(editing: TimelineAnnotation?, startDate: String, onSave: (id: String?, draft: AnnotationDraft) -> Unit) {
    val colors = FitaiTheme.colors
    // "Cancel edit" goes back to a new note without closing the sheet.
    var editingId by rememberSaveable { mutableStateOf(editing?.id) }
    var kind by rememberSaveable { mutableStateOf(editing?.type?.takeIf { it in ANNOTATION_TYPES } ?: TimelineAnnotation.Type.Injury) }
    var start by rememberSaveable { mutableStateOf(editing?.startDate ?: startDate) }
    var end by rememberSaveable { mutableStateOf(editing?.endDate ?: startDate) }
    var note by rememberSaveable { mutableStateOf(editing?.note.orEmpty()) }
    val draft = AnnotationDraft(kind, start, end, note)
    val problem = annotationProblem(draft)
    Column(
        Modifier.fillMaxWidth().border(1.dp, colors.border, Radius.Lg).padding(Spacing.Md),
        verticalArrangement = Arrangement.spacedBy(Spacing.Md),
    ) {
        if (editingId != null) {
            Text(
                "Edit annotation",
                style = FitaiTheme.typography.bodySm.copy(fontWeight = FontWeight.SemiBold),
                color = colors.text,
                modifier = Modifier.semantics { heading() },
            )
        }
        FitaiSelect(kind, ANNOTATION_TYPES.map { it to annotationLabel(it) }, { kind = it }, "Type")
        Row(horizontalArrangement = Arrangement.spacedBy(Spacing.Md)) {
            FitaiDateField(start, { picked ->
                start = picked
                if (end < picked) end = picked
            }, "Start", Modifier.weight(1f), display = ::mediumDate)
            FitaiDateField(end, { end = it }, "End", Modifier.weight(1f), minDate = start.ifBlank { null }, display = ::mediumDate)
        }
        problem?.takeIf { start.isNotBlank() && end.isNotBlank() }?.let {
            Text(it, style = FitaiTheme.typography.bodySm, color = colors.danger)
        }
        Column(verticalArrangement = Arrangement.spacedBy(Spacing.Xs)) {
            FitaiTextField(
                note,
                { note = it.take(MAX_ANNOTATION_NOTE) },
                "Note (optional)",
                placeholder = "Calf strain during sled push",
                singleLine = false,
                minLines = NOTE_LINES,
            )
            Text(
                "${note.length}/$MAX_ANNOTATION_NOTE",
                style = FitaiTheme.typography.caption,
                color = colors.textMuted,
                textAlign = TextAlign.End,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        FitaiButton(
            if (editingId == null) "Add annotation" else "Save changes",
            onClick = { onSave(editingId, draft) },
            enabled = problem == null,
            modifier = Modifier.fillMaxWidth(),
        )
        if (editingId != null) {
            FitaiButton("Cancel edit", onClick = { editingId = null }, variant = ButtonVariant.Ghost, modifier = Modifier.fillMaxWidth())
        }
    }
}

/** A note in the sheet's list: what the card shows of it, and its delete. */
@Composable
private fun ExistingAnnotation(annotation: TimelineAnnotation, onDelete: () -> Unit) {
    val colors = FitaiTheme.colors
    val label = annotationLabel(annotation.type)
    var confirming by rememberSaveable(annotation.id) { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().border(1.dp, colors.border, Radius.Sm).padding(start = Spacing.Md, top = Spacing.Xs, bottom = Spacing.Xs),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        AnnotationSummary(annotation, Modifier.weight(1f).padding(vertical = Spacing.Sm), annotationListRange(annotation))
        IconButton(onClick = { confirming = true }) { NoteIcon(LucideIcons.Trash, "Delete $label annotation") }
    }
    if (confirming) DeleteAnnotationDialog(label, onConfirm = onDelete, onDismiss = { confirming = false })
}

/** The web's three-row note box. */
private const val NOTE_LINES = 3
