# Palette Journal

## 2026-12-16 - Annotation edit is hidden behind timeline card navigation
**Learning:** The annotation form already supported editing mode (Save changes / Cancel edit) via `useAnnotationForm.load()`, but `load` was internal — only the timeline card's Edit button could initiate it via the `editingAnnotation` prop. Users browsing the annotations list inside the dialog had no way to edit without closing the dialog, finding the annotation on the timeline, and clicking Edit from the card. When a component already supports a capability, check that every surface that lists those items can initiate it.
**Action:** When adding list views for editable entities, always include an edit affordance — even if the edit form is nearby. Users expect inline edit from lists.
