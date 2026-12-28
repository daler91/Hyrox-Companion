# Android app: catching up with the web

Written 2026-11-09 from two inventories:
- the web client's features (`client/src`);
- the Android app's features (`mobile/`).

At that point, the app used 58 of the 174 endpoints in its generated client.

Every gap below already has a server endpoint, so closing one is client work only. A wave is a pull request or two. Each wave is ordered by how often an athlete meets the feature. Tick a line when it ships.

## Wave 1: the daily training loop

### Workout detail (logged workout)
- [x] **Ask coach** about this workout in its own thread, pre-seeded with the workout. The chat sends `focusWorkoutLogId` or `focusPlanDayId`; history comes from `GET /chat/history?focus…`.
- [x] Edit the title, RPE, notes, duration and time of day — `PATCH /workouts/{id}`.
- [x] Delete, with an undo toast — `DELETE /workouts/{id}`, then `POST /recycle-bin/{id}/restore`.
- [x] Add and delete sets — `POST /workouts/{id}/sets`, `DELETE /workouts/{id}/sets/{setId}`.
- [x] Add an exercise from the library (the catalogue is already in `core`).
- [x] Reorder exercises — `PATCH /workouts/{id}/set-order`.
- [x] **Last time** and **next target** rows per exercise — `GET /exercises/{name}/history`.
- [x] Session grade card ("did the session do its job") — `GET /workouts/{id}/session-grade`.
- [x] Link to a plan day, or unlink — `PATCH /workouts/{id}/plan-day`.
- [x] Counts-as-training switch — `PATCH /workouts/{id}`.
- [x] Device detail: pace, cadence, power, calories, moving time.

### Timeline
- [x] Move a session from a menu: Today / Tomorrow / +7 days / Pick date. A planned day uses `PATCH /plans/days/{id}` with `scheduledDate`; a logged one uses `PATCH /workouts/{id}` with `date`.
- [x] Skip dialog: **Move instead** — Tomorrow / Next week / pick date.
- [x] Delete a skipped plan day, with undo — `DELETE /plans/days/{id}`, then restore.
- [x] **Load older workouts**: cursor paging with `GET /timeline?before=`.
- [x] Status filter: All / Completed / Planned / Missed / Skipped.
- [x] Annotations (injury, illness, travel, rest block): day cards, plus create, edit and delete — `/timeline-annotations`.
- [x] "This week" card: today's session, plan week and phase, race countdown, station radar.
- [x] PR trophies on exercise chips — `GET /personal-records`.
- [x] Coach note with its "based on" chips.
- [x] What a missed session changed (web: `MissedSessionHoldNote`, `MissedAftermathNote`, the recovery sheet's follow-on
  list; app: `MissedSessionNotes.kt`):
  - on a held session, the always-visible line "Adjusted after the session you missed on Tue Nov 24 · Back Squat:
    102.5 → 100 kg", from `aiInputsUsed.missedSessionHold`;
  - on the missed or skipped session's own card, which upcoming sessions were held for it and how many others the coach
    has gone over since, worked out from the timeline's entries;
  - under "Let it go" in the recovery sheet, what staying missed changes — the preview's `followOn` lines.
- [x] "Coach reviewing" banner while the auto-coach runs.
- [x] Strava badge:
  - link or unlink an activity — `POST`/`DELETE /workouts/{id}/device-link`;
  - "Was this your …?" suggestion — `DELETE …/device-link/suggestion`.

### Plan day (log and preview sheets)
- [x] Edit the prescription text (main, accessory, notes) — `PATCH /plans/days/{id}`.
- [x] Re-parse from text or a photo — `POST /plans/days/{id}/reparse`, `…/reparse-from-image`.
- [x] Sets table: edit, add, delete, reorder — `/plans/days/{id}/sets`, `…/set-order`.
- [x] Session priority (Key / Supporting / Optional) — `PATCH /plans/days/{id}`.
- [x] Rename the title — `PATCH /plans/days/{id}` with `focus`.

