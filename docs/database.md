# Database Layer

## Overview

The fitai.coach app uses **PostgreSQL** as its primary datastore, accessed through the **Drizzle ORM** for type-safe query building. A separate (optional) **pgvector**-enabled database handles vector embeddings for the RAG-based AI coaching pipeline. The schema is defined in TypeScript using Drizzle's `pgTable` builder, and migrations are managed by Drizzle Kit.

Key technology choices:

- **Drizzle ORM** (`drizzle-orm/node-postgres`) -- type-safe schema, query builder, and migration tooling
- **node-postgres (`pg`)** -- connection pooling for both the main database and the vector database
- **pgvector** -- PostgreSQL extension for storing and querying high-dimensional embedding vectors
- **pg_trgm** -- PostgreSQL extension behind the trigram indexes for typo-tolerant food search (migration `0074`)
- **drizzle-zod** -- automatic Zod validation schema generation from Drizzle table definitions
- **drizzle-kit** -- CLI for generating and running SQL migrations

---

## Schema Tables

All table definitions live in `shared/schema/tables.ts` (~2,400 lines, 44 tables plus their Drizzle relations); the eight nutrition tables are summarized under [Nutrition tables](#nutrition-tables) below and documented column-by-column in [Nutrition & Fuelling § Data model](nutrition.md#3-data-model). It is one file in the modular `shared/schema/` directory, which also contains `enums.ts`, `exercises.ts` (the 200+ `EXERCISE_DEFINITIONS`), `deviceActivity.ts` (the `DeviceActivitySnapshot` shape stored in `workout_logs.device_activity`), `sessionStream.ts` (the `SessionStreamSamples` shape stored in `workout_log_streams.samples`), `nutrition.ts` (the nutrition module's request/response contracts), `micros.ts` (micronutrient display metadata, re-exported through `nutrition.ts`), `structureLint.ts`, `zod.ts` (a patched `zod` instance plus the `drizzle-zod` schema factory), `index.ts` (barrel re-export), and `types.ts`. `types.ts` was split into a `types/` subdirectory of nineteen modules — `ai.ts`, `analytics.ts`, `analyticsRequests.ts`, `annotations.ts`, `athleteFacts.ts`, `coachRequests.ts`, `coaching.ts`, `connections.ts`, `native.ts`, `planProposals.ts`, `plans.ts`, `plansRequests.ts`, `recovery.ts`, `recycleBin.ts`, `requests.ts`, `sessionGrades.ts`, `users.ts`, `workouts.ts`, `workoutsRequests.ts` — and `types.ts` is now just a barrel that re-exports them.

Most tables use `varchar(255)` primary keys with `gen_random_uuid()` defaults; a few (`rate_limit_buckets`, `server_runtime_cache`) use a `text` key, and `idempotency_keys` / `structured_exercise_health_counters` use composite primary keys.

### users

User accounts and preferences.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `email` | `varchar(255)` | UNIQUE, nullable |
| `first_name` | `varchar(255)` | nullable |
| `last_name` | `varchar(255)` | nullable |
| `profile_image_url` | `varchar(255)` | nullable |
| `weight_unit` | `varchar(255)` | default `'kg'` |
| `distance_unit` | `varchar(255)` | default `'km'` |
| `user_timezone` | `varchar(64)` | NOT NULL, default `'UTC'` — IANA name, auto-detected client-side; drives the per-user local-time crons |
| `weekly_goal` | `integer` | default `5` |
| `meal_schedule` | `integer` | default `4` — how many eating meals/day the per-meal fuel targets split across (3, 4 or 5) |
| `email_notifications` | `boolean` | default `false` — **master** email toggle (GDPR opt-in) |
| `email_weekly_summary` | `boolean` | default `false` — per-type toggle for the weekly training summary |
| `email_missed_reminder` | `boolean` | default `false` — per-type toggle for the missed-workout reminder |
| `show_adherence_insights` | `boolean` | default `true` — UI toggle for displaying plan-adherence insights |
| `ai_coach_enabled` | `boolean` | default `false` — **AI consent gate**; no workout data is sent to an AI provider while this is `false` |
| `coach_auto_apply_plan_changes` | `boolean` | default `false` — apply conversational plan proposals immediately instead of waiting for an explicit Apply |
| `training_style_id` | `text` | default `'balanced_default'` |
| `training_style_previous_id` | `text` | nullable — the style before the last change, written by the server (never taken from the client) |
| `training_style_changed_at` | `timestamp with time zone` | nullable — when the style last changed, written by the server |
| `training_style_recompute_now` | `boolean` | default `false` |
| `onboarding_completed` | `boolean` | NOT NULL, default `false` |
| `division` | `varchar(16)` | default `'open'` — HYROX division; drives station load standards and Race Predictor benchmarks |
| `gender` | `varchar(32)` | nullable — `male`/`female`/`prefer_not_to_say`; null ≡ not answered, treated as `prefer_not_to_say` by the predictor. Widened from 16 in `0102`: `prefer_not_to_say` is 17 characters |
| `age` | `integer` | nullable — general athlete age for the Race Predictor cohort; distinct from `maf_age` |
| `bodyweight_kg` | `real` | nullable — canonical kg (formula input, not a display unit; see [ADR: Units](adr-units.md)) |
| `height_cm` | `real` | nullable — canonical cm |
| `resting_hr` | `integer` | nullable — bpm; training-load baseline |
| `max_hr` | `integer` | nullable — bpm; falls back to age-estimated (Tanaka) when unset |
| `ftp` | `integer` | nullable — cycling FTP in watts; power TSS is skipped when unset, and for any session that is not a ride |
| `activity_level` | `varchar(24)` | nullable — Mifflin–St Jeor multiplier bucket (`sedentary`/`light`/`moderate`/`active`/`very_active`) |
| `weight_goal_direction` | `varchar(16)` | nullable — `lose`/`maintain`/`gain`; null ⇒ no calorie adjustment |
| `weight_goal_rate_kg_per_week` | `real` | nullable — magnitude only; the sign comes from `weight_goal_direction` |
| `training_constraints` | `text` | nullable — the older free-text note of injuries, equipment and scheduling limits, from before the [athlete card](#athlete_facts). Still read by the coach until the athlete moves it onto the card (Settings, or generating a plan with the wizard's box) or removes it; the client only ever clears it, though `PATCH /api/v1/preferences` still accepts a string |
| `maf_age` | `integer` | nullable |
| `maf_injury_illness_medication` | `boolean` | nullable |
| `maf_consistency` | `text` | nullable |
| `maf_trend` | `text` | nullable |
| `maf_category` | `text` | nullable — Maffetone's 180-Formula category answered directly; null ⇒ only the legacy proxy questions above were answered |
| `maf_hr_data_available` | `boolean` | nullable |
| `maf_hr` | `integer` | nullable |
| `maf_baseline_test_scheduled_at` | `timestamp with time zone` | nullable |
| `is_auto_coaching` | `boolean` | default `false` |
| `last_weekly_summary_at` | `timestamp` | nullable |
| `last_missed_reminder_at` | `timestamp` | nullable |
| `email_weekly_review_reminder` | `boolean` | default `false` — per-type toggle for the Sunday-evening weekly review reminder |
| `email_today_session` | `boolean` | default `false` — per-type toggle for the session brief |
| `email_analysis_digest` | `boolean` | default `false` — per-type toggle for the stored-analysis digest |
| `notify_hour` | `integer` | default `7`, CHECK `0..23` — the athlete's default send hour, local (`users_notify_hour_check`) |
| `notify_hour_weekly_summary` | `integer` | nullable, CHECK `0..23` — send hour for this email alone; null follows `notify_hour` |
| `notify_hour_missed_reminder` | `integer` | nullable, CHECK `0..23` — as above |
| `notify_hour_weekly_review_reminder` | `integer` | nullable, CHECK `0..23` — as above, but null follows the Sunday-evening hour (17) rather than `notify_hour` |
| `notify_hour_today_session` | `integer` | nullable, CHECK `0..23` — as above; from 12 on, the brief covers tomorrow's session |
| `notify_hour_analysis_digest` | `integer` | nullable, CHECK `0..23` — as above |
| `last_weekly_review_reminder_at` | `timestamp` | nullable — claim ledger |
| `last_today_session_at` | `timestamp` | nullable — claim ledger |
| `last_analysis_digest_at` | `timestamp` | nullable — claim ledger; also the "newer than" anchor for the digest |
| `push_refuel_reminder` | `boolean` | default `false` — opt-in push nudge for post-workout recovery fuel |
| `push_logging_reminder` | `boolean` | default `false` — opt-in 20:00-local push nudge when nothing has been logged |
| `last_refuel_reminder_at` | `timestamp` | nullable |
| `last_logging_reminder_at` | `timestamp` | nullable |
| `erasure_requested_at` | `timestamp with time zone` | nullable — stamped when [account erasure](operations/account-erasure.md) starts; withdrawn (`clearErasureRequest`) only by the run that wrote it, when that run fails before the Clerk identity is deleted; otherwise it goes with the row |
| `created_at` | `timestamp` | default `now()` |
| `updated_at` | `timestamp` | default `now()` |

One index besides the PK and the `email` UNIQUE: `idx_users_user_timezone` on (`user_timezone`), for the missed-day sweep's per-timezone read (PF16, migration `0122`). Six CHECK constraints, one per send-hour column:
`users_notify_hour_check` plus `users_notify_hour_<kind>_check` for each override above.

**Consent columns.** The email and AI boolean columns above default to `false` at the DB layer so new accounts are opted-out of every third-party data flow by default. The application reads them as follows:

- No email is ever sent unless `email_notifications = true` **and** the per-type toggle for the category is `true`. The scheduler in `server/emailScheduler.ts` enforces both checks.
- Each category's send hour is resolved by `resolveNotifyHour()` in `shared/notifyHours.ts` — the one place the override → `notify_hour` → `07:00` fallback chain lives, shared by the scheduler and the Settings form.
- No AI provider call is issued unless `ai_coach_enabled = true`. The auto-coach service short-circuits (`server/services/coachService.ts`) and the chat / parsing routes check the flag before composing a prompt.

---


### user_training_style

Historical training-style selections per user. `updateUserPreferences` (`server/storage/users.ts`) appends a row in the same transaction as the update whenever a preferences save changes the effective style (a null style counts as `balanced_default`): `source` is `onboarding` while `users.onboarding_completed` is still false and `settings` afterwards, and `effective_date` is the athlete's local date. A save that keeps the same style writes nothing. Read by the GDPR data export.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE |
| `style` | `text` | NOT NULL |
| `effective_date` | `date` | NOT NULL |
| `source` | `text` | NOT NULL, CHECK in (`onboarding`, `settings`, `migration_default`) |
| `created_at` | `timestamp` | default `now()` |

**Indexes:**
- `idx_user_training_style_user_effective` on (`user_id`, `effective_date`)

**Migration default behavior:** existing users without an explicit style history receive one backfilled row with:
- `style = COALESCE(users.training_style_id, 'balanced_default')`
- `effective_date = CURRENT_DATE` (migration run date)
- `source = 'migration_default'`

### maf_profile

Versioned MAF heart-rate profile snapshots for reproducible calculations.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE |
| `base_hr` | `integer` | NOT NULL |
| `adjustment` | `integer` | NOT NULL, default `0` |
| `final_hr` | `integer` | NOT NULL, CHECK `final_hr > 0` (`maf_profile_final_hr_positive_check`) |
| `reason` | `text` | nullable |
| `phase` | `text` | nullable |
| `strict_mode` | `boolean` | NOT NULL, default `false` |
| `version` | `integer` | NOT NULL, default `1` |
| `calculated_at` | `timestamp with time zone` | NOT NULL, default `now()` |
| `created_at` | `timestamp` | default `now()` |

**Indexes:**
- `idx_maf_profile_user_calculated` on (`user_id`, `calculated_at`) -- composite

### maf_test_results

Versioned MAF test executions and output metrics.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE |
| `protocol_type` | `text` | NOT NULL |
| `conditions` | `jsonb` | nullable |
| `metrics` | `jsonb` | nullable |
| `notes` | `text` | nullable |
| `version` | `integer` | NOT NULL, default `1` |
| `created_at` | `timestamp` | default `now()` |

**Indexes:**
- `idx_maf_test_results_user_created` on (`user_id`, `created_at`) -- composite

### maf_workout_analysis

Versioned workout-level MAF compliance and action recommendations.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE |
| `workout_log_id` | `varchar(255)` | nullable, FK -> `workout_logs.id` ON DELETE SET NULL |
| `compliance_pct` | `integer` | nullable, CHECK `0..100` (`maf_workout_analysis_compliance_pct_range_check`) |
| `classification` | `text` | nullable |
| `next_action` | `text` | nullable |
| `analysis_details` | `jsonb` | nullable |
| `version` | `integer` | NOT NULL, default `1` |
| `created_at` | `timestamp` | default `now()` |

**Indexes:**
- `idx_maf_workout_analysis_user_created` on (`user_id`, `created_at`) -- composite
- `idx_maf_workout_analysis_workout_log_id` on (`workout_log_id`)


### training_plans

Multi-week training plans, either imported from CSV or generated by AI.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE |
| `name` | `text` | NOT NULL |
| `source_file_name` | `text` | nullable |
| `total_weeks` | `integer` | NOT NULL |
| `goal` | `text` | nullable |
| `start_date` | `date` | nullable |
| `end_date` | `date` | nullable |
| `race_date` | `date` | nullable — the athlete's true race day, kept separate from `end_date` because scheduling Monday-aligns the latter |
| `retired_on` | `date` | nullable — plan lifecycle; see below |
| `generation_status` | `text` | NOT NULL, default `'ready'` |
| `generation_error` | `text` | nullable |
| `generation_started_at` | `timestamp` | nullable, default `now()` |
| `engine_state` | `jsonb` | nullable -- the workout engine's memory of the plan: the run fitness its paces were written against, the logged workouts it has already adapted the plan to, and the sessions that never happened it has already followed, with the loads each one held so the hold can be taken back (`server/services/workoutEngine/adaptation.ts`). Server-managed; NULL for a plan made before the engine existed or imported by hand, until the first adaptation pass initialises it (migration `0103`) |

`retired_on` is a half-open cutoff: the plan is the athlete's active plan for
every date **before** it, and invisible from that date onwards. NULL means live.
It is how an athlete switches goals mid-block — the weeks they walk away from
stop counting towards adherence and stop being swept to `missed`, while the
weeks they actually trained keep their real status and still resolve for a past
date. Written by the supersede step of plan generation and by
`PATCH /api/v1/plans/:id/retirement`, and always clamped forward to the
athlete's own today. The predicates live in `server/storage/planRetirement.ts`.
The timeline, the missed sweep and the adherence denominator apply that rule,
and so do the weekly review (`getPlanDaysByDateRange`), the weekly summary
email's counts (`getWeeklyStats`) and the per-meal fuel targets
(`getPlannedDaysForDate`) through `planDayWithinPlanLifetime()`, so a retired
plan's remaining `planned` days are never counted beside the new plan's (AI17,
CODEBASE_ANALYSIS_2026-10-03).

**Constraints:**
- `training_plans_generation_status_check`: `generation_status IN ('pending', 'generating', 'ready', 'failed')`

**Indexes:**
- `idx_training_plans_user_id` on (`user_id`)
- `uq_training_plans_user_in_flight` -- partial UNIQUE on (`user_id`) where `generation_status IN ('pending', 'generating')` (migration `0091`): at most one in-flight AI generation per athlete; see [Indexing Strategy](#indexing-strategy)

---

### plan_days

Individual workout days within a training plan.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `plan_id` | `varchar(255)` | NOT NULL, FK -> `training_plans.id` ON DELETE CASCADE |
| `week_number` | `integer` | NOT NULL — the plan week the session sits in: `schedulePlan` lays week W's sessions out from week 1's Monday (`training_plans.start_date`), and every write that gives a day a new date also sets the week and weekday of that date (`planSlotForMove`, `server/storage/planSlot.ts`). Moves used to change the date alone; migration `0117` repairs the days moved before that (its verification query is in [pending-manual-steps.md](operations/pending-manual-steps.md)) |
| `day_name` | `text` | NOT NULL — the weekday of that slot, kept with the date as above |
| `focus` | `text` | NOT NULL |
| `main_workout` | `text` | NOT NULL |
| `accessory` | `text` | nullable |
| `notes` | `text` | nullable |
| `scheduled_date` | `date` | nullable |
| `status` | `text` | default `'planned'` |
| `ai_source` | `text` | nullable |
| `ai_rationale` | `text` | nullable — auto-coach prescriptive rationale for the day |
| `ai_note_updated_at` | `timestamp with time zone` | nullable |
| `ai_inputs_used` | `jsonb` | nullable — typed `CoachNoteInputs`, the inputs that produced the rationale |
| `expected_duration_min` | `integer` | nullable — the athlete's expected session length (minutes); drives per-session fuelling targets before the workout is logged |
| `expected_rpe` | `integer` | nullable — the athlete's expected intensity (RPE 1–10), same purpose |
| `planned_time_of_day_min` | `integer` | nullable — planned local start, minutes from midnight (0–1439); picks the pre/recovery meals in the per-meal fuel targets, null falls back to a morning session |
| `skip_reason` | `text` | nullable — why a skipped day was skipped; cleared on any transition away from `skipped` |
| `priority` | `text` | nullable — the session's tier (`key`, `supporting`, `optional`). The workout engine stamps it on generated plans and the athlete can set it; null means "not set", and readers infer a tier from the day's title (`resolveSessionPriority()` in `shared/sessionPriority.ts`). Rest days have no tier |
| `recovery` | `text` | nullable — what happened after the session was missed: `folded` (moved to another day in full), `shortened` (moved and cut down), or `let_go` (the athlete decided not to make it up; it stays `missed`). `let_go` only counts while the day is `missed`: readers ignore it on any other status, the plan-day status routes clear it when the day leaves `missed`, and the nightly missed sweep drops it from a day that is missed again |
| `missed_on` | `date` | nullable — the date the session was originally on when it was missed, kept when recovery moves it so the card can say where it came from |
| `recovery_undo` | `jsonb` | nullable — typed `PlanDayRecoveryUndo` (`shared/schema/types/recovery.ts`): what the last fold or shorten changed, so the athlete can take it back — the day's date, status, `recovery` and `missed_on` before the move, the sets a shorten dropped (whole rows) or scaled (before and after), the notes and `expected_duration_min` it rewrote, and the undo it replaced (`previous`), so a session moved twice goes back one move at a time. Written only by recovery and the drag-to-fold reschedule; never client-writable |

**Check constraints:**
- `status_check`: `status IN ('planned', 'completed', 'missed', 'skipped')`
- `plan_days_skip_reason_check`: `skip_reason IS NULL OR skip_reason IN ('ill', 'injured', 'schedule', 'low_energy')`
- `plan_days_priority_check`: `priority IS NULL OR priority IN ('key', 'supporting', 'optional')`
- `plan_days_recovery_check`: `recovery IS NULL OR recovery IN ('folded', 'shortened', 'let_go')`
- `plan_days_expected_duration_check`: `expected_duration_min IS NULL OR (expected_duration_min BETWEEN 1 AND 600)`
- `plan_days_expected_rpe_check`: `expected_rpe IS NULL OR (expected_rpe BETWEEN 1 AND 10)`
- `plan_days_time_of_day_check`: `planned_time_of_day_min IS NULL OR (planned_time_of_day_min BETWEEN 0 AND 1439)`

**Indexes:**
- `idx_plan_days_scheduled_date` on (`scheduled_date`)
- `idx_plan_days_status` on (`status`)
- `idx_plan_days_plan_week` on (`plan_id`, `week_number`) -- composite
- `idx_plan_days_plan_status` on (`plan_id`, `status`) -- composite
- `idx_plan_days_plan_scheduled` on (`plan_id`, `scheduled_date`) -- composite, added in migration `0054`
- `idx_plan_days_plan_id` dropped in migration `0104` -- fully shadowed by the three composite indexes above, which all lead with `plan_id`; every caller filters `plan_id` alone or `plan_id` plus one of `week_number`/`status`/`scheduled_date`

---

### workout_logs

Logged workouts, entered manually or synced from Strava/Garmin. A synced Strava recording is not necessarily a row of its own: the sync first tries to *link* it to the same day's manual log (filling that row's NULL metric columns) or to make it the log of the day's open plan day, and only imports it standalone when nothing plausible matches. The device-link columns record that link so it can be undone exactly (see [Integrations → Activity Sync](integrations.md#activity-sync)).

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE |
| `date` | `date` | NOT NULL |
| `focus` | `text` | NOT NULL |
| `main_workout` | `text` | NOT NULL |
| `accessory` | `text` | nullable |
| `notes` | `text` | nullable |
| `prescribed_main_workout` | `text` | nullable — free-text prescription snapshot copied at log create |
| `prescribed_accessory` | `text` | nullable |
| `prescribed_notes` | `text` | nullable — the notes the log was created with. On a plan-day log a device link created it is the day's notes and the `Strava: <name>` line, plus, for a manual link, what the athlete typed on the import it merged; unlink reads a difference from it as the athlete's edit (`hasAthleteEdits`), and hands that typed note back to the recording when it deletes the log (D12, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)) |
| `planned_set_count` | `integer` | nullable — adherence snapshot |
| `actual_set_count` | `integer` | nullable |
| `matched_set_count` | `integer` | nullable |
| `added_set_count` | `integer` | nullable |
| `removed_set_count` | `integer` | nullable |
| `compliance_pct` | `integer` | nullable |
| `duration` | `integer` | nullable (minutes) |
| `rpe` | `integer` | nullable — the athlete's own rating (1–10): typed in the app, or their Strava Perceived Exertion on a synced activity. Never estimated from heart rate; that is only suggested on read (`suggestedRpe`) |
| `plan_day_id` | `varchar(255)` | FK -> `plan_days.id` ON DELETE SET NULL |
| `plan_id` | `varchar(255)` | FK -> `training_plans.id` ON DELETE SET NULL |
| `source` | `varchar(255)` | default `'manual'` |
| `strava_activity_id` | `varchar(255)` | nullable |
| `garmin_activity_id` | `varchar(255)` | nullable |
| `health_connect_id` | `varchar(255)` | nullable -- the Health Connect exercise session the row was imported from by the Android app's sync |
| `calories` | `integer` | nullable |
| `distance_meters` | `real` | nullable |
| `elevation_gain` | `real` | nullable |
| `avg_heartrate` | `integer` | nullable |
| `max_heartrate` | `integer` | nullable |
| `avg_speed` | `real` | nullable |
| `max_speed` | `real` | nullable |
| `avg_cadence` | `real` | nullable |
| `avg_watts` | `integer` | nullable |
| `suffer_score` | `integer` | nullable |
| `started_at` | `timestamptz` | nullable — true session start instant from Strava/Garmin |
| `time_of_day_min` | `integer` | nullable — manual log's local start, minutes from midnight (0–1439) |
| `counts_as_training` | `boolean` | NOT NULL, default `true` — does this count as a session the athlete *did*? Derived once at import from the provider's sport type (`countsAsTraining` in `shared/deviceSportTypes.ts`, a deny-list: walks, e-bikes, yoga, pilates, golf) and never re-derived; only the athlete changes it afterwards. Filtering is opt-in per caller (`{ onlyTraining: true }`): the training overview, weekly review, home summary card and set-derived panels pass it; nutrition energy balance, the coach's load governor and data export deliberately do not |
| `device_link_source` | `text` | nullable — `'auto'` (matcher) or `'manual'` (athlete); NULL when no device activity is linked, including a standalone import |
| `device_link_confidence` | `real` | nullable — matcher score in [0, 1] for auto links |
| `auto_link_recording_only` | `boolean` | NOT NULL, default `false` — `true` on a plan-day log an auto device link created, which holds the recording (its one synthesised set, if any) and none of the prescription, and on one a manual link created from an import the athlete had typed sets or structure into, which holds those instead (D12, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)). Written once by `createLogFromPlanDayWithStravaInTx` and never cleared: unlink adopts an edited log as `manual` and clears the `device_*` columns, and this is then the only record that the log never held the prescription. "Reopen workout" folds such a log onto the day per exercise instead of replacing the day's sets with it, and batch reparse, `GET /api/v1/workouts/unstructured` and the assisted-migration backfill skip it outright (`autoLinkedLogStillPrescription()`, which also skips an auto link that still stands): its `main_workout` and `accessory` are the prescription whatever the athlete edits, since the description editor writes `prescribed_main_workout` / `prescribed_accessory`. Unlink reads it too: a `strava` log carrying it is the auto link's own log even after the athlete moves it off its plan day (`isLinkCreatedLog` in `server/services/deviceActivityLink.ts`), so it is deleted unedited, or adopted as `manual` without the recording's set, rather than unwound like the athlete's own log with the run left on it twice. On a log carrying it, unlink takes the sets as the link's while they are nothing or that one set uncorrected (a note on it goes to the recording's row with it), whatever adherence snapshot a set edit has re-derived since, and any structure block, scored or not, as the athlete's, since the auto link writes none (`hasAthleteEdits`; on a log a manual link, or an auto link made before it, created, which copied the plan's structure in, only a scored block is). "Reopen workout" releases that uncorrected set with the recording too, its note onto the released row's set, rather than folding it onto the day. `false` for the athlete's own logs, every other manual link and auto links made before it (which copied the prescription in). Server-owned: the workout insert/update schemas omit it, so no request body writes it. Migration `0120` |
| `device_activity` | `jsonb` | nullable — `DeviceActivitySnapshot`: the raw provider row plus the metric columns the link filled, so an unlink can NULL exactly those |
| `suggested_plan_day_id` | `varchar(255)` | nullable, FK -> `plan_days.id` ON DELETE SET NULL — on a standalone import, the plausible match the sync did not act on |
| `suggested_workout_log_id` | `varchar(255)` | nullable, FK -> `workout_logs.id` ON DELETE SET NULL — same, when the candidate is a manual log |
| `suggested_link_confidence` | `real` | nullable — matcher score for the suggestion |

