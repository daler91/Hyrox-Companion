# Palette Journal

## 2026-12-25 - Dark mode amber warning classes
**Learning:** This codebase has world-class accessibility (ARIA labels, tooltips, focus management, skip links, reduced motion, live regions). The standard ARIA/label audit found no gaps across 30+ components. Future Palette runs should skip the standard ARIA audit and focus on interaction polish, dark mode consistency, loading/error states, or edge-case UX in secondary flows.
**Action:** When reviewing amber/warning UI, check for missing `dark:` variants. The codebase pattern is `text-amber-700 dark:text-amber-400` for warning text and `bg-amber-50 dark:bg-amber-950` with `text-amber-900 dark:text-amber-100` for warning banners. Nutrition dialogs (ParsedMealReviewSheet, DescribeMealDialog) were the only spots that deviated.
