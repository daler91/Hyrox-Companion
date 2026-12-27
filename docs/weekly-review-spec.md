# In-app Weekly Review — scope

**Status.** All five PRs landed (§7). The feature is complete as scoped, except for three
things §2 lists that the page does not show: the streak, the coldest station and a
training-load delta. Register entry: recommendation #10 in
[`PRODUCT_OPPORTUNITIES.md`](PRODUCT_OPPORTUNITIES.md).

**One-line pitch.** A Sunday-night page: what you planned, what you did, what changed, and
one thing to carry into next week.

**Why it is cheap.** Almost every number is already computed. `processWeeklySummary`
(`server/emailScheduler.ts:74-183`) assembles the whole thing today and then posts it to an
email address. This is largely a surfacing job, in the same "built-but-unwired" pattern as
Wave 0.

---

## 1. The decision that had to be made first — settled in PR1

**There are two definitions of "a week" in the codebase.**

| Definition             | Where                                                           | Used by                                                                      |
| ---------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Monday of each log's stored date | `getMonday` (`server/services/analyticsService.ts`) | `buildWeeklySummaries` → training overview charts |
| Local, Monday-anchored | `getMondayWeekBoundaries` called with `userTimezone` (audit H11) | `weeklyCompletedWorkouts`, `computeWeeklyVolume`, new-PRs-this-week |
| Local, Monday-anchored | `getLocalMondayWeekBoundaries` (same file, added in PR1)        | The weekly summary email, and the weekly review                              |

**A correction to the first draft of this spec.** It claimed the email used a trailing
seven-day window that would disagree with Monday weeks by a day for most of the world. That
is what the arithmetic at `emailScheduler.ts` looked like in isolation — but the function
returns early unless `getLocalDayOfWeek(now, tz) === 1`, so it only ever runs on the
athlete's local Monday, where "the seven days ending yesterday" **is** the local Monday→Sunday
week that just closed. The email was already right. There was no user-visible bug to fix, and
PR1 is a de-duplication rather than a repair.

**Decision: local-timezone, Monday-anchored** for every athlete-facing weekly surface. Monday
weeks because that is what plan days are aligned to (`plan_days.weekNumber`), and local
because every athlete-facing date in the product already is (`server/timezone.ts`).

**What PR1 did.**

1. Added `getDayOfWeekForDateStr(dateStr)` to `server/timezone.ts` — the date-only counterpart
   of `getLocalDayOfWeek`, since a calendar date falls on the same weekday in every timezone.
2. Added `getWeekRangeForDate(dateStr)` and `getLocalMondayWeekBoundaries(now, tz)` to
   `server/services/weeklyProgress.ts`. The first returns `{ weekStart, weekEnd }` (Monday,
   Sunday, both inclusive); the second returns that range twice, as `current` and `previous`.
   Pure calendar-string math, so DST-proof by construction. An unusable
   `users.userTimezone` degrades to UTC via `getLocalDateStrSafe` rather than throwing.
3. Refactored `processWeeklySummary` onto the shared helper — behaviour-preserving, with the
   equivalence pinned by a test that reconstructs the old inline arithmetic and asserts it
   matches, plus window assertions for UTC, Sydney, Los Angeles and Honolulu that the file
   previously had none of.
4. **Left `buildWeeklySummaries` on UTC weeks.** Migrating the overview charts changes every
   historical bar for non-UTC athletes and deserves its own PR and its own decision. A chart
   binned by UTC weeks next to a review binned by local weeks is a defensible inconsistency;
   an email and a page that disagree would not have been. As the code stands the two do not
   disagree about which week a log belongs to: `buildWeeklySummaries` bins each log by the
   Monday of its stored `date` (`getMonday`, date-only arithmetic with no clock or timezone
   in it), and the review selects logs whose `date` falls between the week's Monday and
   Sunday. Every caller of `getMondayWeekBoundaries` now passes the athlete's timezone, so no
   weekly surface resolves "this week" in UTC.

---

## 2. What the page shows

Ordered by how it should read top to bottom. Every row below is backed by data that exists
today unless marked **new**.

**Header.** The week's range ("Aug 4–10, 2025"), with prev/next week navigation and an
"In progress" badge when the requested week is the current one.

**The verdict line.** Sessions logged vs weekly goal (`users.weeklyGoal`, `tables.ts:115`), and
— separately — plan days completed out of plan days scheduled. Both come from
`WeeklyReviewCounts`; see §6.1 for why they are two numbers rather than one rate. Streak is
not in the payload: it is a full-history read the client already holds from
`/api/v1/training-overview`. The page as shipped shows no streak.