### Log workout
- [x] Add an exercise by hand from the library; reorder exercises.
- [x] **Duplicate last workout** — `GET /workouts/latest`.
- [x] Connect to a plan day — `GET /plans/{id}`, then `planDayId` on save: a day, `null` for "No plan", or nothing for "Match automatically".
- [x] Extra fields: time of day, distance, average and max heart rate.

## Wave 2: weekly review and analytics

- [x] **Weekly review** screen:
  - summary, highlights, sessions and next-week intent — `GET /weekly-review`, `POST /weekly-review/intent`;
  - a timeline prompt from Sunday evening to Tuesday;
  - the `/review` link from emails and push.
- [x] Analytics **Race predictor**: prediction, percentile, readiness, segment breakdown — `GET /race-prediction`.
- [x] Analytics **Session quality** — `GET /session-grades`.
- [x] Analytics **Coach insights**: generate and regenerate — `/coach-insights`.
- [x] Analytics **Breakdown**: categories, movement patterns, muscle map (all already in the overview response).
- [x] Overview:
  - AI chart explanations — `/overview-analysis`;
  - charts for the ACWR trend, form and monotony, body-system load, the consistency heatmap, and RPE, duration and mileage trends;
  - annotation bands on the charts.
  - Left out: the body-system card's "Show as table" view. Instead, each tile's bars read their weekly values aloud.
- [x] **MAF trend** for MAF-style athletes — `GET /maf-tests`.
- [x] **Fuelling** tab: intake against training load — `GET /nutrition/block`.

## Wave 3: nutrition

- [x] **Describe a meal** (AI) — `POST /nutrition/parse/text`. **Snap a meal** — `…/parse/photo`. Both open a review sheet, then `POST /nutrition/logs/batch`.
- [x] **Barcode** scan or entry — `POST /nutrition/foods/barcode`. Scanning uses Google's code scanner from Play services, which needs no camera permission; typing the number works everywhere.
- [x] **Nutrition label** scan — `POST /nutrition/parse/label`, which pre-fills a custom food, with "Save & log".
- [x] Favourites and recent quick-add — `/nutrition/favorites`, `GET /nutrition/foods/recent`.
- [x] Remember the usual portion for each food.
- [x] Log again today; copy yesterday's meal; repeat the previous day — `POST /nutrition/logs/repeat`.
- [x] Custom foods and named portions — `/nutrition/foods`, `…/servings`.
- [x] Recipes — `/nutrition/recipes`.
- [x] Per-meal target overrides — `/nutrition/meal-targets`.
- [x] Targets: calculate from the profile; scale carbs by training load; adaptive targets.
- [x] Energy balance card (already in the summary response); micronutrients (`GET /nutrition/micros`); AI insights (`/nutrition/insights`).
- [x] Session fuelling:
  - before a planned session — `GET /nutrition/planned-session-estimate/{planDayId}`;
  - around a logged one — `GET /nutrition/session-fuelling/{workoutId}`;
  - a fuelling chip on each timeline day — `GET /nutrition/summary-range`.
- [x] The fuelling target chip on each planned session's timeline card (FuellingTargetChip). Its duration and effort
  come from the athlete's expected values, else `sessionEstimate` on planned timeline entries
  ([mobile-shared-logic.md](mobile-shared-logic.md) serves `plannedSessionEstimate` from the API rather than porting it).

## Wave 4: plans, coach extras, settings

- [x] Plan tools:
  - rename — `PATCH /plans/{id}`;
  - goal — `…/goal`;
  - reschedule — `POST /plans/{id}/schedule`;
  - archive or restore — `…/retirement`;
  - delete, with undo.
- [x] Generate an AI plan outside onboarding, including "supersede the current plan".
- [x] Coach:
  - workout suggestions with Apply — `/timeline/ai-suggestions`;
  - voice dictation;
  - AI budget warning;
  - training-style badge.
- [x] Settings → Training:
  - race profile: division, gender, age;
  - body composition;
  - resting and max heart rate, FTP;
  - meals per day;
  - weekly workout goal;
  - adherence-insights toggle;
  - training style, including MAF setup.
- [x] **Athlete card**: list, add, edit, retire and restore, "still true?" — `/athlete-facts`.
- [x] Notifications:
  - a send hour for each email;
  - push refuel and logging reminders;
  - a **test notification** button.
