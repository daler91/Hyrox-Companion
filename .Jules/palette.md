# Palette UX Journal

## 2026-12-23 - Inline character counts must use the shared CharacterCount component
**Learning:** The codebase has a well-designed `CharacterCount` component (`ui/character-count.tsx`) with `aria-live`, sr-only remaining-characters text, and color feedback near the limit. Manual `{length}/{max}` text in a `<p>` bypasses all of that: screen readers never announce the count, and sighted users get no color warning when approaching the limit.
**Action:** Always use the `CharacterCount` component with `aria-describedby` on the paired input. Search for `\.length\}/\d+` to catch manual counts.
