# Palette Journal

## 2026-12-18 - ConfirmDialog premature close pattern
**Learning:** When a ConfirmDialog's `onConfirm` both starts a mutation AND closes the dialog (`setPendingId(null)`) in the same handler, the `isPending` loading state the dialog already supports is never visible. The correct pattern (used in RecycleBinCard) keeps the dialog open and closes via `onSettled` or by watching the mutation's `isPending` transition.
**Action:** When adding ConfirmDialog for async actions, never close the dialog synchronously in `onConfirm`. Either pass `onSettled` to the mutation, or use a `useEffect` watching the `isDeleting`/`isPending` prop to close after the mutation settles.