**Deltas vs the previous week.** Sessions, total duration, average RPE, training load.
`OverviewStats`/`WeeklySummary` (`shared/schema/types/analytics.ts`) already carry these
shapes, and `DeltaIndicator.tsx` already renders the up/down affordance. Training load did not
ship: `WeeklyReviewDeltas` carries sessions, duration and RPE only, and the page has no load
tile.

**The sessions themselves.** One row per logged session: date, focus, duration, RPE, and
adherence. `workout_logs` already stores `compliancePct`, `matchedSetCount`, `addedSetCount`,
`removedSetCount` — so rendering the add/drop detail here also delivers the added and removed
counts of **register quick win #14**, in a place where the athlete has time to read it. The
row shows the percentage and the two counts; `matchedSetCount` is in the payload and not
rendered.

**Did each run do its job?** *(added with session grading.)* A plan-linked easy or threshold
run carries a verdict chip — "Stayed easy", "Crept up", "Too hard", "Held threshold",
"Drifted harder", "Under threshold", "Can't tell", "Not graded" — with the headline as its
tooltip, and the "What you did" card opens with one line: "Runs that did their job: 3 of 4 ·
1 threshold run drifted harder". Both come from the same grader as `GET /api/v1/session-grades`
(`sessions[].grade`, `gradeSummary`), computed only for the page — the Sunday reminder email
builds the review without them. The review keeps its calendar week; the Analytics "Session
Quality" tab rolls the same grades up by **plan** week, so a session moved into another week
by missed-session recovery can sit in different weeks on the two surfaces. A closed week is
normally cached forever; while any of its grades is still waiting on its Strava stream the
page treats it as a 60-second-stale week instead, and saving new heart-rate settings
invalidates every week.

**What did not happen, and why.** Missed and skipped days, with the skip reason.
`plan_days.skip_reason` is captured today (`SkipConfirmDialog.tsx`) and **read by nothing** —
this page would be its first consumer, which is the argument for building it here rather than
in a chart. The page reads it now, and so does the coach (`collectRecentSkips`,
`server/services/ai/trainingStats.ts`). The card also lists days still `planned`, as "Still
to do".

**Context, before conclusions.** Any `timeline_annotations` overlapping the week (injury,
illness, travel, rest). A week with a logged injury must not be framed as failure. This is
the same predicate recommendation #2 needs; if #2 ships first, reuse its overlap query.

**PRs this week.** Named, not counted — naming the PR is the emotional payload.
`listPersonalRecordsInRange` (PR2, in `weeklyReviewService.ts`) returns the records at the
same per-metric grain the email's `countPersonalRecordsInRange` counts them; that counter is
untouched and still serves the email.

**Coldest station.** Rendered client-side from `buildStationCoverage`, which the client
already holds from `/api/v1/training-overview` and already renders in `StationRadar.tsx`. It
is deliberately absent from the weekly-review payload — see §3. The page as shipped does not
render it: nothing under `components/review/` or in `pages/Review.tsx` reads station coverage.

**Next week's intent.** One free-text line, plus the previous week's intent shown back.
This is the half that makes it a ritual rather than a report. See §5.

**Out of scope for v1.** Nutrition/fuelling for the week (needs its own weekly aggregation
and doubles the surface), AI narrative summary, image export / share card, multi-week
comparison beyond the immediately previous week.

---

## 3. Server — shipped in PR2

**Endpoint.** `GET /api/v1/weekly-review?week=YYYY-MM-DD`, on the `analytics` rate limiter
(20/min) alongside `/api/v1/training-overview`. `week` accepts **any date inside** the wanted
week rather than only a Monday — a link to a Wednesday opens that week instead of 400-ing —
and the week is anchored from it. Absent → the most recently _completed_ week.

`isWeekParamValid` is stricter than the shared `dateStringSchema`, which checks only the
`YYYY-MM-DD` shape: `2026-02-31` passes that regex and then rolls forward into March, handing
back a week nobody asked for. Validation is the shared `isIsoCalendarDate()`
(`shared/dateUtils.ts`): the date is built at UTC midnight from its components and must print
back (`toISOString`) as the same string, so an impossible day, an unpadded month, a year that
is not four digits and the years 0000–0099 (which `Date.UTC` maps to 1900–1999) are refused.
A value that is no date at all is refused before `toISOString` could throw its `RangeError`,
so a bad `?week=` gets a `400`, never a `500`. The onboarding race date, the sample-plan
schema and the nutrition routes' dates use the same check (CL9, C49,
CODEBASE_ANALYSIS_2026-10-03).

