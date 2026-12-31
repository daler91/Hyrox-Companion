# Palette's Journal

## 2026-12-30 - Horizontally-scrollable containers need tabIndex={0} for keyboard users
**Learning:** This codebase has excellent a11y coverage (aria-labels on icon buttons, skip-to-content, document titles, reduced-motion, live regions). The gap was in horizontally-scrollable `overflow-x-auto` containers wrapping data tables and charts — keyboard-only users couldn't scroll them because the containers weren't focusable. WCAG 2.1.1 requires all functionality be keyboard-operable.
**Action:** When adding `overflow-x-auto` to any container, also add `tabIndex={0} role="region" aria-label="<description>, scrollable"` and the focus-visible ring classes (`focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md`).