**Indexes:**
- `idx_workout_logs_date` on (`date`)
- `idx_workout_logs_user_date` on (`user_id`, `date`) -- composite
- `idx_workout_logs_user_started_at` on (`user_id`, `started_at`) -- composite
- `idx_workout_logs_plan_day_id` on (`plan_day_id`)
- `idx_workout_logs_plan_id` on (`plan_id`)
- `idx_workout_logs_strava_activity_id` on (`strava_activity_id`)
- `idx_workout_logs_garmin_activity_id` on (`garmin_activity_id`)
- `idx_workout_logs_source` on (`source`)
- `idx_workout_logs_user_strava_unique` on (`user_id`, `strava_activity_id`) -- partial unique where `strava_activity_id IS NOT NULL`, guarantees per-user dedupe of Strava imports
- `idx_workout_logs_user_garmin_unique` on (`user_id`, `garmin_activity_id`) -- partial unique where `garmin_activity_id IS NOT NULL`, same guarantee for Garmin imports
- `idx_workout_logs_user_health_connect_unique` on (`user_id`, `health_connect_id`) -- partial unique where `health_connect_id IS NOT NULL`, same guarantee for Health Connect imports (migration `0126`)
- `idx_workout_logs_suggested_plan_day_id` on (`suggested_plan_day_id`)
- `idx_workout_logs_suggested_workout_log_id` on (`suggested_workout_log_id`)

**Check constraints:**
- `rpe_range_check`: `rpe IS NULL OR (rpe >= 1 AND rpe <= 10)`
- `workout_logs_time_of_day_check`: `time_of_day_min IS NULL OR (time_of_day_min >= 0 AND time_of_day_min <= 1439)`
- `workout_logs_device_link_source_check`: `device_link_source IS NULL OR device_link_source IN ('auto', 'manual')` -- rendered from `deviceLinkSourceEnum`, pinned by `checkConstraints.test.ts`

---

### exercise_sets

Individual exercise sets. Each row is either **prescribed** (owned by a `plan_day` — the AI-generated rows shown in the workout detail modal) or **logged** (owned by a `workout_log` — what the user actually did). Exactly one owner column is set per row, enforced by the `exercise_set_single_owner_check`. On logged rows `reps`/`weight`/`distance`/`time` are the actual performed values, while the `planned_*` columns snapshot the prescription at log-create time.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `workout_log_id` | `varchar(255)` | nullable, FK -> `workout_logs.id` ON DELETE CASCADE |
| `plan_day_id` | `varchar(255)` | nullable, FK -> `plan_days.id` ON DELETE CASCADE |
| `exercise_name` | `varchar(255)` | NOT NULL |
| `custom_label` | `text` | nullable |
| `category` | `varchar(255)` | NOT NULL |
| `set_number` | `integer` | NOT NULL, default `1` |
| `reps` | `integer` | nullable (actual) |
| `weight` | `real` | nullable (actual) |
| `distance` | `real` | nullable (actual) |
| `time` | `real` | nullable (actual) |
| `weight_unit` | `varchar(8)` | nullable — unit `weight` is stored in (`kg`/`lbs`); NULL on legacy rows written before this column existed |
| `distance_unit` | `varchar(8)` | nullable — unit `distance` is stored in (`m`/`ft`); NULL on legacy rows written before this column existed |
| `planned_reps` | `integer` | nullable (prescription snapshot) |
| `planned_weight` | `real` | nullable (prescription snapshot) |
| `planned_distance` | `real` | nullable (prescription snapshot) |
| `planned_time` | `real` | nullable (prescription snapshot) |
| `block_id` | `varchar(255)` | nullable — structured-block grouping |
| `step_number` | `integer` | nullable |
| `interval_minute` | `integer` | nullable |
| `cycle_number` | `integer` | nullable |
| `step_role` | `varchar(50)` | nullable |
| `group_id` | `varchar(255)` | nullable |
| `intensity` | `jsonb` | nullable |
| `load` | `jsonb` | nullable |
| `rep_mode` | `varchar(50)` | nullable |
| `tempo` | `jsonb` | nullable |
| `standards` | `jsonb` | nullable |
| `notes` | `text` | nullable |
| `confidence` | `integer` | nullable |
| `sort_order` | `integer` | default `0` |
| `version` | `integer` | NOT NULL, default `1` — optimistic-lock counter (W18): `WorkoutStorage.updateExerciseSetNormalized()` bumps it, and a PATCH carrying a stale `expectedVersion` gets a 409 CONFLICT. Added in migration `0057` |

**Check constraints:**
- `set_number_check`: `set_number > 0`
- `exercise_set_single_owner_check`: `(workout_log_id IS NULL) <> (plan_day_id IS NULL)` — exactly one owner
- Non-negative guards on `weight`/`distance`/`time` and their `planned_*` counterparts
- `step_number_positive_check`, `cycle_number_positive_check`, `interval_minute_non_negative_check`
- `rep_mode_check`: `rep_mode IN ('total', 'per_side')`
- `exercise_set_block_step_pair_check`: `(block_id IS NULL) = (step_number IS NULL)`

**Indexes:**
- `idx_exercise_sets_plan_day_sort` on (`plan_day_id`, `sort_order`) -- composite
- `idx_exercise_sets_exercise_name` on (`exercise_name`)
- `idx_exercise_sets_workout_sort` on (`workout_log_id`, `sort_order`) -- composite
- `idx_exercise_sets_workout_exercise` on (`workout_log_id`, `exercise_name`) -- composite

---

### exercise_load_tags

A global lookup table — the only one here that is **not** user-scoped. It maps a canonical exercise name to the biomechanical coefficients `calculateTrainingLoad` multiplies through, and is keyed on `exercise_name`, which joins to `exercise_sets.exercise_name`. Added in migration `0049`.

**Seeded by migration only — and it fails quietly when it isn't.** `server/storage/analytics.ts` is the sole code path touching this table and it only ever `SELECT`s (`fetchExerciseLoadTags`, memoized per process behind `loadTagsCache`). The 39 seed rows ship as an `INSERT` inside `migrations/0049_exercise_load_tags.sql`; nothing in the application ever writes one. Because `calculateTrainingLoad` defaults its `loadTags` parameter to `[]` (`server/services/trainingLoadService.ts`), an unseeded table produces no error and no log — every exercise silently falls back to neutral multipliers across AI coach context (`server/services/ai/index.ts`), nutrition daily load, race prediction, training overview, and plan generation. If training-load numbers look uniformly flat in an environment, check `SELECT count(*) FROM exercise_load_tags` first; see [Pending manual production steps](operations/pending-manual-steps.md) for the verification query and the reseed procedure.