**Not persisted.** `analytics_results.feature` is constrained to four literals
(`shared/schema/tables.ts:349-352`), so a stored `weekly_review` feature would need a
constraint migration plus a recompute path plus staleness handling — for a payload that is
four bounded queries.

**Service.** `server/services/weeklyReviewService.ts` → `buildWeeklyReview(storage, userId,
{ now, week, includeSessionGrades })`, reading:

- `storage.analytics.getWorkoutLogsByDateRange` ×2 — this week and the week before
- `storage.analytics.getPlanDaysByDateRange` ×2 — **new**, see below. It applies the
  plan-lifetime guard (`planDayWithinPlanLifetime()`), as the timeline does: a retired plan's
  days from its `retired_on` cutoff on stay `planned` for good, so after a mid-week plan switch
  they would otherwise be listed as still to do beside the new plan's sessions and inflate
  `sessionsPlanned`. The retired plan's days before the cutoff are the week the athlete trained
  it, and stay (AI17, CODEBASE_ANALYSIS_2026-10-03). The weekly summary email's counts
  (`getWeeklyStats`) apply the same guard. Rest days are then left out (`isRestLikePlanDay`), in
  both weeks: they are plan rows nobody ticks off, so the nightly sweep marks them missed and a
  week with every session done read "5 of 7". `hasPlan` means the plan had a *session* that week.
- `storage.analytics.getExerciseSetsForPersonalRecords(userId)` — full history, because a PR
  means an all-time best; a week-scoped fetch would call every heaviest lift of the week a record
- `storage.timelineAnnotations.list` — filtered by overlap, not containment
- `storage.weeklyReviews.getIntents` — this week's intent and the week before's, in one read
  (added in PR5, §5)

Both log reads and the PR read pass `onlyTraining: true`, so a log whose `countsAsTraining`
is false is in none of the review's numbers.

**Two changes from the draft.** `getTimeline(userId)` is not used: unbounded, it hydrates
exercise sets for the athlete's entire history, and it does not expose `plan_days.skip_reason`
at all (timeline entries have since gained `skipReason`). A purpose-built
`getPlanDaysByDateRange` replaces it and `getWeeklyStats` together —
one indexed range query returning every status plus the skip reason, so the counts all come
from one source. And **streak and coldest station are not in the payload**: both need
full-history reads, and the client already holds them from `/api/v1/training-overview`. They
belong to the page (PR3), not to this endpoint. PR3 shipped the page without either (§2).

**Wire type.** `WeeklyReview` in `shared/schema/types/analytics.ts`, beside `TrainingOverview`.

---

## 4. Client — the page shipped in PR3, the entry points are PR4

**Route.** `/review`, lazy-loaded in `AuthenticatedRouter` and wrapped in
`FeatureErrorBoundaryWrapper` like every other page. Week selection via `useUrlQueryState`,
so a week is linkable and shareable — `/review?week=2026-08-04`.

**Data.** `api.analytics.getWeeklyReview(week)`, `QUERY_KEYS.weeklyReview(week)`, and the
`useWeeklyReview` hook. The server builds a closed week's review live, so a late log, skip,
move, delete or annotation still changes it. A closed week is cached with no expiry only
while the timeline cache vouches nothing changed under it: once a timeline query is
invalidated by a write or refetched after the review was, the review is stale and the next
visit re-fetches it. Without a timeline cache to go by it falls back to a minute's staleness.
Paging back through the year re-fetches nothing while nothing changed; the in-progress week
keeps normal staleness (CL22, CODEBASE_ANALYSIS_2026-10-03). No localStorage snapshot (unlike
`useRacePrediction`) — this is not an expensive AI payload.

