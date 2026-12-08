# Palette Journal

## 2026-12-08 - Exceptional baseline accessibility
**Learning:** This codebase has world-class accessibility coverage. Every icon-only button has an `aria-label`, every form input has a proper `htmlFor`/`id` label association, charts use `role="img"` with `aria-labelledby`, custom controls (RPE selector, number stepper) use proper ARIA patterns (radiogroup, fieldset/legend), and even transient states like voice recording have `aria-live` regions. The skip-to-content link, `useDocumentTitle` on every page, and `useFocusMainOnRouteChange` are all present. Finding a genuine accessibility gap required looking at secondary flows (Garmin settings).
**Action:** Future Palette runs should skip the standard ARIA/label audit and focus on interaction polish, loading states, or edge-case UX in secondary flows (settings integrations, error recovery, onboarding edge paths).
