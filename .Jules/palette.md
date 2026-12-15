# Palette Journal

## 2026-12-15 - aria-describedby gap in Settings metric inputs
**Learning:** PreferenceSelectRow and PreferenceSwitchRow already link their description text to the control via `aria-describedby`, but the HealthMetricsCard MetricRow and BodyCompositionCard inline inputs followed an older pattern without it. Screen readers read description text only when it's linked — visual proximity isn't enough.
**Action:** When adding a new form row with helper text, follow the PreferenceRows pattern: give the description an id and link it via `aria-describedby` on the input.