**The client computes the week twice, and the server wins.** The browser knows only its own
timezone, so `client/src/lib/weekDates.ts` (`mondayOf`, `lastCompletedWeekStart`, mirroring
the server's `getWeekRangeForDate`) decides which week to _request_. Everything rendered —
the header range, the prev/next anchor, the in-progress badge — comes from the payload's
`weekStart` / `isCurrentWeek`. Paging from the requested string instead would skip or repeat
a week whenever the athlete's stored timezone differs from the browser's.

**Components.** `pages/Review.tsx` composes three pieces under
`components/review/`: `WeeklyReviewSummary` (the four tiles, reusing `DeltaIndicator`),
`WeeklyReviewHighlights` (annotations and named PRs), `WeeklyReviewSessions` (what happened
and what didn't). PR5 added a fourth, `WeeklyReviewIntent` (§5), between the highlights and
the sessions. The adherence tile is suppressed entirely when `hasPlan` is false, the
RPE delta is suppressed when either week has no RPE, and the session and duration deltas are
suppressed while the week is in progress (§6.5).

**Entry points — shipped in PR4**, in order of expected traffic.

1. **The weekly summary email and its push.** Both now land on `/review?week=<weekStart>` —
   the review of the week they are about. The CTA read "View Your Timeline" and went to the
   app root (the week _ahead_), and the push went to `/analytics`, which is scoped to its own
   range picker and so quotes different numbers than the notification the athlete just tapped.
   Cheapest, highest-intent traffic there is.
2. **A Timeline prompt**, above `TimelineSummaryCard`, Sunday evening (17:00 local) through
   Tuesday, dismissible. `client/src/lib/weeklyReviewPrompt.ts` holds the logic, injectable
   `now` and all, so the window is unit-tested rather than clock-dependent.

   The week it offers is always "the week you just trained", which hands over at Sunday
   midnight: on Sunday evening that is the week closing tonight, from Monday it is the week
   that closed. Both resolve to the **same Monday**, which is what makes one dismissal hold
   across the whole window and then lapse for the next week — no extra bookkeeping, and the
   dismissal is one `localStorage` entry per user holding the dismissed `weekStart`.

3. **A link from the Analytics header.** A link, not a tab: the review is week-scoped while
   Analytics is range-scoped (`?range=90`), and putting a fixed-window surface inside a
   variable-window page invites exactly the "why do these disagree" confusion §1 is about.

A fourth has been added since: an opt-in Sunday reminder, by email and push
(`processWeeklyReviewReminder`, `server/emailScheduler.ts`). It goes out on the athlete's local
Sunday at the hour the Timeline prompt opens (`WEEKLY_REVIEW_SUNDAY_EVENING_HOUR`, 17) unless
they set it its own hour, links to `/review?week=<weekStart>` for the week closing that night,
and is skipped when that week already has a `weekly_reviews` row.

---

## 5. Intent capture — shipped in PR5

**Table.** `weekly_reviews`: `userId` FK cascade, `weekStart` date, `intent` text, timestamps,
unique on `(userId, weekStart)` (migration `0085_military_red_shift.sql`). That unique index
is the table's only index — it enforces one intent per week _and_ serves every read, since the
upsert and both review lookups all query on exactly that prefix. `viewedAt` from the draft was
dropped: nothing was going to read it.

**Write path.** `POST /api/v1/weekly-review/intent` with `{ week, intent }`. POST rather than
PUT despite being an idempotent upsert — the repo has no PUT routes and the route
builder/compliance test only know post/patch/delete. The handler anchors `week` to its Monday
exactly as the GET does, because the unique index is on the Monday and a mid-week date taken
at face value would open a second row for a week that must hold one. Storage uses
`onConflictDoUpdate` on that index, so two tabs saving at once resolve to one row rather than
racing into a duplicate-key error. `intent` is capped at 280 characters
(`WEEKLY_REVIEW_INTENT_MAX_LENGTH`, `shared/weeklyReview.ts`), and `week` must be a real calendar
day (`calendarDateSchema`, the same `isIsoCalendarDate()` check as the GET), so an impossible
date such as `2026-02-31` is refused with `400 VALIDATION_ERROR` rather than anchored to the week
it would roll forward into.

A blank intent clears the row's text rather than deleting the row: "I wrote nothing" and "I
cleared what I wrote" are the same thing to the athlete, and keeping the row keeps `updatedAt`
meaningful.

**Behaviour.** One line, optional, editable all week. Shown back in the _next_ review, at the
top of its "Next week" card ("Last week you said: get three runs in"). No scoring, no
self-assessment against it — the value is the recall, and grading an athlete against their own
aspiration is how a ritual becomes a chore.

**Client.** `WeeklyReviewIntent` is keyed on the week by its caller, so paging remounts it and
re-seeds the draft from that week's saved intent — the same remount-instead-of-effect pattern
`SkipConfirmDialog` uses for its draft skip reason. Save stays live for an emptied box, since
clearing a saved line is a real edit.

**Reaches the coach for free.** If item #8 (coach memory) ships, the current intent is a
natural durable fact with a one-week lifetime. Do not wire it into prompts before that
mechanism exists. #8 has since shipped as the athlete card (`athlete_facts`); the intent is
still read by no prompt, only by the review, the Sunday reminder email and the data export.

---

## 6. Edge cases that will otherwise ship broken

1. **Completion rate can exceed 100% — settled in PR2.** `getWeeklyStats` counts
   `completedCount` from `workout_logs` but `planned`/`missed`/`skipped` from `plan_days`, so
   ad-hoc sessions with no plan day inflate the numerator against a denominator that never saw
   them (`total = completed + missed + skipped`). The email has carried
   this quietly; a page with a progress bar would not. **Resolved as two numbers, not a rate**:
   `WeeklyReviewCounts` ships `sessionsLogged` (from `workout_logs`) beside `sessionsPlanned` /
   `plannedCompleted` / `missed` / `skipped` / `outstanding` (all from `plan_days`), and
   `plannedCompleted` can never exceed `sessionsPlanned`. The API returns no rate at all; if the
   page wants one, it computes it from the plan-day pair alone. `getWeeklyStats` itself is
   untouched — the email reports its counts rather than a rate, so it was never affected.
   **That last sentence no longer holds** (audit H6): the email does carry a completion rate,
   which `processWeeklySummary` now builds from plan days alone (`null` when nothing was due),
   and `getWeeklyStats` (`server/storage/analytics.ts:415`) gained `planCompletedCount` for it.
   The counts have also gained `excused` (days inside a declared absence) and `letGo` (missed
   days the athlete let go), both held out of `missed` in the review and in the email.
2. **The planless athlete.** No plan → `planned`/`missed`/`skipped` are all zero and
   completion rate is meaningless. The page must lead with what was logged, not with a 0%.
3. **The annotated week.** Injury or illness overlapping the week suppresses the
   missed-session framing entirely. Same predicate as recommendation #2. As shipped the rule
   is per day and covers all four annotation types: a `missed` day, or a past `planned` one,
   inside a declared absence reads "Not counted" and leaves `missed`
   (`isExcusedFromMissed`, `shared/absence.ts`); a missed day outside the range still reads
   "Missed".
4. **The empty first week.** A new athlete's first review must read as a starting point, not
   a report card. No red, no zero-percent hero number.
5. **The in-progress week.** "So far" framing, no completion verdict, no delta against a week
   that has not finished. As shipped the sessions tile is relabelled "Sessions so far" and the
   header shows "In progress". Since 2026-11-20 (tech debt #58) `WeeklyReviewSummary` also
   drops the session and duration deltas while the week is running: both only grow until
   Sunday, so mid-week they read as a drop. The average-RPE delta stays, since an average is
   as comparable mid-week as at the end.
6. **Missing or invalid timezone.** `getLocalDateStrSafe` (`server/timezone.ts:208`) already
   handles this; use it rather than assuming `userTimezone` is populated.
7. **Deleted plans.** `workout_logs.planId` is `ON DELETE SET NULL` — a week whose plan was
   deleted still has logged sessions and must still render.

---

## 7. Delivery

| PR  | Contents                                                                                                                 | Size | Status |
| --- | ------------------------------------------------------------------------------------------------------------------------ | ---- | ------ |
| 1   | `getDayOfWeekForDateStr`, `getWeekRangeForDate`, `getLocalMondayWeekBoundaries` + unit tests; email refactored onto them | S    | landed |
| 2   | `weeklyReviewService` + `GET /api/v1/weekly-review` + `getPlanDaysByDateRange` + tests + `WeeklyReview` wire type        | M    | landed |
| 3   | `/review` page, hook, API client, empty/edge states + component tests                                                    | M    | landed |
| 4   | Entry points: email CTA, push deep link, Timeline banner, Analytics link                                                 | S    | landed |
| 5   | v1.1 — `weekly_reviews` table, intent capture, carry-forward                                                             | S–M  | landed |

**Total: M.** PR1 stood alone: the week helpers are the vocabulary every later PR is written
in, and the email shared one definition of "last week" with the page before the page
existed.

**Testing notes.** The week math needs unit tests across DST transitions in both hemispheres,
year boundaries, and the Sunday `getUTCDay() === 0` case the existing function special-cases.
Route tests follow `server/routes/__tests__/analytics.test.ts`. Client tests should cover the
planless athlete, the annotated week, and the empty first week — the three states most likely
to ship wrong.

**Success signal.** Weekly review opens per active athlete; % who set a next-week intent;
completion rate in the week following a review versus a week without one; email→page
click-through versus the current email→`/analytics` rate.