- [x] **Recycle bin**: restore, delete forever, empty — `/recycle-bin`.
- [x] Automatic timezone sync — `PATCH /preferences` with `userTimezone`.

## Wave 5: the rest of the workout endpoints

An audit of the API against the app after Wave 4 found these still unused.

- [x] Re-parse a logged workout: read its text, or a photo of the session, into sets, asking before it replaces the
  sets it has — `POST /workouts/{id}/reparse`, `…/reparse-from-image`.
- [x] Tag a run as a **MAF test** from workout detail, correct its heart rate, duration and distance, or take it out
  of the trend. MAF-method athletes with a ceiling only — `POST`, `PATCH`, `DELETE /workouts/{id}/maf-test`.
- [x] Structure blocks on workout detail (rounds, EMOMs, AMRAPs): each block's setup and steps, and a result for each
  EMOM, AMRAP or rounds block, recorded, corrected or cleared — `PATCH /workouts/{id}/structure-blocks/{blockId}/score`.
- [x] Select several workouts on the timeline and delete them together, with one undo — `POST /workouts/bulk-delete`,
  `POST /recycle-bin/batches/{batchId}/restore`.
- [x] Combine a workout with another logged the same day, choosing what to keep — `POST /workouts/combine`.

Deferred: the structure-block **editor**. The plan-day version is behind a flag on the web, and it is a large editor.

Not needed in the app:

- `POST /workouts/{id}/seed-from-plan`: the server seeds a workout's sets from its plan day when the day is marked done.
- `GET /workouts/{id}/history`: no web screen uses it.

## Wave 6: the rest of the screens

After Wave 5 the app called every endpoint it needs. A sweep of the web's screens then found these features that
reuse endpoints the app already calls, or need none.

### Workout detail
- [x] Each exercise's menu: **Change exercise** (keeps its sets' values) and **Delete exercise** with its sets; on
  plan days too.
- [x] **Use last**: fill an exercise's sets from last time.
- [x] Notes on a set.
- [x] The RPE the recording's heart rate suggests, saved only when taken.
- [x] Where each exercise differed from its plan ("planned 5 reps, 60 kg"), with adherence insights on.

### Timeline
- [x] Coach cues on cards and in the session sheets (the athlete's note apart from the `[AI Coach]` lines).
  `GET /api/v1/timeline` now sends each entry's notes split as `coachNotes` (API field 6 in
  docs/mobile-shared-logic.md), so the app doesn't port the parser.
- [x] Jump back to today after scrolling away.
- [x] Offline banner and a "Pending sync" mark on cards with changes still to send. Every change
  goes through the outbox, so "Sync pending" shows only for writes still waiting after a few seconds
  online, and "Back online — N changes synced" only for what waited while offline.
- [x] The MAF ceiling on planned runs, for MAF athletes.
- [x] Empty states: start from the 8-week template; set a start date for a plan with no dates.

### Nutrition
- [x] The log-food sheet's preview: the macro split, the effect on today's goals, and the serving's micronutrients.
- [x] A first-meal prompt on an empty log.

### Onboarding and coach
- [x] A fuelling step in onboarding (height, age, activity, weight goal, daily targets). It shows only
  with nutrition on, and saves the targets with the current version's periodisation carried forward.
- [x] A "Connect a device" button when onboarding finishes (the template plan, or no plan).
- [x] Message times and day separators in coach chat.
- [x] The 4-week completion rate and the count of upcoming sessions, in the coach panel's stats bar
  with this week's sessions, those done and the streak. Counted on the device from the timeline, as
  the web's Coach panel counts them.

## Staying on the web (decided in docs/mobile-app-plan.md)

- Coaching-materials upload and the RAG status card.
- Data tools: structuring old workouts (batch re-parse), migration reviews.
- Bulk CSV workout import.
- The RAG debug badge.
- CSV plan import. The app could add it later through the system file picker; it is not planned.
- Web-only plumbing: Web Push (VAPID) endpoints, `POST /emails/check`, non-streaming `POST /chat`.
