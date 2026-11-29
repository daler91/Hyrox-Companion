# Palette UX Journal

## 2026-11-29 - CharacterCount component consistency
**Learning:** This codebase has exceptional a11y coverage (266 aria-labels across 138 files, skip-to-content, prefers-reduced-motion, live regions). The main UX gaps are inconsistencies: a reusable `CharacterCount` component with proper `aria-live`, sr-only text, and color feedback exists but isn't used everywhere a character limit is enforced. The `GoalDialog` had a manual counter (`{length}/500`) missing these features.
**Action:** When adding character-limited inputs, always use the `CharacterCount` component with `aria-describedby` on the input. Check other dialogs for the same pattern.
