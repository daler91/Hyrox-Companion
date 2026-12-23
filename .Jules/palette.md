# Palette Journal

## 2026-12-22 - Codebase has excellent baseline accessibility
**Learning:** This codebase already has thorough accessibility: every `size="icon"` Button has aria-label, skip-to-content links exist, `prefers-reduced-motion` is handled globally, landmarks are properly structured, tables in analytics have `<caption>` and `scope` attributes. The two gaps found were in ImportPreviewDialog and Privacy page tables — less frequently audited than interactive components.
**Action:** When auditing, check static/informational tables (legal pages, preview dialogs) alongside interactive components — they're more likely to be missed.