| Column | Type | Constraints |
|---|---|---|
| `exercise_name` | `varchar(255)` | PK |
| `posterior_chain` | `real` | NOT NULL, default `0` |
| `anterior_chain` | `real` | NOT NULL, default `0` |
| `unilateral_stability` | `real` | NOT NULL, default `0` |
| `elastic_tendon` | `real` | NOT NULL, default `0` |
| `axial_load_modifier` | `real` | NOT NULL, default `1` |
| `tendon_load_modifier` | `real` | NOT NULL, default `1` |
| `eccentric_risk_modifier` | `real` | NOT NULL, default `1` |
| `high_intensity_running_risk` | `real` | NOT NULL, default `0` |
| `updated_at` | `timestamptz` | NOT NULL, default `now()` |

The five coefficient columns (`posterior_chain`, `anterior_chain`, `unilateral_stability`, `elastic_tendon`, `high_intensity_running_risk`) are additive contributions and default to `0` — no contribution. The three `*_modifier` columns are multiplicative and default to `1` — no effect. That split is why the defaults differ, and why an unseeded table degrades to "neutral" rather than "zero load".

**Check constraints:** eight non-negativity guards, one per numeric column — `exercise_load_tags_posterior_non_negative_check`, `..._anterior_non_negative_check`, `..._unilateral_non_negative_check`, `..._elastic_non_negative_check`, `..._axial_modifier_positive_check`, `..._tendon_modifier_positive_check`, `..._eccentric_modifier_positive_check`, and `..._running_risk_non_negative_check`. Each asserts `>= 0`; note that the three named `_positive_` guards also permit `0`.

**Indexes:** none beyond the primary key — the table is read in full (39 rows) and cached per process.

---

### workout_structure_blocks

Structured-format primitives (EMOM, AMRAP, intervals, etc.) attached to a workout or plan day. Like `exercise_sets`, each block is owned by exactly one of `workout_log_id` / `plan_day_id`. Added in migration `0041`.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `workout_log_id` | `varchar(255)` | nullable, FK -> `workout_logs.id` ON DELETE CASCADE |
| `plan_day_id` | `varchar(255)` | nullable, FK -> `plan_days.id` ON DELETE CASCADE |
| `section_type` | `varchar(50)` | NOT NULL |
| `format_type` | `varchar(50)` | NOT NULL |
| `duration_seconds` | `integer` | nullable |
| `rounds` | `integer` | nullable |
| `work_seconds` | `integer` | nullable |
| `rest_seconds` | `integer` | nullable |
| `duration_minutes` | `integer` | nullable |
| `round_count` | `integer` | nullable |
| `time_cap_minutes` | `integer` | nullable |
| `work_interval_sec` | `integer` | nullable |
| `rest_interval_sec` | `integer` | nullable |
| `score` | `jsonb` | nullable — block scoring, added in migration `0046` |
| `sequence_order` | `integer` | NOT NULL, default `0` |
| `instructions` | `text` | nullable |
| `sort_order` | `integer` | NOT NULL, default `0` |

**Check constraints:**
- `workout_structure_block_single_owner_check`: `(workout_log_id IS NULL) <> (plan_day_id IS NULL)`
- Seven value guards, each allowing NULL: `workout_structure_block_duration_non_negative_check` (`duration_seconds >= 0`), `..._work_non_negative_check` (`work_seconds >= 0`), `..._rest_non_negative_check` (`rest_seconds >= 0`), `..._rounds_positive_check` (`rounds > 0`), `..._duration_minutes_positive_check` (`duration_minutes > 0`), `..._round_count_positive_check` (`round_count > 0`) and `..._time_cap_positive_check` (`time_cap_minutes > 0`). `work_interval_sec` and `rest_interval_sec` have no guard

**Indexes:**
- `idx_workout_structure_blocks_workout_sort` on (`workout_log_id`, `sort_order`) -- composite
- `idx_workout_structure_blocks_plan_day_sort` on (`plan_day_id`, `sort_order`) -- composite

---

### workout_structure_steps

Individual steps inside a `workout_structure_blocks` row (e.g. each minute of an EMOM). Added in migration `0041`, with EMOM minute support in `0043`/`0044`.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `block_id` | `varchar(255)` | NOT NULL, FK -> `workout_structure_blocks.id` ON DELETE CASCADE |
| `step_number` | `integer` | NOT NULL |
| `minute_index` | `integer` | nullable |
| `step_type` | `varchar(50)` | NOT NULL, default `'work'` |
| `exercise_name` | `varchar(255)` | nullable |
| `category` | `varchar(255)` | nullable |
| `custom_label` | `text` | nullable |
| `target_reps` | `integer` | nullable |
| `target_time` | `real` | nullable |
| `target_distance` | `real` | nullable |
| `target_weight` | `real` | nullable |
| `targets` | `jsonb` | nullable |
| `step_role` | `varchar(50)` | nullable |
| `intensity` | `jsonb` | nullable |
| `load_mode` | `varchar(50)` | nullable |
| `unilateral_mode` | `varchar(50)` | nullable |
| `tempo` | `jsonb` | nullable |
| `constraint_tags` | `jsonb` | nullable |
| `group_id` | `varchar(255)` | nullable |
| `group_meta` | `jsonb` | nullable |

**Check constraints:**
- `workout_structure_step_number_positive_check`: `step_number > 0`
- `workout_structure_step_minute_index_positive_check`: `minute_index IS NULL OR minute_index > 0`
- `workout_structure_step_type_check`: `step_type IN ('work', 'rest', 'transition')`
- `workout_structure_rest_step_target_restrictions_check`: rest steps may not carry exercise/target fields

**Indexes:**
- `idx_workout_structure_steps_block_id` on (`block_id`)
- `idx_workout_structure_steps_block_step_unique` -- UNIQUE on (`block_id`, `step_number`)
- `idx_workout_structure_steps_block_minute_unique` -- UNIQUE on (`block_id`, `minute_index`), added in migration `0044`

---

### structured_exercise_backfill_reviews

Tracks owners (plan days / workout logs) whose structured exercise data needs manual review during the legacy-to-structured backfill.

