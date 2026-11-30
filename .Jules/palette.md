# Palette UX Journal

## 2026-11-30 - Semantic HTML for diff displays matters for screen readers
**Learning:** CSS `text-decoration: line-through` is purely visual — screen readers do not announce it. When showing before/after diffs (like plan adjustment proposals), using `<del>` and `<ins>` elements instead of styled `<span>` elements communicates the relationship semantically, so SR users understand which value is being removed and which is replacing it.
**Action:** Always use `<del>`/`<ins>` for diff-style before/after displays, not `line-through` on generic elements. This applies to any surface showing old-vs-new values.