The backfill (`runAssistedMigrationBackfill` in `server/services/assistedMigrationService.ts`) parses each candidate's `main_workout` and `accessory` on their own lines, with whitespace trimmed off the ends: `btrim` with the characters JavaScript's `trim()` removes (spaces, tabs, line breaks, vertical tab, form feed, no-break and the other Unicode spaces). A log or plan day with no text left is not a candidate: it is never sent to the parser, takes no place in the batch and is not flagged `parse_returned_no_rows`. Postgres `trim()` strips spaces only, so a log with no accessory was parsed with a trailing newline and one with neither text was queued as `"\n"` (D12, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)).

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `owner_type` | `text` | NOT NULL, CHECK in (`planDay`, `workoutLog`) |
| `owner_id` | `varchar(255)` | NOT NULL |
| `user_id` | `varchar(255)` | nullable, FK -> `users.id` ON DELETE CASCADE (changed from SET NULL in migration `0082`: the review list then matched `user_id = me OR user_id IS NULL`, so a deleted athlete's orphaned rows were shown to everyone). Every writer stamps the owner, and `listBackfillReviews` returns only rows whose `user_id` is the requesting athlete's |
| `status` | `text` | NOT NULL, CHECK in (`needs_manual_review`, `resolved`) |
| `reason` | `text` | nullable |
| `first_seen_at` | `timestamp` | default `now()` |
| `last_seen_at` | `timestamp` | default `now()` |
| `updated_at` | `timestamp` | default `now()` |

**Indexes:**
- `idx_structured_exercise_backfill_owner_unique` -- UNIQUE on (`owner_type`, `owner_id`)
- `idx_structured_exercise_backfill_status` on (`status`)
- `idx_structured_exercise_backfill_user_id` on (`user_id`)

---

### structured_exercise_health_counters

Daily counters tracking the health of structured-exercise parsing/hydration. Composite primary key on `(day, owner_type, source, counter_name)`.

| Column | Type | Constraints |
|---|---|---|
| `day` | `date` | NOT NULL, composite PK |
| `owner_type` | `text` | NOT NULL, composite PK, CHECK in (`workout_log`, `plan_day`) |
| `source` | `text` | NOT NULL, composite PK, CHECK in (`manual`, `voice`, `photo`, `import`) |
| `counter_name` | `text` | NOT NULL, composite PK, CHECK against a fixed counter-name list |
| `value` | `integer` | NOT NULL, default `0` |
| `updated_at` | `timestamp` | default `now()` |

---

### structured_exercise_health_daily_rollups

Per-day rollup of structured-exercise coverage, keyed by `day`.

| Column | Type | Constraints |
|---|---|---|
| `day` | `date` | PK |
| `total_rows` | `integer` | NOT NULL, default `0` |
| `structured_rows` | `integer` | NOT NULL, default `0` |
| `legacy_only_rows` | `integer` | NOT NULL, default `0` |
| `failed_hydration_backlog` | `integer` | NOT NULL, default `0` |
| `legacy_only_pct` | `real` | NOT NULL, default `0` |
| `updated_at` | `timestamp` | default `now()` |

---

### ai_usage_logs

Per-call Gemini token-consumption records, used to cap daily AI spend and flag anomalies.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | nullable, FK -> `users.id` ON DELETE CASCADE. NULL for spend no athlete caused, the food-embedding backfill (`feature` `food_embedding`); NOT NULL until migration `0127` |
| `model` | `varchar(100)` | NOT NULL |
| `feature` | `varchar(50)` | NOT NULL |
| `input_tokens` | `integer` | NOT NULL, default `0` |
| `output_tokens` | `integer` | NOT NULL, default `0` |
| `estimated_cost_cents` | `real` | NOT NULL, default `0` |
| `created_at` | `timestamp` | NOT NULL, default `now()` |

**Indexes:**
- `idx_ai_usage_logs_user_created` on (`user_id`, `created_at`) -- composite

Two reads use this table, both over a rolling 24h window: the per-user spend sum,
which the composite index serves directly, and the application-wide sum across
all users, which has no matching index and therefore scans. The scan is bounded
because the cron trims this table to 7 days, and `checkAiBudget` caches the global
total in-process for 30 seconds (collapsing concurrent misses into one query), so
it runs roughly twice a minute per replica rather than once per AI request. A row
with no `user_id` counts toward that application-wide sum only: the per-user sum and
the data export (`listForUser`) match on `user_id`, so it is in no athlete's cap or
export. See [AI → Cost controls](ai-and-rag.md#cost-controls).

---

### push_subscriptions

Web Push API subscription objects so the server can deliver push notifications to opted-in devices.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE |
| `endpoint` | `text` | NOT NULL |
| `p256dh` | `text` | NOT NULL |
| `auth` | `text` | NOT NULL |
| `created_at` | `timestamp` | default `now()` |

**Indexes:**
- `idx_push_subscriptions_user_endpoint` -- UNIQUE on (`user_id`, `endpoint`)

Rows per user are capped at `MAX_PUSH_SUBSCRIPTIONS_PER_USER` (10) in
`server/storage/push.ts`; a save past the cap evicts the oldest rows by
`created_at` rather than refusing the new registration. Each row is an arbitrary
HTTPS URL the server later POSTs to, so an unbounded list would let one account
make the server fan out requests to many third-party hosts.

---

### device_push_tokens

Native app installs registered for push: one FCM registration token per install (APNs reaches iOS through FCM too). Written by `POST /api/v1/push/devices`, read by `sendPushToUser` in `server/pushNotifications.ts`.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE |
| `platform` | `varchar(16)` | NOT NULL, CHECK `platform IN ('android', 'ios')` (`devicePlatformEnum`) |
| `token` | `text` | NOT NULL |
| `app_version` | `varchar(32)` | nullable; the `X-App-Version` that last registered the token |
| `created_at` | `timestamp` | NOT NULL, default `now()` |
| `last_seen_at` | `timestamp` | NOT NULL, default `now()`; refreshed on every registration |

**Indexes:**
- `uq_device_push_tokens_token` -- UNIQUE on (`token`)
- `idx_device_push_tokens_user_id` -- on (`user_id`)

A token identifies an install, not an athlete, so it is unique on its own: when a second athlete signs in on the same phone, the registration upsert moves the row to them, so notifications follow whoever is signed in. Rows per user are capped at `MAX_DEVICE_PUSH_TOKENS_PER_USER` (10), evicting the least recently seen. A token FCM reports as `UNREGISTERED` (or rejects as malformed) is pruned at send time; `SENDER_ID_MISMATCH` and bare 403/404s are not, since a misconfigured Firebase project would return them for every token. Included in the GDPR export as `deviceTokens` (migration 0125).

---

### custom_exercises

User-defined exercises for AI recognition beyond the built-in list.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE |
| `name` | `text` | NOT NULL |
| `category` | `varchar(255)` | NOT NULL, default `'conditioning'` |
| `created_at` | `timestamp` | default `now()` |

**Indexes:**
- `idx_custom_exercises_user_name` on (`user_id`, `name`) -- UNIQUE composite index, also serves lookups on `user_id` alone since it's the leading column

---

### chat_messages

Persisted AI coach conversation history.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE |
| `role` | `varchar(20)` | NOT NULL |
| `content` | `text` | NOT NULL |
| `timestamp` | `timestamp` | default `now()`; the chat routes stamp both turns on the app's clock |
| `kind` | `varchar(20)` | NOT NULL, default `'text'`; CHECK `chat_messages_kind_check`: `text`, `proposal`, `summary` (the note a new session carries forward) or `rolling` (the note on the start of a long session, timestamped just after the last turn it covers; migration `0113`) |
| `proposal_id` | `varchar(255)` | FK -> `plan_adjustment_proposals.id` ON DELETE SET NULL; the proposal a `proposal` reply carried |
| `safety_notice` | `jsonb` | The fixed safety notice shown above the reply |
| `rag_info` | `jsonb` | The reply's retrieval: source, excerpt count and material titles, never the excerpts |
| `focus_plan_day_id` | `varchar(255)` | The workout the athlete was chatting from, if any (not a FK: the turn outlives the day) |
| `focus_workout_log_id` | `varchar(255)` | As above, for a logged session |
| `feedback` | `varchar(10)` | The athlete's thumbs on a coach reply; CHECK `chat_messages_feedback_check`: NULL, `up` or `down` (migration `0114`) |
| `feedback_at` | `timestamp` | When the athlete gave it; NULL once cleared |
| `fact_proposal` | `jsonb` | A lasting fact the coach offered under the reply for the athlete card, `{ fact, category, status }` (`ChatFactProposal`); `status` is `pending` until the athlete saves it (then `saved`, and the fact is in `athlete_facts` with source `chat`) or turns it down (`dismissed`). Only a pending offer moves, so it is answered once (migration `0116`) |
| `attachment` | `jsonb` | What came with an athlete's message: a photo, as `{ kind: "photo", reading }` (`ChatAttachment`), the app's reading of it for the coach. The image itself is never stored (migration `0119`) |

The chat routes save rows under ids the client generates, once each (`saveChatMessageOnce`), so a retried send never saves a turn twice (see [AI and RAG → Chat History](ai-and-rag.md#chat-history)).

**Indexes:**
- `idx_chat_messages_user_time` on (`user_id`, `timestamp`) -- composite; also serves `user_id`-only lookups since it's the leading column
- `idx_chat_messages_proposal_id` on (`proposal_id`) -- partial, `WHERE proposal_id IS NOT NULL`; serves the `ON DELETE SET NULL` when a proposal goes with its plan or the account, which otherwise scanned the whole table once per proposal (PF18, migration `0122`)

---

### coaching_materials

Reference documents uploaded by users that feed the RAG pipeline.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE |
| `title` | `text` | NOT NULL |
| `content` | `text` | NOT NULL |
| `type` | `varchar(50)` | NOT NULL, default `'principles'` |
| `created_at` | `timestamp` | default `now()` |
| `updated_at` | `timestamp` | default `now()` |

**Indexes:**
- `idx_coaching_materials_user_id` on (`user_id`)

An athlete may keep 50 materials with 5,000,000 characters between them, enforced on write with a 409 (`COACHING_MATERIAL_LIMIT`) under a per-athlete advisory transaction lock. Only growth is refused, so an athlete already over a cap can still shorten, rename or delete what they have.

---

### document_chunks

Chunked and embedded fragments of coaching materials for vector similarity search. This table lives on the **vector database** (configured via `VECTOR_DATABASE_URL`), not the main database.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `material_id` | `varchar(255)` | NOT NULL (the material's id; no foreign key) |
| `user_id` | `varchar(255)` | NOT NULL (the athlete's id; no foreign key) |
| `content` | `text` | NOT NULL |
| `chunk_index` | `integer` | NOT NULL |
| `embedding` | `vector(3072)` | nullable |
| `created_at` | `timestamp` | default `now()` |

**Indexes:**
- `idx_document_chunks_material_id` on (`material_id`)
- `idx_document_chunks_user_id` on (`user_id`)

The table has no foreign keys: `ensureVectorSchema()` creates it on the vector database, which may be a separate database with no `users` or `coaching_materials` table. The Drizzle declaration used to claim two cascading keys; it declares none since 2026-11-19, and migration `0128` drops them from any database a `drizzle-kit push` created them on. `CoachingStorage.deleteChunksByMaterialId()` and `deleteChunksByUserId()` delete the chunks explicitly, and `pruneDanglingChunks()` sweeps any whose material is gone. See [Schema Bootstrapping](#schema-bootstrapping).

---

### strava_connections

OAuth credentials for Strava integration. Tokens are encrypted at rest via `encryptToken()`/`decryptToken()`.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, UNIQUE, FK -> `users.id` ON DELETE CASCADE |
| `strava_athlete_id` | `varchar(255)` | NOT NULL |
| `access_token` | `text` | NOT NULL (encrypted) |
| `refresh_token` | `text` | NOT NULL (encrypted) |
| `expires_at` | `timestamp` | NOT NULL |
| `scope` | `text` | nullable |
| `last_synced_at` | `timestamp` | nullable |
| `requires_reauth` | `boolean` | NOT NULL, default `false` — set when Strava rejects the stored refresh token; cleared on a successful reconnect (upsert) or token refresh |
| `created_at` | `timestamp` | default `now()` |

The `user_id` column has a UNIQUE constraint, enforcing one Strava connection per user. Upserts use `onConflictDoUpdate` targeting this unique constraint.

`idx_strava_connections_strava_athlete_id` on (`strava_athlete_id`) serves the webhook's lookup of an event's owners (PF17, migration `0122`). It is not unique: one Strava athlete can be connected to more than one account.

---

### garmin_connections

Garmin Connect session storage. Unlike Strava, Garmin has no public OAuth — authentication uses email/password against the reverse-engineered SSO flow ([@flow-js/garmin-connect](https://www.npmjs.com/package/@flow-js/garmin-connect)). Credentials and OAuth token blobs are encrypted at rest with the shared `encryptToken`/`decryptToken` helpers (AES-256-GCM). The `lastError` column is plaintext (generated message, non-secret) and is surfaced to the UI as a reconnect banner. Since migration `0053` the credential columns are **nullable**: when a connection enters the failed state (`lastError` set), the email/password and OAuth token blobs are cleared, so a dead connection never retains replayable credentials — only an explicit reconnect re-populates them.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, UNIQUE, FK -> `users.id` ON DELETE CASCADE |
| `garmin_display_name` | `varchar(255)` | nullable (hashed/opaque display name from `getUserProfile()`) |
| `encrypted_email` | `text` | nullable (encrypted AES-256-GCM); cleared when a connection fails — see above |
| `encrypted_password` | `text` | nullable (encrypted AES-256-GCM); cleared when a connection fails — see above |
| `encrypted_oauth1_token` | `text` | nullable, `JSON.stringify(IOauth1Token)` encrypted |
| `encrypted_oauth2_token` | `text` | nullable, `JSON.stringify(IOauth2Token)` encrypted |
| `token_expires_at` | `timestamp` | nullable — derived from `oauth2.expires_at` |
| `last_synced_at` | `timestamp` | nullable |
| `last_error` | `text` | nullable — plaintext reconnect-needed message; cleared on success |
| `created_at` | `timestamp` | default `now()` |

One Garmin connection per user (UNIQUE on `user_id`). **Important:** This approach does not support Garmin two-step verification; users with 2SV must disable it to connect. See [Integrations → Garmin Connect](integrations.md#garmin-connect-integration).

---

### timeline_annotations

User-authored bands that mark date ranges as injury, illness, travel, or rest so volume dips remain legible when looking back at Timeline history or sharing Analytics. Stored as inclusive `[start_date, end_date]` date strings and rendered as shaded bands on Analytics charts and as a banner above the Timeline filters.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE |
| `start_date` | `date` | NOT NULL |
| `end_date` | `date` | NOT NULL |
| `type` | `varchar(50)` | NOT NULL |
| `note` | `text` | nullable (max 500 chars, enforced in Zod) |
| `created_at` | `timestamp` | default `now()` |
| `updated_at` | `timestamp` | default `now()` |

**Check constraints:**
- `timeline_annotation_type_check`: `type IN ('injury', 'illness', 'travel', 'rest')`
- `timeline_annotation_range_check`: `end_date >= start_date`

**Indexes:**
- `idx_timeline_annotations_user_range` on (`user_id`, `start_date`, `end_date`) -- composite, used for overlap queries against the visible timeline window and, since `user_id` is its leading column, also serves bare `user_id` lookups

### athlete_facts

The athlete card (coach-memory spec, Path C, `docs/coach-memory-spec.md`): short statements that are true every week, such as "bad left knee", "no sled at my gym" or "night shifts on Tuesdays". The athlete states them once, in Settings, in the plan wizard's injuries box, or by saving one the coach proposed in chat; every coach prompt and the plan generator read the active ones.

| Column | Type | Constraints |
|---|---|---|
| `id` | `varchar(255)` | PK, default `gen_random_uuid()` |
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE |
| `fact` | `text` | NOT NULL; one line, 1 to 140 characters (zod and CHECK) |
| `dedupe_key` | `varchar(160)` | NOT NULL; derived on the server (`athleteFactKey`: lower case, spacing collapsed, a closing full stop dropped), never taken from a request |
| `category` | `varchar(24)` | NOT NULL; `constraint`, `equipment`, `schedule`, `preference` or `other` |
| `source` | `varchar(24)` | NOT NULL, default `'athlete'`; `athlete`, `plan_generation`, `onboarding` or `chat` (a coach proposal the athlete saved) |
| `active` | `boolean` | NOT NULL, default `true`; false once retired. A retired row is kept, so stating the fact again brings it back instead of duplicating it |
| `review_on` | `date` | NOT NULL, default `CURRENT_DATE + 90`; the server sets it 90 days after the athlete's own today, and again when they confirm or restore the fact. A fact past it still reaches the coach, flagged as unconfirmed |
| `created_at` | `timestamptz` | NOT NULL, default `now()` |
| `updated_at` | `timestamptz` | NOT NULL, default `now()` |

Stating a fact the athlete already has (same `dedupe_key`) re-confirms that row: active again, the new wording and category, a new review date, its original `source` kept. At most 20 facts are active per athlete, enforced on write with a 409 (`ATHLETE_FACT_LIMIT`) under a per-athlete advisory transaction lock, never at render. Migration `0115`.

**Check constraints:**
- `athlete_facts_fact_length_check`: `char_length(fact) BETWEEN 1 AND 140`
- `athlete_facts_category_check`: `category IN ('constraint', 'equipment', 'schedule', 'preference', 'other')`
- `athlete_facts_source_check`: `source IN ('athlete', 'plan_generation', 'onboarding', 'chat')`

**Indexes:**
- `uq_athlete_facts_user_dedupe` UNIQUE on (`user_id`, `dedupe_key`) -- the conflict target of the re-confirming upsert
- `idx_athlete_facts_user_active` on (`user_id`, `active`)

---

### idempotency_keys

Server-side idempotency cache for mutating API requests. Uses a composite primary key on `(user_id, key)`.

| Column | Type | Constraints |
|---|---|---|
| `user_id` | `varchar(255)` | NOT NULL, FK -> `users.id` ON DELETE CASCADE, composite PK |
| `key` | `varchar(255)` | NOT NULL, composite PK |
| `method` | `varchar(10)` | NOT NULL |
| `path` | `text` | NOT NULL |
| `status_code` | `integer` | NOT NULL |
| `response_body` | `jsonb` | NOT NULL |
| `created_at` | `timestamp` | NOT NULL, default `now()` |
| `expires_at` | `timestamp` | NOT NULL |

**Indexes:**
- Composite primary key on (`user_id`, `key`)
- `idx_idempotency_keys_expires_at` on (`expires_at`) -- for TTL cleanup

Entries expire after 7 days. The `idempotencyMiddleware` checks this table before executing mutating handlers and caches responses for duplicate keys.

---

### rate_limit_buckets

Shared rate-limit counters for the route limiters in `server/routeUtils.ts`, written through `PostgresRateLimitStore` (`server/rateLimitStore.ts`). Every environment except `NODE_ENV=test` (which uses an in-memory store) keeps its buckets here so limits apply globally across app replicas.

A key names the limiter, then whose count it is: `:user:<id>`, `:ip:<address>` or, for a limit all users share, `:shared:<name>`. Account erasure removes the `:user:` ones. The Garmin sign-in limit's shared name is a keyed digest of the Garmin email, which the cleanup below removes within two days.

| Column | Type | Constraints |
|---|---|---|
| `key` | text | Primary key |
| `hit_count` | integer | Not null, default `0` |
| `reset_at` | timestamp with time zone | Not null |
| `updated_at` | timestamp with time zone | Not null, default `now()` |

**Indexes:**
- Primary key on `key`
- `idx_rate_limit_buckets_reset_at` on (`reset_at`) -- for TTL cleanup

Expired rows are pruned by the daily shared runtime cleanup cron job.

---

### server_runtime_cache

Short-lived shared runtime cache for safe multi-instance operation, read and written through `server/sharedRuntimeState.ts`. Keys that include user identifiers or prompt/query text are hashed before storage (`runtimeCacheKey()` / `hashRuntimeKey()`); the one exception is the Garmin per-user lock, whose key carries the raw user id.

| Column | Type | Constraints |
|---|---|---|
| `key` | text | Primary key |
| `value` | jsonb | Not null |
| `expires_at` | timestamp with time zone | Not null |
| `updated_at` | timestamp with time zone | Not null, default `now()` |

Current use cases:
- Clerk auth seen-cache (`auth-seen:*`, `server/clerkAuth.ts`)
- RAG embedding-health probe (`rag-health:embedding`, `server/services/ragService.ts`). The RAG retrieval cache is process-local and no longer writes `rag:*` rows; account erasure still deletes any an older deploy left
- AI circuit-breaker state, one key per provider and capability (`ai-circuit-breaker:<capability>:<provider>`, e.g. `ai-circuit-breaker:text:anthropic`, `server/ai/circuitBreaker.ts`), restored at startup
- Planned-session duration/RPE estimates (`planned-session-estimate:*`, `server/services/sessionEstimate/plannedSessionEstimate.ts`)
- Single-use Strava OAuth state (`strava-oauth-state:*`, `server/strava.ts`), claimed atomically with `claimRuntimeCacheKey()` so a replayed callback is rejected
- Strava webhook subscription record (`strava:webhook-subscription`, `server/stravaWebhook.ts`) and the shared background-sync cooldown after a 429 (`strava:sync-cooldown`, `server/services/stravaAutoSync.ts`)
- Garmin 429 breakers (`garmin:breaker` for every Garmin call, `garmin:login-breaker` for logins only) and per-user in-flight lock (`garmin:inflight:<userId>`, claimed with `claimRuntimeCacheKey()`), all in `server/garmin.ts`
- What a USDA food-detail read lacked, per `fdcId`, kept 30 days (`usda-detail-read:*`, `server/services/nutrition/foodDetail.ts`)

Gemini embeddings are **not** cached here: that cache is process-local by design (`server/gemini/client.ts`), so attacker-controlled input volume cannot grow this table.

**Indexes:**
- Primary key on `key`
- `idx_server_runtime_cache_expires_at` on (`expires_at`) -- for TTL cleanup
- `idx_server_runtime_cache_key_pattern` on (`key` `text_pattern_ops`) -- lets `deleteRuntimeCachePrefix()`'s `key LIKE 'prefix%'` use an index under any collation (migration `0052`)

---

### analytics_results

Durable "last computed result" for the expensive analytics surfaces (Coach Insights, the Race Predictor, Nutrition Insights and the Overview chart analysis). Unlike `server_runtime_cache` this is **not** expiry-based -- the row persists until the next recompute so the client can paint the previous result instantly on open (no spinner/blank), and the midnight recompute cron can tell whether a newer workout has landed since it was generated. One row per `(user_id, feature)`, upserted on the unique index. The canonical feature list lives in `ANALYTICS_FEATURES` in `shared/schema/tables.ts`, kept in sync with the check constraint below.

| Column | Type | Constraints |
|---|---|---|
| `id` | varchar(255) | Primary key, default `gen_random_uuid()` |
| `user_id` | varchar(255) | Not null, FK → `users.id` ON DELETE CASCADE |
| `feature` | text | Not null, CHECK `feature IN ('coach_insights', 'race_prediction', 'nutrition_insights', 'overview_analysis')` -- rendered from `ANALYTICS_FEATURES`, pinned by `checkConstraints.test.ts` |
| `payload` | jsonb | Not null -- the serialized feature result |
| `generated_at` | timestamp with time zone | Not null, default `now()` |
| `last_workout_date_at_generation` | date | Nullable -- the athlete's latest logged workout date (YYYY-MM-DD) when this result was generated; the staleness anchor the cron compares against. Race Prediction and the Overview analysis anchor on logs that count as training (`counts_as_training`) only, since a walk changes nothing they read; Coach Insights on every log, since walks feed its load governor; Nutrition Insights on the latest food-log date |
| `entry_count_at_generation` | integer | Nullable -- how many rows the athlete's anchor table (workout logs, filtered as above, or food-log entries) held at generation time; catches a change that leaves the date untouched (e.g. a second session on the same day). NULL on rows written before this column existed, read as "no count recorded" |
| `recomputed_on` | date | Nullable -- local calendar date of the last cron recompute; the once-per-day claim guard against duplicate recomputes |
| `updated_at` | timestamp with time zone | Not null, default `now()` |

**Engaged-user scope:** the mere existence of a row marks the user as "engaged" with that feature -- the only users the midnight recompute scan considers, so AI is never spent for users who never opened it.

**Indexes:**
- Primary key on `id`
- `uq_analytics_results_user_feature` -- unique on (`user_id`, `feature`) -- one row per user+feature (the upsert target)
- `idx_analytics_results_feature` on (`feature`)

Written and read through `AnalyticsResultsStorage` (`server/storage/analyticsResults.ts`); refreshed by the `recompute-analytics` queue job. This durable store is distinct from the in-memory coalesced analytics cache described under [Performance Considerations](#performance-considerations).

### plan_adjustment_proposals

A proposed rewrite of the athlete's upcoming plan, raised by the AI coach rather than applied silently. The `payload` snapshots each change with its baseline so the apply step can detect staleness. `plan_id` is the plan of the *first* change and exists for cascade cleanup, not as an integrity constraint on every change — a proposal may span two plans in a boundary week.

| Column | Type | Constraints |
|---|---|---|
| `id` | varchar(255) | Primary key, default `gen_random_uuid()` |
| `user_id` | varchar(255) | Not null, FK → `users.id` ON DELETE CASCADE |
| `plan_id` | varchar(255) | Not null, FK → `training_plans.id` ON DELETE CASCADE |
| `status` | text | Not null, default `'pending'`, CHECK `status IN ('pending','applied','dismissed','superseded','invalidated','reverted')`; `reverted` is an apply the athlete undid |
| `summary_message` | text | Not null -- the one-line description shown to the athlete |
| `user_request` | text | Not null -- the triggering chat message, kept so AI plan writes stay auditable |
| `payload` | jsonb | Not null -- `PlanAdjustmentProposalPayload`; the changes plus their baselines |
| `ai_source` | text | Nullable |
| `created_at` | timestamp with time zone | Not null, default `now()` |
| `resolved_at` | timestamp with time zone | Nullable -- set when the proposal leaves `pending` (applied, dismissed, superseded or invalidated) |
| `apply_undo` | jsonb | Nullable -- `PlanProposalApplyUndo`, written by the apply: for each day it changed (only the athlete's pick, on a partial apply), the fields it replaced and wrote, the coach note it replaced, and, where it replaced or cleared the exercise table, the old rows whole plus a fingerprint of the table it left. Null until applied, and on proposals applied before migration `0112`, which cannot be undone |
| `reverted_at` | timestamp with time zone | Nullable -- when the athlete undid the apply; `resolved_at` stays the apply time |

**Indexes:**
- Primary key on `id`
- `idx_plan_proposals_user_status` on (`user_id`, `status`) -- serves the pending-proposal lookup
- `idx_plan_adjustment_proposals_plan_id` on (`plan_id`) -- serves the cascade when a plan is deleted (PF18, migration `0122`)
- `uq_plan_adjustment_proposals_user_pending` -- partial UNIQUE on (`user_id`) where `status = 'pending'` (migration `0121`): at most one pending proposal per athlete. `PlanProposalStorage.create` supersedes the pending one before inserting; the index is what holds when two chat turns create at once

Served by [`GET /api/v1/plan-proposals/pending`](api-reference.md#plan-proposal-routes) and the apply/dismiss routes.

### plan_day_moves

The moves the athlete makes to their plan days themselves, so the coach's record of plan changes can list them beside its own proposals (`server/services/recentPlanChanges.ts`). Written after the write that made the move (`recordPlanDayMove`, `server/services/planDayMoves.ts`): a new date on the timeline or in the session's edit sheet, a move together with a status change, a missed session's fold or shorten, and taking one of those back. The coach's applied proposals are never recorded here. Best effort: a failed write is logged, and the move itself stands. Migration `0118`.

| Column | Type | Constraints |
|---|---|---|
| `id` | varchar(255) | Primary key, default `gen_random_uuid()` |
| `user_id` | varchar(255) | Not null, FK → `users.id` ON DELETE CASCADE |
| `plan_day_id` | varchar(255) | Not null, FK → `plan_days.id` ON DELETE CASCADE; the record reads the session's current `focus` through it |
| `from_date` | date | Not null -- where the session was |
| `to_date` | date | Not null -- where it went; CHECK `plan_day_moves_dates_check`: differs from `from_date` |
| `kind` | varchar(20) | Not null, CHECK `plan_day_moves_kind_check`: `moved` (the athlete gave it a new date), `folded` / `shortened` (a missed session rescheduled, whole or cut down), `recovery_undone` (one of those taken back) |
| `moved_at` | timestamp with time zone | Not null, default `now()` |

A `moved` correction within 15 minutes (`PLAN_DAY_MOVE_MERGE_MS`) of the same session's last move, starting where that one ended, updates it instead of adding a row, and one that puts the session straight back deletes it: a drag corrected on the timeline is one move. The coach's record reads the last 14 days (at most 12 moves); the nightly `planDayMovePrune` job drops rows older than 30 days (see [integrations.md](integrations.md#maintenance-and-telemetry)).

**Indexes:**
- Primary key on `id`
- `idx_plan_day_moves_user_moved` on (`user_id`, `moved_at`) -- serves the record's read
- `idx_plan_day_moves_plan_day_id` on (`plan_day_id`) -- serves the cascade when a plan day is deleted (PF18, migration `0122`)

### user_consents

Auditable consent records (GDPR Art. 7(1)/5(2), CCPA). Privacy-notice acknowledgement and the Sentry opt-in previously lived only in the browser's `localStorage` with no server-side trail (review W4). One row per `(user_id, consent_type)` holds the latest decision; `granted` distinguishes accept from reject, so an **opt-out is auditable too**.

| Column | Type | Constraints |
|---|---|---|
| `id` | varchar(255) | Primary key, default `gen_random_uuid()` |
| `user_id` | varchar(255) | Not null, FK → `users.id` ON DELETE CASCADE |
| `consent_type` | varchar(64) | Not null |
| `granted` | boolean | Not null -- `false` records a refusal or withdrawal |
| `consented_at` | timestamp with time zone | Not null, default `now()` |
| `updated_at` | timestamp with time zone | Not null, default `now()` |

**Indexes:**
- Primary key on `id`
- `idx_user_consents_user_type` -- unique on (`user_id`, `consent_type`) -- the upsert target, one latest decision per type

Served by [`GET` / `POST /api/v1/consents`](api-reference.md#consent-routes).

### weekly_reviews

The athlete's stated intent for a week. One row per `(user, week)`, keyed on the local Monday the weekly review is keyed on, so the upsert has a natural conflict target and a week can never hold two competing intents. Deliberately **not** scored against what actually happened: the value is the recall, and grading an athlete against their own aspiration is how a ritual becomes a chore.

| Column | Type | Constraints |
|---|---|---|
| `id` | varchar(255) | Primary key, default `gen_random_uuid()` |
| `user_id` | varchar(255) | Not null, FK → `users.id` ON DELETE CASCADE |
| `week_start` | date | Not null -- Monday of the week, in the athlete's local calendar |
| `intent` | text | Nullable -- `NULL` clears the week's line |
| `created_at` | timestamp with time zone | Not null, default `now()` |
| `updated_at` | timestamp with time zone | Not null, default `now()` |

**Indexes:**
- Primary key on `id`
- `uq_weekly_reviews_user_week` -- unique on (`user_id`, `week_start`) -- the only index needed: it enforces one intent per week *and* serves every read, since the upsert and both review lookups (this week, the week before) query exactly this prefix

Served by [`GET /api/v1/weekly-review` and `POST /api/v1/weekly-review/intent`](api-reference.md#analytics-routes); see [weekly-review-spec.md](weekly-review-spec.md).

### recycle_bin_items

Snapshots of records the athlete deleted, kept so an accidental delete can be undone. A delete is still a hard `DELETE` — every read path, FK cascade and partial unique index keeps behaving exactly as before — but inside the same transaction the deleted record graph is first serialised into this table. Restore (`POST /api/v1/recycle-bin/:id/restore`) re-inserts the payload **with the original ids** so anything that still points at the record resolves again, then removes the row. Items are restorable for **90 days** (`RECYCLE_BIN_RETENTION_DAYS`, `shared/schema/types/recycleBin.ts`); the `recycleBinPurge` cron removes whatever has expired.

Chosen over `deleted_at` columns deliberately: `workout_logs`, `plan_days` and `training_plans` are read by roughly forty server modules (timeline, analytics, AI coach context, export, plan-day status sync, device matching), and a soft-delete flag is only as good as the last query someone remembered to add it to. A snapshot leaves every reader untouched and puts the whole restore problem in one module (`server/storage/recycleBin.ts`).

What a payload holds (`RecycleBinPayload`, discriminated on `kind`):

- `workout_log` — the `workout_logs` row, its `exercise_sets`, its `workout_structure_blocks` with their `workout_structure_steps`, and the ids of `maf_workout_analysis` rows whose `workout_log_id` the delete SET NULL (restore re-links them).
- `plan_day` — the `plan_days` row, its sets/blocks/steps, and the ids of `workout_logs` whose `plan_day_id` the delete SET NULL (restore re-links the ones that still exist and re-derives the day's status).
- `training_plan` — the `training_plans` row, every plan day (each as above), and the `workout_logs` that pointed at the plan or one of its days.

Not captured: `plan_adjustment_proposals` (cascade with the plan and are not restored), and the manual workouts removed by `POST /api/v1/workouts/combine` (their sets are moved to the merged log before the delete, so there is nothing left to snapshot — combine is permanent for them). A combined source carrying a Strava, Garmin or Health Connect id is captured, without the sets the merged log now owns, so the device dedupe keeps treating its activity as imported (`server/services/combineWorkouts.ts`). `payload.version` (currently `1`) lets a later shape change migrate or refuse old items instead of mis-inserting them.

| Column | Type | Constraints |
|---|---|---|
| `id` | varchar(255) | Primary key, default `gen_random_uuid()` |
| `user_id` | varchar(255) | Not null, FK → `users.id` ON DELETE CASCADE |
| `entity_type` | text | Not null, CHECK IN (`workout_log`, `plan_day`, `training_plan`) — rendered from `recycleBinEntityTypeEnum` |
| `entity_id` | varchar(255) | Not null -- the deleted record's own id, which restore reuses |
| `batch_id` | varchar(255) | Nullable -- shared by every item one bulk delete produced, so a single Undo restores them together |
| `label` | text | Not null -- display title (workout focus, `Week N · day · focus`, plan name) |
| `summary` | text | Nullable -- one-line detail for the listing |
| `entity_date` | date | Nullable -- the record's own date (workout date, scheduled date, plan start) |
| `child_count` | integer | Not null, default 0 -- exercise sets for a workout/day, days for a plan |
| `strava_activity_id` | varchar(255) | Nullable -- copied off a device-imported workout so the Strava sync's dedupe treats it as already imported while binned |
| `garmin_activity_id` | varchar(255) | Nullable -- same, for Garmin |
| `health_connect_id` | varchar(255) | Nullable -- same, for a Health Connect import, so a session read again after its import was deleted is not imported twice |
| `payload` | jsonb | Not null -- the `RecycleBinPayload` snapshot |
| `deleted_at` | timestamp with time zone | Not null, default `now()` |
| `expires_at` | timestamp with time zone | Not null -- `deleted_at` + 90 days; listing, restore and the device dedupe all ignore expired rows |

**Indexes:**
- Primary key on `id`
- `idx_recycle_bin_items_user_deleted` -- (`user_id`, `deleted_at`) -- the bin listing, newest first
- `idx_recycle_bin_items_expires_at` -- (`expires_at`) -- the purge cron
- `idx_recycle_bin_items_batch_id` -- (`batch_id`) -- batch restore
- `idx_recycle_bin_items_user_strava` / `idx_recycle_bin_items_user_garmin` / `idx_recycle_bin_items_user_health_connect` -- partial on (`user_id`, activity id) WHERE the id IS NOT NULL -- the device sync's bin-aware dedupe
- `uq_recycle_bin_items_entity` -- unique on (`entity_type`, `entity_id`) -- a record sits in the bin at most once; restore deletes the row, so a later re-delete inserts a fresh item

Served by the [Recycle Bin routes](api-reference.md#recycle-bin-routes).

### workout_log_streams

The compact heart-rate/pace stream behind session grading ("did the session do its job?"). One row per Strava workout log linked to a plan day; only runs whose day's purpose is graded (easy/recovery/long or threshold/tempo) get a stream, the rest a `skipped` row. Fetched by the `session-streams` job ([integrations.md](integrations.md#session-streams-session-grading)); grades are **computed on read** from these buckets, never stored, so a changed max HR re-grades old runs without a refetch.

A table of its own rather than a jsonb column on `workout_logs`: that table is read in bulk by the timeline, analytics and the workout list, and a stream column would ride along on all of them; the fetch bookkeeping (status, attempts, last attempt) is not the athlete's data either. `last_attempt_at` doubles as the ledger the fetcher counts against its share of Strava's read budget.

`samples` (`SessionStreamSamples`, `shared/schema/sessionStream.ts`) folds Strava's one-sample-a-second stream into 15-second buckets: `hr` (time-weighted mean bpm, null where under 5 s of HR), `dist` (metres moved), `mov` (moving seconds), plus `has.hr`/`has.distance`, `elapsedSeconds` and `truncated` (capped at six hours). About 3 KB of JSON per hour of running. No GPS is requested or kept.

| Column | Type | Constraints |
|---|---|---|
| `id` | varchar(255) | Primary key, default `gen_random_uuid()` |
| `workout_log_id` | varchar(255) | Not null, UNIQUE, FK → `workout_logs.id` ON DELETE CASCADE |
| `user_id` | varchar(255) | Not null, FK → `users.id` ON DELETE CASCADE |
| `strava_activity_id` | varchar(255) | Not null -- the activity the row was fetched for; a log relinked to another activity no longer matches, which marks the row stale |
| `status` | text | Not null, CHECK IN (`ok`, `no_heartrate`, `unavailable`, `failed`, `skipped`) — rendered from `sessionStreamStatusEnum`. `skipped` = the run's day is not a graded purpose, so no Strava read was spent |
| `attempts` | integer | Not null, default 0, CHECK >= 0 -- failed fetches; retried after 6 h, up to 3 |
| `bucket_seconds` | integer | Nullable |
| `samples` | jsonb | Nullable -- `SessionStreamSamples` when `status` is `ok` or `no_heartrate` |
| `last_error` | text | Nullable -- a status code (`http_503`, `network`), never a response body |
| `last_attempt_at` | timestamp with time zone | Not null, default `now()` |
| `fetched_at` | timestamp with time zone | Nullable |
| `created_at` | timestamp with time zone | Not null, default `now()` |

**Indexes:**
- `uq_workout_log_streams_workout_log` -- unique on (`workout_log_id`) -- one stream per log; the upsert's conflict target
- `idx_workout_log_streams_user` -- (`user_id`) -- the cascade and the disconnect purge
- `idx_workout_log_streams_last_attempt` -- (`last_attempt_at`) -- the read-budget ledger

Health data derived purely from Strava: it cascades with the log and the user, is deleted when the recording is unlinked from the log, and is purged on Strava disconnect (the summary metrics on `workout_logs` stay, and grades fall back to them).

### Nutrition tables

The nutrition module's eight tables — `foods`, `food_servings`, `food_log_entries`, `nutrition_targets`, `meal_targets`, `food_favorites`, `recipes`, and `recipe_ingredients` — are defined in the same `shared/schema/tables.ts` and documented column-by-column in [Nutrition & Fuelling § Data model](nutrition.md#3-data-model) (including the per-100g storage invariant and the shared-cache visibility rules). Two schema details worth surfacing here:

- **`foods.source`** is a `varchar(16)` with a CHECK constraint allowing `'usda'`, `'off'`, `'fatsecret'`, `'spoonacular'`, `'edamam'`, and `'custom'`. `(source, source_id)` is partial-unique where `source_id IS NOT NULL`, so custom foods (which have no `source_id`) are exempt. Edamam is the active branded source; `fatsecret` / `spoonacular` remain valid in the constraint but their clients have been deleted, so nothing writes either value (see [env-reference § Nutrition](env-reference.md#nutrition--food-sources)). They stay in the CHECK because narrowing one is a migration that gains nothing.
- **`food_embeddings`** backs semantic food search and lives on the vector database, created at startup rather than by a Drizzle migration — see [pgvector → Schema Bootstrapping](#schema-bootstrapping).

---

## Drizzle Relations

27 of the 44 tables have explicit Drizzle relation definitions in `shared/schema/tables.ts`, enabling the `db.query.<table>.findMany({ with: { ... } })` relational query pattern. This replaces several manual JOIN queries with cleaner, type-safe relation-based queries.

**Defined relations:**

| Relation | Type | Description |
|---|---|---|
| `usersRelations` | `many` trainingPlans, workoutLogs, customExercises, chatMessages, coachingMaterials, documentChunks, aiUsageLogs, pushSubscriptions, devicePushTokens, trainingStyles, mafProfiles, mafTestResults, mafWorkoutAnalyses, analyticsResults, foodLogEntries, foodFavorites, nutritionTargets, recipes; `one` stravaConnection, garminConnection |
| `trainingPlansRelations` | `one` user; `many` planDays (`days`), workoutLogs |
| `planDaysRelations` | `one` trainingPlan (`plan`); `many` workoutLogs, exerciseSets |
| `workoutLogsRelations` | `one` user, planDay (optional), trainingPlan (`plan`, optional); `many` exerciseSets |
| `exerciseSetsRelations` | `one` workoutLog (optional), planDay (optional) |
| `customExercisesRelations` | `one` user |
| `chatMessagesRelations` | `one` user |
| `planAdjustmentProposalsRelations` | `one` user, trainingPlan (`plan`) |
| `coachingMaterialsRelations` | `one` user; `many` documentChunks (`chunks`) |
| `documentChunksRelations` | `one` coachingMaterial (`material`), user |
| `stravaConnectionsRelations` | `one` user |
| `garminConnectionsRelations` | `one` user |
| `aiUsageLogsRelations` | `one` user |
| `pushSubscriptionsRelations` | `one` user |
| `userTrainingStyleRelations` | `one` user |
| `mafProfileRelations` | `one` user |
| `mafTestResultsRelations` | `one` user |
| `mafWorkoutAnalysisRelations` | `one` user, workoutLog |
| `analyticsResultsRelations` | `one` user |
| `devicePushTokensRelations` | `one` user |
| `foodsRelations` | `many` foodServings (`servings`), foodLogEntries (`logEntries`), foodFavorites (`favorites`), recipes, recipeIngredients |
| `foodServingsRelations` | `one` food |
| `foodLogEntriesRelations` | `one` user, food |
| `foodFavoritesRelations` | `one` user, food |
| `nutritionTargetsRelations` | `one` user |
| `recipesRelations` | `one` user, food; `many` recipeIngredients (`ingredients`) |
| `recipeIngredientsRelations` | `one` recipe, food |

Note: the other 17 tables — `rate_limit_buckets`, `server_runtime_cache`, `idempotency_keys`, `timeline_annotations`, `weekly_reviews`, `recycle_bin_items`, `user_consents`, `meal_targets`, `exercise_load_tags`, `workout_structure_blocks`, `workout_structure_steps`, `workout_log_streams`, `athlete_facts`, `plan_day_moves`, and the three `structured_exercise_*` tables — do not declare Drizzle relations and are queried directly.

---

## Entity Relationships

```
users
  |-- 1:N --> training_plans
  |             |-- 1:N --> plan_days
  |                           |-- 1:N --> exercise_sets   (prescribed rows)
  |
  |-- 1:N --> workout_logs
  |             |-- 1:N --> exercise_sets
  |             |-- N:1 --> plan_days        (optional link, ON DELETE SET NULL)
  |             |-- N:1 --> training_plans   (optional link, ON DELETE SET NULL)
  |
  |-- 1:N --> coaching_materials
  |             |-- 1:N --> document_chunks
  |
  |-- 1:1 --> strava_connections
  |-- 1:1 --> garmin_connections
  |
  |-- 1:N --> chat_messages
  |
  |-- 1:N --> custom_exercises
  |
  |-- 1:N --> timeline_annotations
  |
  |-- 1:N --> idempotency_keys
  |
  |-- 1:N --> analytics_results   (one row per persisted analytics feature)
```

```mermaid
erDiagram
    users ||--o{ trainingPlans : "has"
    users ||--o{ workoutLogs : "logs"
    users ||--o{ chatMessages : "sends"
    users ||--o{ coachingMaterials : "uploads"
    users ||--o{ customExercises : "defines"
    users ||--o| stravaConnections : "connects"
    
    trainingPlans ||--o{ planDays : "contains"
    planDays ||--o{ exerciseSets : "prescribes"
    workoutLogs ||--o{ exerciseSets : "has"
    workoutLogs }o--o| planDays : "links to"
    workoutLogs }o--o| trainingPlans : "belongs to"
    coachingMaterials ||--o{ documentChunks : "chunked into"
```

Key relationships:

- **users -> training_plans -> plan_days**: A user owns multiple training plans, each containing plan days organized by week number and day name. All cascade on user/plan deletion.
- **users -> workout_logs -> exercise_sets**: A user logs workouts, each containing multiple exercise sets. Exercise sets cascade on workout deletion.
- **workout_logs -> plan_days** (optional): A workout log may be linked to a plan day via `plan_day_id`. When a workout is logged against a plan day, the plan day's status is automatically set to `"completed"`. This FK uses `ON DELETE SET NULL` so deleting a plan day does not remove the workout log.
- **workout_logs -> training_plans** (optional): Direct link to the plan for fast lookups, also `ON DELETE SET NULL`.
- **users -> coaching_materials -> document_chunks**: Coaching materials are chunked and embedded for RAG. The chunks live on the vector database with no foreign keys, so deleting a material deletes its chunks explicitly (`CoachingStorage.deleteChunksByMaterialId()`) rather than by cascade.
- **users -> strava_connections** / **garmin_connections**: One-to-one relationships, each enforced by a UNIQUE constraint on `user_id`.
- **users -> chat_messages**: Conversation history for the AI coach, ordered by timestamp.
- **users -> custom_exercises**: User-defined exercises with a unique constraint on `(user_id, name)` to prevent duplicates.

---

## Drizzle ORM Setup

### Main Database Connection (`server/db.ts`)

```typescript
export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30_000,       // DB_IDLE_TIMEOUT_MS
  connectionTimeoutMillis: 10_000, // DB_CONNECTION_TIMEOUT_MS
  statement_timeout: 30_000,       // DB_STATEMENT_TIMEOUT_MS
  ssl: env.NODE_ENV === "production" && !isInternalHost ? { rejectUnauthorized: true } : false,
});

export const db = drizzle(pool, { schema });
```

The module throws at import if `DATABASE_URL` is unset. SSL (with certificate verification) is used only in production and only for hosts outside Railway's private network: a `*.railway.internal` hostname connects without it, because Railway's internal Postgres does not support SSL. The timeouts are constants in `server/constants.ts`. The module also exports `Tx` (a Drizzle transaction) and `DbExecutor` (`db` or a `Tx`), which storage methods accept so they can join a caller's transaction.

The `db` instance is the single Drizzle client used by all storage classes except for vector operations. The full schema is imported from `@shared/schema` and passed to `drizzle()` for relational query support.

### Drizzle Kit Configuration (`drizzle.config.ts`)

```typescript
export default defineConfig({
  out: "./migrations",
  schema: "./shared/schema/index.ts",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
```

- **Schema source**: `shared/schema/index.ts` — the barrel, so every module
  re-exported from it (today all tables live in `tables.ts`) is visible to
  `db:generate`; a table defined in a new schema file is picked up as soon as
  the file is added to the barrel
- **Migration output**: `./migrations/`
- **Dialect**: PostgreSQL
- Hand-written migrations must be scaffolded with
  `pnpm drizzle-kit generate --custom --name=...` so the meta snapshot chain
  stays complete (see `CONTRIBUTING.md`)

---

## pgvector

### Custom Type Definition

The pgvector `vector(N)` type is mapped to TypeScript `number[]` via a custom Drizzle type defined in `shared/schema/tables.ts`:

```typescript
const vector = customType<{
  data: number[];
  driverData: string;
  config: { dimensions: number };
}>({
  dataType(config) {
    return `vector(${config?.dimensions ?? 1536})`;
  },
  fromDriver(value: string): number[] {
    return value.slice(1, -1).split(",").map(Number);
  },
  toDriver(value: number[]): string {
    return `[${value.join(",")}]`;
  },
});
```

The `fromDriver` function parses the PostgreSQL `[0.1,0.2,...]` text representation into a JavaScript `number[]`, and `toDriver` serializes it back.

### Embedding Dimensions

The embedding column uses **3072 dimensions**, matching the output of the Gemini embedding model `gemini-embedding-001`. The dimension count is the `EMBEDDING_DIMENSIONS` constant in `server/constants.ts` (the model is `EMBEDDING_MODEL` in `server/gemini/client.ts`; the count sits apart so the storage layer need not import the Gemini client), and is mirrored in the table definition:

```typescript
embedding: vector("embedding", { dimensions: 3072 }),
```

> **Note on indexing 3072-dim vectors.** pgvector's HNSW (and IVFFlat) indexes
> have a hard **2000-dimension limit** for the native `vector` type, so a plain
> `hnsw (embedding vector_cosine_ops)` fails with _"column cannot have more than
> 2000 dimensions for hnsw index"_. The index is therefore built on the embedding
> cast to **`halfvec`** (half precision), which raises the HNSW ceiling to 4000
> dims. Storage stays full-precision `vector(3072)`; only the indexes and the
> semantic food search's ORDER BY use half precision (negligible for
> approximate cosine ranking).
> Requires **pgvector >= 0.7.0** (Neon/Supabase ship this).

### Separate Vector Database Pool (`server/vectorDb.ts`)

Vector operations use a dedicated connection pool that can point to a separate database (e.g., Neon with pgvector):

```typescript
const vectorUrl = env.VECTOR_DATABASE_URL || env.DATABASE_URL;

export const vectorPool = new Pool({
  connectionString: vectorUrl,
  max: 5,
  idleTimeoutMillis: 30_000,       // DB_IDLE_TIMEOUT_MS
  connectionTimeoutMillis: 10_000, // VECTOR_DB_CONNECTION_TIMEOUT_MS
  statement_timeout: 30_000,       // DB_STATEMENT_TIMEOUT_MS
  ssl: env.NODE_ENV === "production" && !isInternalHost ? { rejectUnauthorized: true } : false,
});
```

- When `VECTOR_DATABASE_URL` is set, vector operations go to a separate Neon instance.
- When unset, it falls back to `DATABASE_URL` (single-DB mode). `isVectorDbSeparate` records which mode is active, and the choice is logged at startup.
- The SSL rule is the main pool's, applied to whichever URL the pool uses, so the single-DB fallback to a Railway-internal `DATABASE_URL` connects without SSL.
- The pool is smaller (`max: 5`) since vector queries are less frequent but potentially longer-running.

### Vector Similarity Search

The `CoachingStorage.searchChunksByEmbedding()` method performs cosine distance similarity search using pgvector's `<=>` operator:

```sql
SELECT ..., embedding <=> $2::vector(3072) AS distance FROM document_chunks
WHERE user_id = $1 AND embedding IS NOT NULL
ORDER BY distance
LIMIT $3
```

The search is exact over one athlete's chunks, on purpose. It used to order by
the `::halfvec(3072)` cast so the planner could use the HNSW index, but that
index is shared by every athlete and returns at most `hnsw.ef_search` (default
40) of the nearest chunks overall before `user_id` is filtered, so an athlete
could get fewer than `topK` of their own, or none. The full-precision distance
matches no index, so the planner reads the athlete's chunks by
`idx_document_chunks_user_id` and sorts them. Its cost grows with that
athlete's own chunk count only, and it works on any pgvector version.

### Schema Bootstrapping

The `document_chunks` table is **not** managed by Drizzle migrations. Instead, it is created at application startup by `runStartupMaintenance()` in `server/maintenance.ts`, which calls `ensurePgvectorExtension()` and then `ensureVectorSchema()`. Together these:

1. Ensure the pgvector extension via `CREATE EXTENSION IF NOT EXISTS vector`
2. Check if the `document_chunks` table exists on the vector database and `CREATE TABLE` it if missing, with the `vector(3072)` column type
3. Migrate the `embedding` column from `text` to `vector` type if needed (for upgrades from earlier versions) — this must run before the HNSW index, since the index requires a vector column
4. Create the `idx_document_chunks_embedding_hnsw` HNSW index on `embedding::halfvec(3072)` (`halfvec_cosine_ops`, `m = 16`, `ef_construction = 64`) if it does not already exist. This step is best-effort: if it fails (e.g. pgvector < 0.7.0, which lacks `halfvec`), a warning is logged and startup continues — vector search still works via sequential scan.

The same `ensureVectorSchema()` pass also provisions **`food_embeddings`** for semantic food search: it `CREATE TABLE`s the table when missing and builds the `idx_food_embeddings_hnsw` HNSW index with the identical best-effort `halfvec` approach. Unlike `document_chunks`, it is keyed by `food_id` (one shared, non-per-user vector per cached food) with **no** foreign key to the main-database `foods` row — visibility is re-checked when results are resolved. Its columns are `food_id` (PK), `embedding vector(3072)`, `model`, `text_hash`, and `updated_at`; the `model` + `text_hash` pair lets the background backfill cron skip foods whose embedded text is unchanged. The query path and gating live in [Nutrition & Fuelling § AI usage](nutrition.md#7-ai-usage--safety).

Because this runs against the vector pool, the `document_chunks` and `food_embeddings` tables can live on a separate connection (`VECTOR_DATABASE_URL`) independent of the main migration history.

The whole pass is best-effort — it swallows its own errors so a vector-DB problem cannot block a deploy — so its outcome is reported instead of thrown. `getVectorSchemaStatus()` returns `pending` / `ok` / `degraded` (tables exist, an HNSW index could not be built) / `failed` (setup threw), the readiness probe surfaces it as `vectorSchema` on `/api/v1/health` **without** gating traffic on it, and the `failed` path also captures to Sentry. Check that field after a vector-DB restore: the readiness probe's vector check is a bare `SELECT 1`, which a reachable-but-empty database answers happily. `pnpm ops:reembed` runs the same setup outside the app, so an operator can provision and rebuild the vector DB without a deploy — see [Backup, Restore & DR](operations/backup-restore.md#5-restore--vector-db).

---

## Storage Layer

### Architecture

The storage layer follows a **repository pattern** with domain-oriented classes. The `IStorage` interface (defined in `server/storage/IStorage.ts`) is a composed object exposing each domain class as a property:

```typescript
export interface IStorage {
  users: UserStorage;
  workouts: WorkoutStorage;
  plans: PlanStorage;
  planProposals: PlanProposalStorage;
  planDayMoves: PlanDayMovesStorage;
  timeline: TimelineStorage;
  timelineAnnotations: TimelineAnnotationsStorage;
  athleteFacts: AthleteFactsStorage;
  analytics: AnalyticsStorage;
  analyticsResults: AnalyticsResultsStorage;
  coaching: CoachingStorage;
  idempotency: IdempotencyStorage;
  aiUsage: AiUsageStorage;
  push: PushStorage;
  mafTests: MafTestStorage;
  consent: ConsentStorage;
  nutrition: NutritionStorage;
  weeklyReviews: WeeklyReviewsStorage;
  recycleBin: RecycleBinStorage;
  sessionStreams: SessionStreamStorage;
  dataExport: DataExportStorage;
}
```

### Storage Classes

Each domain class owns a cohesive slice of functionality:

| Class | File | Responsibility |
|---|---|---|
| `UserStorage` | `server/storage/users.ts` | Users, chat, Strava/Garmin connections, custom exercises, notification bookkeeping |
| `WorkoutStorage` | `server/storage/workouts.ts` | Workout logs, exercise sets, Strava/Garmin/Health Connect activity dedupe |
| `PlanStorage` | `server/storage/plans.ts` | Training plans, plan days, scheduling, missed-day marking |
| `TimelineStorage` | `server/storage/timeline.ts` | Unified timeline and upcoming planned days |
| `TimelineAnnotationsStorage` | `server/storage/timelineAnnotations.ts` | Timeline annotation bands (injury/illness/travel/rest) |
| `AthleteFactsStorage` | `server/storage/athleteFacts.ts` | The athlete card (`athlete_facts`): list, list active, add, seed, update, delete, with the active-fact limit checked under a per-athlete advisory lock |
| `AnalyticsStorage` | `server/storage/analytics.ts` | Weekly stats, date-range queries, missed-workout reporting |
| `AnalyticsResultsStorage` | `server/storage/analyticsResults.ts` | Durable last-computed analytics results (Coach Insights, Race Predictor): get/upsert, engaged-user scan, atomic per-day recompute claim |
| `CoachingStorage` | `server/storage/coaching.ts` | Coaching materials and RAG document chunks (on the vector pool) |
| `IdempotencyStorage` | `server/storage/idempotency.ts` | Idempotency keys: get, claim, complete, release, and expired-row cleanup |
| `AiUsageStorage` | `server/storage/aiUsage.ts` | AI token usage logging, per-user and global daily-spend totals, the 7-day prune, and the per-user list for export |
| `PushStorage` | `server/storage/push.ts` | Web Push subscriptions and native device push tokens |
| `MafTestStorage` | `server/storage/mafTests.ts` | MAF test results and per-workout MAF analyses (create/update, lookup and delete by workout) |
| `ConsentStorage` | `server/storage/consent.ts` | Auditable consent decisions (record, read back for a DSAR) |
| `NutritionStorage` | `server/storage/nutrition.ts` | The nutrition module, delegating to `nutritionFoods.ts`, `nutritionLogs.ts`, `nutritionTargets.ts`, `nutritionFavorites.ts`, `nutritionRecipes.ts` and `nutritionShared.ts` |
| `PlanProposalStorage` | `server/storage/planProposals.ts` | AI plan-adjustment proposals (pending lookup, apply/dismiss transitions) |
| `PlanDayMovesStorage` | `server/storage/planDayMoves.ts` | The athlete's own plan-day moves for the coach's record: record (merging a corrected drag), list recent, prune |
| `WeeklyReviewsStorage` | `server/storage/weeklyReviews.ts` | Per-week athlete intents behind the weekly review |
| `RecycleBinStorage` | `server/storage/recycleBin.ts` | Recycle bin: list, restore (single or bulk-delete batch), purge; the delete-time snapshots themselves are written by `recycleBinCapture.ts` |
| `SessionStreamStorage` | `server/storage/sessionStreams.ts` | Session-grading streams: pending-fetch lists, the upsert, the read-budget ledger, and the unlink/disconnect purges |
| `DataExportStorage` | `server/storage/dataExport.ts` | Read side of the GDPR data export for user-owned rows no other storage method returns whole, all uncapped |

Shared query logic is extracted into helper modules: `server/storage/shared.ts` (e.g. joining exercise sets with workout dates), `planDayStatus.ts`, `timelineWindow.ts`, `absenceGuard.ts`, `exerciseSetOwners.ts`, `planRetirement.ts`, `raceDayView.ts`, `planSlot.ts`, `letGoGuard.ts` and `recycleBinCapture.ts` (the delete-time snapshot writers that `workouts.ts`, `plans.ts`, `healthConnectLogs.ts`, `services/bulkDeleteWorkouts.ts` and `services/combineWorkouts.ts` call inside their own transactions). `WorkoutStorage` is defined in `server/storage/workouts.ts` and binds some methods from sibling modules (`workoutLogReads.ts`, `healthConnectLogs.ts`, `exerciseSetOrder.ts`) so they still read as `storage.workouts.*`; custom exercises live on `UserStorage`.

### Composed Facade (`server/storage/index.ts`)

`server/storage/index.ts` composes the domain classes into a single `storage` object. Callers reach domains by name:

```typescript
const workouts = new WorkoutStorage();

export const storage: IStorage = {
  users: new UserStorage(),
  workouts,
  plans: new PlanStorage(),
  planProposals: new PlanProposalStorage(),
  planDayMoves: new PlanDayMovesStorage(),
  timeline: new TimelineStorage(workouts),
  timelineAnnotations: new TimelineAnnotationsStorage(),
  athleteFacts: new AthleteFactsStorage(),
  analytics: new AnalyticsStorage(),
  analyticsResults: new AnalyticsResultsStorage(),
  coaching: new CoachingStorage(),
  idempotency: new IdempotencyStorage(),
  aiUsage: new AiUsageStorage(),
  push: new PushStorage(),
  mafTests: new MafTestStorage(),
  consent: new ConsentStorage(),
  nutrition: new NutritionStorage(),
  weeklyReviews: new WeeklyReviewsStorage(),
  recycleBin: new RecycleBinStorage(),
  sessionStreams: new SessionStreamStorage(),
  dataExport: new DataExportStorage(),
};
```

Usage from routes and services:

```typescript
await storage.users.getUser(userId);
await storage.workouts.getWorkoutLog(logId, userId);
await storage.plans.getActivePlan(userId);
await storage.timeline.getTimeline(userId);
await storage.analytics.getWeeklyStats(userId, start, end);
await storage.coaching.searchChunksByEmbedding(userId, embedding, topK);
```

Adding a new storage method means editing exactly one file — the owning domain class — rather than also wiring it through a central facade.

### Notable Storage Patterns

- **Upserts**: `UserStorage.upsertUser()` and `upsertStravaConnection()` use Drizzle's `onConflictDoUpdate` for idempotent writes.
- **Cascading status updates**: a plan day's status follows its linked logs. `createWorkoutInTx` (`server/services/workoutService/workouts.ts`) and the bulk Strava insert `WorkoutStorage.createWorkoutLogs()` mark the linked plan day `"completed"`; deletes and re-links call `syncPlanDayStatusFromWorkouts` (`server/storage/planDayStatus.ts`), which recomputes it under a row lock.
- **Token encryption**: Strava access and refresh tokens, and the Garmin email, password and OAuth token blobs, are encrypted (`encryptToken()`, `server/crypto.ts`) before storage and decrypted on read.
- **Batch operations**: `CoachingStorage.replaceChunks()` batch-inserts in groups of 100 using raw SQL through the vector pool.
- **Transactions**: `PlanStorage.deleteTrainingPlan()` and `schedulePlan()` use Drizzle transactions (`schedulePlan()` joins the caller's when one is passed, as plan generation does). `CoachingStorage.replaceChunks()` uses raw `BEGIN/COMMIT/ROLLBACK` on the vector pool.

---

## Migrations

### Drizzle Kit Workflow

Three npm scripts manage migrations:

| Command | Description |
|---|---|
| `pnpm run db:generate` | Generates a new SQL migration from schema changes (`drizzle-kit generate`) |
| `pnpm run db:migrate` | Applies pending migrations to the database (`drizzle-kit migrate`) |
| `pnpm run db:check` | Validates that the schema and migrations are in sync (`drizzle-kit check`) |

CI (`.github/workflows/migrations.yml`) runs `db:check`, then `db:generate` followed by `git diff --exit-code migrations/` so a schema change without its migration fails, and applies the full chain to a fresh PostgreSQL 16 + pgvector database twice (the second run must be a no-op), checking the applied count against the journal.

### Migration Files

Migrations are stored in the `migrations/` directory as numbered `.sql` files. There are currently **131 migrations**, `0000` through `0130`:

```
migrations/
  0000_huge_sentry.sql
  0001_flippant_shriek.sql
  0002_handy_living_lightning.sql
  ...
  0016_rename_hyrox_station_to_functional.sql
  0017_workout_logs_strava_unique.sql
  0018_backfill_plan_dates_and_workout_links.sql
  0019_add_idempotency_keys.sql
  ...
  0027_add_coach_notes.sql
  0028_plan_day_exercise_sets.sql
  ...
  0041_workout_structure_primitives.sql
  ...
  0046_complex_workout_block_scores.sql
  0047_last_magik.sql
  0048_shared_runtime_state.sql
  0049_exercise_load_tags.sql
  0050_rapid_stingray.sql
  0051_slow_omega_flight.sql
  0052_unusual_red_wolf.sql          # text_pattern_ops index on server_runtime_cache.key
  0053_dizzy_omega_sentinel.sql      # garmin_connections credential columns -> nullable
  0054_hot_roxanne_simpson.sql       # plan_days (plan_id, scheduled_date) index
  0055_next_hammerhead.sql           # users.user_timezone (drives per-user local-time crons)
  0056_magical_marvex.sql            # users.division + users.gender
  0057_broken_mordo.sql              # exercise_sets.version
  0058_eminent_shaman.sql            # training_plans.generation_started_at (in-flight guard)
  0059_natural_nomad.sql             # analytics_results table
  ...
  0091_lyrical_human_fly.sql         # dedupe versioned targets + in-flight plan generations
  0092_old_wraith.sql                # users.erasure_requested_at
  0093_device_activity_links.sql     # workout_logs device-link + link-suggestion columns
  0094_counts_as_training.sql        # workout_logs.counts_as_training
  0095_recycle_bin_items.sql         # recycle_bin_items table (90-day soft delete)
  0096_drop_redundant_chat_messages_user_id_index.sql  # drop idx_chat_messages_user_id
  0097_email_digests_notify_hour.sql # users: three more email toggles, notify_hour, claim ledgers
  0098_per_email_notify_hours.sql    # users: per-email notify_hour_* overrides
  0099_drop_redundant_workout_logs_user_id_index.sql   # drop idx_workout_logs_user_id
  0100_amusing_moonstone.sql         # drop idx_exercise_sets_workout_log_id / _plan_day_id
  0101_heavy_rogue.sql               # drop idx_workout_structure_blocks_workout_log_id / _plan_day_id
  0102_widen_users_gender.sql        # users.gender varchar(16) -> varchar(32)
  0103_training_plans_engine_state.sql               # training_plans.engine_state
  ...
  0106_plan_days_priority_and_recovery.sql           # plan_days.priority / recovery / missed_on
  0107_plan_days_recovery_undo.sql                   # plan_days.recovery_undo
  0108_workout_log_streams.sql                       # workout_log_streams table
  ...
  0115_athlete_facts.sql                             # athlete_facts table
  ...
  0118_plan_day_moves.sql                            # plan_day_moves table
  ...
  0120_workout_logs_auto_link_recording_only.sql     # workout_logs.auto_link_recording_only
  0121_pending_proposal_unique_and_constraint_parity.sql  # one pending proposal per athlete
  0122_food_servings_unique_and_fk_indexes.sql       # FK indexes + uq_food_servings_shared
  ...
  0125_device_push_tokens.sql                        # device_push_tokens table
  0126_health_connect_ids.sql                        # health_connect_id on workout_logs / recycle_bin_items
  0127_ai_usage_logs_system_rows.sql                 # ai_usage_logs.user_id nullable, for spend no athlete caused
  0128_document_chunks_no_foreign_keys.sql           # drops document_chunks FKs where push created them (no-op on main)
  0129_usda_portion_amounts.sql                      # clears cached USDA portions that lost their amount ("oz" at 85 g)
  0130_skipped_days_with_a_log.sql                   # completes skipped plan days that have a workout on them
  meta/
    _journal.json
    0000_snapshot.json
    ...
    0130_snapshot.json
```

- **SQL files**: Each migration contains the raw SQL statements.
- **`meta/_journal.json`**: Tracks migration ordering and versions.
- **`meta/NNNN_snapshot.json`**: Full schema snapshots at each migration point.

Migrations `0008`, `0010`, `0012`, `0013` and `0014`, which related to `document_chunks`, are no-ops on the main database (the vector DB schema is managed at startup). They contain only `SELECT 1;` placeholders. (`0009` and `0011` in that range are ordinary migrations.)

Notable recent migrations:
- `0016`: Renames the exercise category `hyrox_station` to `functional` in `exercise_sets` and `custom_exercises`
- `0017`: Adds the partial unique index `idx_workout_logs_user_strava_unique` on (`user_id`, `strava_activity_id`) in `workout_logs`
- `0018`: Backfills `training_plans.start_date`/`end_date` and the workout-to-plan links
- `0019`: Creates the `idempotency_keys` table for server-side idempotency
- `0027`: Adds coach-note columns to `plan_days` (`ai_rationale`, `ai_note_updated_at`, `ai_inputs_used`) so the auto-coach can persist prescriptive rationale per day.
- `0028`: Adds `plan_day_id` FK on `exercise_sets`, allowing coach-prescribed exercises to be attached to a plan day before any workout is logged.
- `0041`: Adds the `workout_structure_blocks` and `workout_structure_steps` tables — the structured-format (EMOM/AMRAP/interval) primitives.
- `0043`: Adds EMOM support to structured blocks.
- `0044`: Adds the unique index on `(block_id, minute_index)` in `workout_structure_steps`.
- `0046`: Adds the `score` JSONB column to `workout_structure_blocks`.
- `0047`: Adds the `onboarding_completed` column to `users`.
- `0048`: Adds `rate_limit_buckets` and `server_runtime_cache` so rate limits and short-lived auth/AI/RAG caches are shared across app replicas.
- `0055`: Adds `user_timezone` to `users`, enabling the per-user local-time gating used by the email and analytics-recompute crons.
- `0058`: Adds `generation_started_at` to `training_plans`, the marker that lets the API reject a second plan generation while one is already in flight.
- `0059`: Creates the `analytics_results` table — the durable store for the last computed Coach Insights / Race Prediction (instant-paint + midnight recompute).
- `0062`–`0063`: Create the nutrition module tables (`foods`, `food_servings`, `food_log_entries`, `nutrition_targets`, `food_favorites`, `recipes`, `recipe_ingredients`).
- `0069`–`0071`: Add `foods.last_fetched_at` (cache-freshness re-fetch) and expand the `foods.source` CHECK constraint to cover the branded providers (`edamam`, `fatsecret`, `spoonacular`).
- `0074`: Enables the `pg_trgm` extension and adds trigram GIN indexes on `lower(foods.name)` / `lower(foods.brand)` for typo-tolerant ("did you mean") food search, gated at query time by `NUTRITION_FUZZY_ENABLED`.
- `0083`: Adds `plan_days.skip_reason` (with a CHECK constraint) so a skipped session records *why*.
- `0084`: Adds the nutrition push-reminder toggles and their send-claim ledgers to `users`.
- `0085`: Creates the `weekly_reviews` table plus the `(user, week)` unique index behind the in-app weekly review.
- `0086`: Adds `users.training_constraints` — the athlete's durable injuries/equipment/scheduling limits, previously discarded after plan generation.
- `0088`: Adds `exercise_sets.weight_unit` / `distance_unit`.
- `0089`: Adds `training_plans.retired_on`.
- `0091`: Dedupes `meal_targets` / `nutrition_targets` and adds the unique indexes that stop a second versioned row per effective date; also fails all but one in-flight plan generation per athlete and adds `uq_training_plans_user_in_flight`.
- `0092`: Adds `users.erasure_requested_at`, the point-of-no-return stamp for [account erasure](operations/account-erasure.md).
- `0093`: Adds the device-link columns on `workout_logs` (`device_link_source`, `device_link_confidence`, `device_activity`, and the two suggestion FKs) that let a synced activity enrich or complete an existing session.
- `0094`: Adds `workout_logs.counts_as_training`, so a non-training device import is excluded from load and adherence.
- `0095`: Creates `recycle_bin_items` — the 90-day soft-delete store for workouts, plan days and training plans.
- `0096`, `0099`, `0100`: Drop single-column indexes that a composite index already leads with — `idx_chat_messages_user_id` (served by `idx_chat_messages_user_time`), `idx_workout_logs_user_id` (served by `idx_workout_logs_user_date` / `idx_workout_logs_user_started_at`), and `idx_exercise_sets_workout_log_id` / `idx_exercise_sets_plan_day_id` (served by the `workout_log_id`- and `plan_day_id`-led composites). Each added write cost with no read benefit.
- `0097`: Adds the `email_weekly_review_reminder`, `email_today_session` and `email_analysis_digest` toggles, `notify_hour` (default `7`, with `users_notify_hour_check`) and the three matching `last_*_at` claim ledgers to `users`.
- `0098`: Adds the five per-email `notify_hour_*` overrides to `users`, each with its own `0..23` CHECK.
- `0106`: Adds `plan_days.priority`, `plan_days.recovery` and `plan_days.missed_on` (with CHECK constraints on the first two) for session priority tiers and missed-session recovery. All three are nullable, so existing rows need no backfill: an unset tier is inferred from the day's title at read time.
- `0107`: Adds `plan_days.recovery_undo`, the record that lets a fold or shorten be undone. Nullable: sessions moved before it existed simply offer no undo.
- `0108`: Creates `workout_log_streams`, the compact HR/pace streams session grading reads. A new table only; existing runs are backfilled by the `sessionStreamBackfill` cron, not the migration.
- `0120`: Adds `workout_logs.auto_link_recording_only` (NOT NULL, default `false`), the durable mark of a plan-day log an auto device link created from the recording alone, which outlives an unlink (D12). No backfill: every existing row is right at `false`, since the auto links made before D12 copied the prescription in and no log of the new shape existed before the column.
- `0122`: Indexes for lookups and cascades that scanned whole tables (PF11, PF16-PF18): `chat_messages.proposal_id` (partial), `plan_adjustment_proposals.plan_id`, `plan_day_moves.plan_day_id`, `food_favorites.food_id`, `strava_connections.strava_athlete_id` and `users.user_timezone`; and `uq_food_servings_shared`, one copy of each shared serving per (`food_id`, `label`, `grams`), after deleting the duplicates concurrent first opens of a USDA food left, in the same migration ([pending-manual-steps.md](operations/pending-manual-steps.md) has the verification query).

### Startup Migration

In addition to Drizzle Kit migrations, `runStartupMaintenance()` in `server/maintenance.ts` runs at application startup to:

1. Test the database connection (`testDatabaseConnection`): up to four attempts, each with a 15-second timeout, backing off exponentially from 2 seconds
2. Execute Drizzle migrations (`runDrizzleMigrations`) under a non-blocking Postgres advisory lock: an instance that finds another holding it skips `migrate()`, since that one applies the same migrations
3. Assert the critical tables exist (`assertCriticalTablesExist` in `server/migrationGuards.ts`: `users`, `workout_logs`, `plan_days`, `foods`, `analytics_results`) — throws rather than serve an empty or partial schema — and that every table and column the Drizzle schema declares is present (`assertSchemaColumnsExist`, same file; `document_chunks` excepted), so a release whose migration did not run (skipped by the migrator, as 0019 was, or rolled back) fails its deploy instead of failing every query on the new columns. Before that check, boot compares the ledger with the journal (`findUnappliedMigrations`, same file) and logs any unapplied entry by name; the check's error names it too
4. Ensure the pgvector extension (`ensurePgvectorExtension`)
5. Bootstrap the vector schema (`ensureVectorSchema`)
6. Mark past planned days as missed and reset `isAutoCoaching` flags older than the cron's stale threshold (`STALE_AUTO_COACHING_THRESHOLD_MS`), so a replica booting mid-deploy leaves another replica's in-flight run alone
7. Fail plan generations left `pending`/`generating` for over an hour by a crashed worker (`failStalePlanGenerations`); the `stalePlanGenerations` cron repeats this every 10 minutes
8. Restore the persisted AI circuit-breaker state from `server_runtime_cache` (`loadPersistedBreakerState`)
9. Run the opt-in encryption-key rotation sweep (`maybeReencryptOnBoot`), a no-op unless `ENCRYPTION_KEY_V2` is set and `ENCRYPTION_REENCRYPT_ON_BOOT=true`

Steps 6–7 log a warning and continue on failure; steps 8–9 swallow their own errors.

### Adding Indexes on Large Tables

`CREATE INDEX` takes a lock that blocks writes to the table for the duration of
the build. On small tables this is instant; on large/hot tables (`workout_logs`,
`exercise_sets`, `plan_days`) it can stall writes during a deploy, because the
in-process `runDrizzleMigrations()` applies migrations at startup while the new
instance boots.

Production applies its migrations this way too: there is no separate schema
step, and `drizzle-kit push` must never be run against it
([pending-manual-steps.md](operations/pending-manual-steps.md)).

Drizzle Kit cannot emit `CREATE INDEX CONCURRENTLY` — the migrator runs every
pending migration in one transaction, and `CONCURRENTLY` cannot run inside one.
So for an index on a large table, build it **out-of-band** in a low-traffic
window, before the release that carries its migration deploys:

```sql
-- Run manually (psql / one-off job), NOT inside a drizzle migration:
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workout_logs_user_date
  ON workout_logs (user_id, date DESC);
```

Keep the index declared in `shared/schema/tables.ts` so the schema stays the
source of truth and `db:check` passes, and **edit the generated migration's
statement to `CREATE INDEX IF NOT EXISTS`** before committing it, so it is a
no-op where the concurrent build already ran. Do not leave the plain
`CREATE INDEX`: on a database that already has the index it fails with "already
exists", which rolls back the whole batch. `runDrizzleMigrations()` classifies
that error as benign (it is what a push-built CI database produces), so boot
carries on with nothing applied, and every later boot fails the same way until
someone notices: the index's migration and every one after it never run. Boot
logs those as pending by name (`findUnappliedMigrations`), and the schema check
fails the deploy once one of them adds a column. Small-table indexes need none
of this — leave them inline in the normal generated migration.

---

## Transaction Patterns

Drizzle transactions are used for atomic multi-table operations. Example from `replaceExerciseSetsAndStructureByOwner()` in `server/services/workoutService/persistence.ts` (`server/services/workoutService.ts` is only a barrel re-exporting the `workoutService/` modules):

```typescript
// Replace an owner's exercise sets and structure atomically — delete old, insert new
await db.transaction(async (tx) => {
  await tx.delete(exerciseSets).where(exerciseSetOwnerCondition(owner));
  await tx.delete(workoutStructureBlocks).where(structureBlockOwnerCondition(owner));
  if (setRows.length > 0) {
    await tx.insert(exerciseSets).values(setRows);
  }
  if (structureBlocks !== undefined) {
    structureSetCount = await replaceStructureForOwner(tx, owner, structureBlocks, structureReplacementOptions(setRows.length));
  }
});
```

The workout creation flow is a single transaction: `createWorkoutAndScheduleCoaching()` in `server/services/workoutService/workouts.ts` opens it with `db.transaction`, runs `createWorkoutInTx()` inside it, and, when the athlete has AI coaching on, sets `users.is_auto_coaching` in the same transaction. `createWorkoutInTx()`:

1. Inserts the `workoutLogs` record — for a plan-day log it first takes the plan day's lock, and a create with no exercises or structure of its own returns the log already on that day instead of inserting (`existingLogForPlainConfirm`)
2. If linked to a plan day, updates `planDays` status to `"completed"` via JOIN-based update
3. Expands the client's parsed exercises into `exerciseSets` rows (using `expandExercisesToSetRows()`) and inserts `customExercises` for any new custom exercise names (`onConflictDoNothing`) — or, when none were sent for a plan-day log, copies the day's prescribed sets and structure into the log
4. For a plan-day log, writes the adherence snapshot (`planned_set_count` etc.)
5. Replaces the log's structure blocks when the request or parse resolved any

Anything slow or external stays outside that transaction: the AI parse fallback (`parseExercisesFromText`, in `server/services/workoutUseCases.ts`) runs before it opens, and the auto-coach job is enqueued after commit. The reparse paths likewise call the AI provider first and then persist through a replace transaction like the one above, so old sets are never deleted without their replacements being inserted.

**Custom exercise deduplication** (`extractAndDeduplicateCustomExercises()` in `server/services/workoutService/setRows.ts`) uses a `Map` with "last-wins" strategy:

```typescript
// Single-pass deduplication using Map (O(N) instead of O(N^2))
const uniqueCustomExs = new Map<string, { userId: string; name: string; category: string }>();
for (const ex of exercises) {
  if (ex.exerciseName === "custom" && ex.customLabel) {
    uniqueCustomExs.set(ex.customLabel, {
      userId, name: ex.customLabel, category: ex.category || "conditioning",
    });
  }
}
```

---

## Indexing Strategy

### Summary by Table

**plan_days** (5 indexes):
- Single-column: `scheduled_date`, `status`
- Composite: `(plan_id, week_number)` for week-based queries, `(plan_id, status)` for filtering by plan and completion state, `(plan_id, scheduled_date)` for the date-ordered plan read

**workout_logs** (13 indexes -- most heavily indexed):
- Single-column: `date`, `plan_day_id`, `plan_id`, `strava_activity_id`, `garmin_activity_id`, `source`
- Composite: `(user_id, date)` for the most common query pattern (user's workouts by date), `(user_id, started_at)`. Both lead with `user_id`, so there is no standalone `user_id` index (dropped in migration 0099)
- Partial unique: `(user_id, strava_activity_id)`, `(user_id, garmin_activity_id)` and `(user_id, health_connect_id)` (migration 0126) for per-user import dedupe
- Device-link suggestions (migration 0093): `suggested_plan_day_id`, `suggested_workout_log_id`

**exercise_sets** (4 indexes):
- Single-column: `exercise_name`
- Composite: `(workout_log_id, sort_order)` for ordered display, `(workout_log_id, exercise_name)` for per-exercise lookups within a workout, `(plan_day_id, sort_order)` for prescribed-row ordering. These lead with the two owner columns, so there are no standalone `workout_log_id` / `plan_day_id` indexes (dropped in migration 0100)

**chat_messages** (2 indexes):
- Composite: `(user_id, timestamp)` for chronological retrieval per user; it also serves `user_id`-only lookups, which is why the single-column `user_id` index was dropped (migration 0096)
- Partial: `proposal_id` `WHERE proposal_id IS NOT NULL`, for the FK's `ON DELETE SET NULL` (migration 0122)

Every foreign-key column leads some index, so deleting a parent row never scans the referencing table; `shared/schema/tableIndexes.test.ts` fails on a new FK without one (PF18).

**document_chunks** (3 indexes):
- Single-column: `material_id`, `user_id`
- `idx_document_chunks_embedding_hnsw` — HNSW index on `embedding::halfvec(3072) halfvec_cosine_ops` for fast approximate cosine similarity search. The per-athlete chunk search no longer uses it (see [Vector Similarity Search](#vector-similarity-search)). Built on the `halfvec` (half-precision) cast because 3072-dim embeddings exceed pgvector's 2000-dim HNSW limit for native `vector`. Created on boot by `server/maintenance.ts` after the `vector` extension is confirmed, so the index lives on the vector database regardless of migration history.

**coaching_materials** (1 index):
- Single-column: `user_id`

**custom_exercises** (1 index):
- Unique composite: `(user_id, name)` to prevent duplicate exercise names per user; it also serves `user_id`-only lookups, which is why the single-column `user_id` index was dropped

**training_plans** (2 indexes):
- Single-column: `user_id`
- `uq_training_plans_user_in_flight` -- **partial** unique on (`user_id`) `WHERE generation_status IN ('pending', 'generating')` (migration 0091). One in-flight generation per athlete, so a double-submit cannot start a second AI run. Partial, so finished plans (`ready` / `failed` -- every historical row) are unaffected; the startup stuck-generation sweep keeps a crashed worker from wedging the athlete behind it.

**analytics_results** (2 indexes):
- Unique composite: `(user_id, feature)` — one stored result per user+feature (the upsert target)
- Single-column: `feature` — for the engaged-user recompute scan

---

## Performance Considerations

**Coalesced Analytics Cache:**
The analytics routes (`server/routes/analytics.ts`) use three in-memory promise caches — exercise sets (`getExerciseSetsCoalesced`), the column-slim sets behind Personal Records (`getPersonalRecordSetsCoalesced`, keys prefixed `pr-`) and workout logs (`getWorkoutLogsCoalesced`, prefixed `wl-`) — to prevent redundant DB queries within a single process. All three are built by `createCoalescedCache()` in `server/services/analyticsRouteCache.ts`, which also exports `invalidateAnalyticsCachesForUser()`. Every workout write path calls it to drop that athlete's entries from this process's caches instead of waiting out the TTL (D10, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)): the workout and exercise-set use cases (`server/services/workoutUseCases.ts`, `server/usecases/workouts/mutateExerciseSet.usecase.ts`); the workout routes for delete, bulk delete, combine, seed-from-plan, reparse, device link and unlink, and the assisted-migration backfill; recycle-bin restore; the Strava and Garmin syncs when they import anything; the Health Connect sync when it imports or deletes anything (`server/routes/healthConnect.ts`); reopening a completed plan day (`updatePlanDayStatus`, which deletes or unlinks its logs and releases a Strava recording); and deleting a plan or a plan day, which sets `workout_logs.plan_day_id` to NULL. Other app instances keep their own copies until the TTL runs out. These caches only coalesce duplicate DB reads and are not part of abuse prevention or AI provider-spend controls; those shared concerns use the Postgres-backed runtime-state tables above. The cache entry stores the *pending* promise, so concurrent callers on the same replica share the same in-flight query. This in-memory coalescing is separate from the durable [`analytics_results`](#analytics_results) store, which persists the last *computed* Coach Insights / Race Prediction across restarts for instant paint and the midnight recompute.

```typescript
// Multiple concurrent requests for the same user's analytics data
// share a single database query via a cached Promise
const cacheKey = `${keyPrefix}${userId}-${from ?? "none"}-${to ?? "none"}`;
const entry = cache.get(cacheKey);
if (entry && (now - entry.timestamp < CACHE_TTL_MS)) {
  return entry.promise; // Return the same Promise to all callers
}
```

| Knob | Value | Source |
|---|---|---|
| TTL | 5 minutes (`ANALYTICS_CACHE_TTL_MS`) | `server/constants.ts` |
| Max entries per cache | 500 (`MAX_CACHE_SIZE`) | `server/services/analyticsRouteCache.ts` |
| Eviction | Expired entries first, then oldest-by-timestamp once over the size cap | `evictStale()` in `server/services/analyticsRouteCache.ts` |
| Failure handling | Rejected promises are removed from the cache so the next caller retries immediately | `.catch` in the coalescer |

This coalescing pattern means three concurrent `/training-overview` requests for the same user/window result in one DB query, not three — and the week-over-week delta computation (which fetches both the current and previous windows in parallel via `Promise.all`) reuses the cached promise for the prior window on subsequent requests within the TTL.

**N+1 Avoidance:**
- `getExerciseSetsByWorkoutLogs(ids[])`: Batch-fetches exercise sets for multiple workouts in a single query, avoiding per-workout queries on the timeline.
- `getAllExerciseSetsWithDates(userId, from?, to?)`: Fetches all sets in a date range in one query for analytics computation.

**Key Index Usage:**
- `idx_workout_logs_user_date` -- Most-used index. Powers timeline queries (WHERE userId = ? ORDER BY date).
- `idx_exercise_sets_workout_sort` -- Powers ordered exercise display within a workout.
- `idx_plan_days_plan_status` -- Composite index for "find all planned days in a plan" (used by auto-coach).

---

## Type Safety

### drizzle-zod Integration

Insert schemas are generated from Drizzle table definitions using `createInsertSchema()` from `drizzle-zod`, then refined with Zod extensions:

```typescript
// Auto-generated from the table, omitting server-managed fields
export const insertTrainingPlanSchema = createInsertSchema(trainingPlans).omit({
  id: true,
}).extend({
  goal: z.string().max(500).nullable().optional(),
});
```

This pattern is used for all entity insert/update schemas, which live in the `shared/schema/types/` modules (e.g. `plans.ts`, `workouts.ts`, `coaching.ts`, `connections.ts`, `annotations.ts`). `createInsertSchema` and the shared patched `z` instance come from `shared/schema/zod.ts`, which binds `drizzle-zod` to the same `zod` constructor used elsewhere (required for the `.openapi()` prototype patch).

### Inferred Types

Drizzle's `$inferSelect` and `$inferInsert` utilities generate TypeScript types directly from table definitions:

```typescript
export type User = typeof users.$inferSelect;        // Row read from DB
export type UpsertUser = typeof users.$inferInsert;   // Data for insert/upsert
```

These types are used throughout the storage layer and API routes, ensuring that column names, types, and nullability are always in sync with the database schema.

### Validation Schemas

Request-level validation schemas are defined alongside the types in the `shared/schema/types/` modules:

- `updateUserPreferencesSchema` (`users.ts`) -- validates preference updates with enum constraints
- `chatRequestSchema` (`requests.ts`) -- validates chat messages with length limits, truncates history to last 20 messages
- `parseExercisesRequestSchema` (`requests.ts`) -- validates free-text exercise parsing input (up to 2,000 characters)
- `importPlanRequestSchema` (`requests.ts`) -- validates CSV import payloads (up to 100K characters)
- `schedulePlanRequestSchema` (`requests.ts`) -- validates start date format
- `exercisesPayloadSchema` (`workouts.ts`) -- validates arrays of exercise data (up to 200 exercises)
- `generatePlanInputSchema` (`ai.ts`) -- validates AI plan generation parameters
- `insertCoachingMaterialSchema` (`coaching.ts`) -- validates coaching material uploads (up to 1.5M characters)

### Enums

Type-safe enums are defined in `shared/schema/enums.ts` as `as const` arrays with a derived union type. They include:

- `WorkoutStatus`: `"planned" | "completed" | "missed" | "skipped"`
- `ExerciseCategory`: `"functional" | "running" | "strength" | "conditioning"`
- `PlanDayPriority`: `"key" | "supporting" | "optional"`
- `PlanDayRecovery`: `"folded" | "shortened" | "let_go"`
- and others for skip reasons, meal types, device links, recycle-bin entities, session streams, chat messages, athlete facts, plan-day moves and device platforms

### Exercise Definitions

The canonical exercise list is defined in `shared/schema/exercises.ts` as `EXERCISE_DEFINITIONS`, mapping exercise keys (e.g., `skierg`, `back_squat`) to their display labels, categories, and applicable measurement fields. The `ExerciseName` type is derived from the keys of this object.

---

See also: [Server -- Storage Layer Usage](server.md), [AI and RAG -- documentChunks](ai-and-rag.md#rag-pipeline), [Architecture -- Schema Pipeline](architecture.md#5-schema-pipeline)
