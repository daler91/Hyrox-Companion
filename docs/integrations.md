# External Integrations

This document covers the external service integrations used by the fitai.coach application: Strava and Garmin activity syncing, Health Connect imports, Resend transactional email, Web Push and native app push notifications, pg-boss job queue, node-cron scheduling, and Sentry error tracking.

---

## Table of Contents

1. [Overview](#overview)
2. [Strava Integration](#strava-integration)
3. [Garmin Connect Integration](#garmin-connect-integration)
4. [Health Connect Integration](#health-connect-integration)
5. [Email System (Resend)](#email-system-resend)
6. [Web Push Notifications](#web-push-notifications)
7. [Job Queue (pg-boss)](#job-queue-pg-boss)
8. [Cron Scheduling (node-cron)](#cron-scheduling-node-cron)
9. [Error Tracking (Sentry)](#error-tracking-sentry)
10. [Startup Maintenance](#startup-maintenance)

---

## Overview

The application relies on eight external integration layers:

- **Strava** -- OAuth 2.0 integration for importing workout activities from athletes' Strava accounts, kept current automatically by Strava's webhook push plus a polling fallback.
- **Garmin Connect** -- Email/password sign-in against Garmin's reverse-engineered SSO (no public OAuth) to import activities. Wrapped in a strict safety stack because every request goes out through the same shared server IP.
- **Health Connect** -- Android's on-device health store. The server never calls it: the Android app reads exercise sessions there and posts them to the API, which imports them below Strava and Garmin in priority.
- **Resend** -- Transactional email delivery for the six athlete emails: weekly training summary, missed workout reminder, weekly review reminder, session brief, analysis digest, and MAF test reminder.
- **Web Push** -- Browser push notifications (VAPID, via the `web-push` library) that ride along with those emails and carry the push-only nutrition reminders. Optional; disabled unless all three VAPID variables are set. The native app gets the same notifications through FCM when `FCM_SERVICE_ACCOUNT_JSON` is set.
- **pg-boss** -- PostgreSQL-backed persistent job queue for background processing (auto-coaching, embedding generation, the six per-user email sends, plan generation, analytics recompute, Strava sync, and session-stream fetches). Retries are scoped to idempotent handlers only.
- **node-cron** -- In-process cron scheduler that triggers the hourly email scan and a set of maintenance/telemetry/sync jobs.
- **Sentry** -- Server- and client-side error tracking. Completely optional; a missing DSN disables reporting without affecting the rest of the app.

All integrations are configured through environment variables and initialized during server startup.

Gemini AI provider behavior — model names, retry/jitter, circuit breaker, embedding setup, AI consent middleware, and AI-budget guard — is documented separately in [`docs/ai-and-rag.md`](ai-and-rag.md). This document covers everything else.

---

## Strava Integration

**Key files:**

- `server/strava.ts` -- OAuth routes, token management, the sync engine (`syncStravaForUser()`) and the manual sync endpoint
- `server/stravaWebhook.ts` -- Webhook push subscription: callback validation, event receipt, idempotent subscription registration
- `server/services/stravaSyncQueue.ts` -- `strava-sync` queue producer (per-athlete debounce)
- `server/services/stravaAutoSync.ts` -- `strava-sync` worker, polling-fallback scan, shared 429 cooldown
- `server/services/stravaMapper.ts` -- Maps Strava activity JSON to the internal `WorkoutLog` shape
- `server/services/stravaReconciler.ts` -- Matches each synced activity to the day's logged workouts and open plan days before anything is inserted
- `server/services/deviceActivityMatcher.ts` -- The pure scoring engine behind that matching (no DB, no clock)
- `server/services/deviceActivityLink.ts` -- Attach / create-from-plan-day / manual link / lossless unlink, with the invariants in one place
- `server/services/deviceLinkSession.ts` -- What the athlete typed on an import (sets, structure, text): carried onto the log a manual link puts it on, and back on unlink or reopen
- `server/routes/workouts/workoutsDeviceLink.routes.ts` -- `POST`/`DELETE /api/v1/workouts/:id/device-link`, the athlete's override of the matcher
- `server/crypto.ts` -- AES-256-GCM encryption/decryption for tokens at rest
- `shared/schema/tables.ts` -- `stravaConnections` table definition

### Strava OAuth Flow Diagram

```mermaid
sequenceDiagram
    participant User
    participant Client as React App
    participant Server as Express API
    participant Strava as Strava API
    participant DB as PostgreSQL
    
    User->>Client: Click "Connect Strava"
    Client->>Server: GET /api/v1/strava/auth
    Server->>Server: createSignedState(userId) with HMAC-SHA256
    Server->>Client: Set-Cookie: binding cookie (SHA-256 of the state)
    Server->>Client: { authUrl: "strava.com/oauth/authorize?state=..." }
    Client->>Strava: Redirect to authorization URL
    User->>Strava: Approve access
    Strava->>Server: GET /api/v1/strava/callback?code=...&state=...
    Server->>Server: verifySignedState(state) — CSRF check + max age + binding cookie
    Server->>Strava: POST /oauth/token (exchange code for tokens)
    Strava->>Server: { access_token, refresh_token, expires_at }
    Server->>Server: encryptToken(access_token), encryptToken(refresh_token)
    Server->>DB: UPSERT strava_connections (encrypted tokens)
    Server->>Client: Redirect to /settings?strava=connected
```

### Environment Variables

| Variable | Required | Description |
|---|---|---|
| `STRAVA_CLIENT_ID` | Yes | Strava API application client ID |
| `STRAVA_CLIENT_SECRET` | Yes | Strava API application client secret |
| `STRAVA_STATE_SECRET` | **Required in production** | HMAC secret for signing OAuth state tokens (32+ characters). Unset, a random secret is generated per process, which is not safe across multiple instances — so `server/env.ts` now refuses to boot a production deploy that has `STRAVA_CLIENT_ID` but no state secret. |
| `APP_URL` | Recommended | Base URL of the application (e.g. `https://fitai.coach`). Used to construct the OAuth redirect URI and the webhook callback URL. Defaults to `http://localhost:5000`; the push subscription is only registered when this is a public `https://` origin. |
| `STRAVA_AUTO_SYNC_ENABLED` | Optional (default `true`) | Master switch for [automatic sync](#automatic-sync): webhook push, polling fallback and the post-connect import. `false` leaves only the manual Sync button. |
| `STRAVA_AUTO_SYNC_INTERVAL_MINUTES` | Optional (default `60`) | Polling fallback: how stale a connection's `last_synced_at` may get before it is re-synced (minimum 5). Each connected athlete costs about `1440 / interval` Strava reads a day. |
| `STRAVA_WEBHOOKS_ENABLED` | Optional (default `true`) | `false` stops the server from registering, and acting on, the Strava push subscription; polling still runs. |
| `STRAVA_WEBHOOK_VERIFY_TOKEN` | Optional | Token Strava echoes back when validating the callback URL (8+ chars). Derived from `STRAVA_CLIENT_SECRET` when unset, so it only needs setting to pin a specific value. |
| `ENCRYPTION_KEY` | Yes | 32-byte hex string used for AES-256-GCM encryption of stored tokens. If not valid hex or wrong length, a SHA-256 hash of the value is derived. |

### OAuth 2.0 Flow

1. **Authorization URL generation** (`GET /api/v1/strava/auth`): The authenticated user requests an authorization URL. The server creates a signed state token containing the user ID, a timestamp (base-36 encoded), and a random nonce. The state is HMAC-SHA256 signed with `STRAVA_STATE_SECRET`. The Strava authorization URL is returned with scope `activity:read_all` and `approval_prompt=force`, so an athlete who already authorized the app still sees Strava's consent screen instead of being connected silently. The response also sets the short-lived browser-binding cookie described under [CSRF State Verification](#csrf-state-verification).

2. **Callback handling** (`GET /api/v1/strava/callback`): Strava redirects the user back with a `code` and `state` parameter. The server verifies the signed state using timing-safe comparison (via double-hashing with `crypto.timingSafeEqual`) and checks that the state is not older than 10 minutes (`STRAVA_STATE_MAX_AGE_MS`). It then requires the browser-binding cookie set by `/auth` to match the state, and only then is the state **atomically claimed** in the shared runtime cache (`claimRuntimeCacheKey`, cross-instance) so a captured callback URL cannot be replayed within the validity window — a second callback with the same state redirects to `/settings?strava=error`.

3. **Token exchange**: The authorization code is exchanged for an access token, refresh token, and athlete information via a POST to `https://www.strava.com/oauth/token` with `grant_type: authorization_code`.

4. **Connection storage**: The token set and athlete ID are persisted to the `strava_connections` table via `storage.users.upsertStravaConnection()`. A reconnect over an existing row replaces the tokens and clears `requires_reauth` but keeps the row's `last_synced_at` cursor. The first import is then queued (see [Automatic Sync](#automatic-sync)) and the browser is redirected to `/settings?strava=connected`; a failed exchange redirects to `/settings?strava=error`.

### CSRF State Verification

The OAuth state parameter serves as a CSRF token. It is structured as `userId:timestamp:nonce:signature` where:

- `timestamp` is base-36 encoded `Date.now()`
- `nonce` is 8 random bytes (hex)
- `signature` is a full 256-bit HMAC-SHA256 over the payload

Verification uses timing-safe comparison by hashing both the received and expected signatures with SHA-256, then comparing with `crypto.timingSafeEqual` (`safeEqualDigest()` in `server/utils/safeEqualDigest.ts`, which every secret and signature compare on the server shares). This prevents timing attacks and safely handles inputs of different lengths.

States are additionally **single-use**: once a callback has passed the signature, age and binding checks, and before the code is exchanged, the state is claimed in the `server_runtime_cache` table (TTL = the state max age, swept by the shared-runtime cleanup cron), so replaying a valid state fails even inside the 10-minute window.

States are also **bound to the browser that started the flow** (S3 in `CODEBASE_ANALYSIS_2026-10-03.md`, RFC 6749 §10.12). Without this, any signed-in user could mint a state for their own account and send the authorize URL to someone else, whose browser would then link *their* Strava account to the sender's. `/auth` sets an `HttpOnly`, `Secure`, `SameSite=Lax` cookie (`__Host-fitai.strava-oauth` in production, `fitai.strava-oauth` elsewhere; `Secure` everywhere, which Chromium and Firefox accept over plain http on `localhost` and Safari does not, so connect Strava from one of those in local dev; `Path=/`, `Max-Age` = the state max age) holding the SHA-256 of the state. The callback compares it with the state (timing-safe) before claiming the state or exchanging the code, redirects to `/settings?strava=error` when it is missing or does not match, and clears it on every outcome. A cookie is used rather than comparing the callback's Clerk session with the state's user: the Clerk session token lives 60 seconds, so it has usually lapsed by the time the athlete returns from Strava's consent screen, and the dev auth bypass has no Clerk session at all.

### Native App Connect

The mobile app has no browser cookie to bind the flow to, so it uses a PKCE-style code challenge instead (RFC 7636 S256, in the shape RFC 8252 describes for native apps):

1. The app generates a random verifier and calls `GET /api/v1/strava/auth?codeChallenge=<base64url(SHA-256(verifier))>` with its bearer token. The response is `{ authUrl }` for Strava's **mobile** consent page (`/oauth/mobile/authorize`, which hands off to the Strava app when it is installed), with `redirect_uri` = `<APP_URL>/strava/mobile-callback` and a five-part state `userId:timestamp:nonce:challenge:signature` whose HMAC covers the challenge. No cookie is set.
2. Strava redirects to `/strava/mobile-callback`, an Android App Link (`/.well-known/assetlinks.json`), so the app receives `code` and `state` directly. If the hand-off does not happen (app not installed, links not yet verified), the server serves a static page at that path with an "Open fitai" link to itself; it is `no-store`, `no-referrer`, and echoes nothing from the query.
3. The app calls `POST /api/v1/strava/native/complete` with `{ code, state, verifier }` and its bearer token. The server checks the state's signature and age, that it is a native state, that its user is the caller, and that the verifier hashes to its challenge. Only then does it claim the state (single-use, as for the browser flow) and exchange the code through the same `linkStravaAccount` path the browser callback uses.

This holds the guarantee the binding cookie gives the browser flow: someone who mints a state and gets another athlete to consent cannot finish the link, because the code lands in the victim's app, whose bearer token names a different user and which holds no matching verifier. Every refusal is the same `403 FORBIDDEN`, and a failed attempt never burns the owner's state. Each kind of state is refused by the other completion path: the browser callback rejects a native state even with a valid binding cookie, and `native/complete` rejects a browser state. Nothing is held server-side between the steps; the code goes to the app and is exchanged only once the checks pass.

### Encrypted Token Storage

Tokens are encrypted at rest using AES-256-GCM (`server/crypto.ts`):

- **Algorithm**: `aes-256-gcm`
- **IV**: 12 random bytes per encryption (recommended size for GCM)
- **Storage format**: `<version>:iv:authTag:ciphertext` (all hex-encoded), where the version is `v1` (`ENCRYPTION_KEY`) or, once `ENCRYPTION_KEY_V2` is set, `v2` for new writes. The legacy unversioned `iv:authTag:ciphertext` (3-part) format is still accepted on read and decrypted with the v1 key.
- **Strict decryption**: The plaintext passthrough has been removed — data that matches neither format throws `Malformed encrypted data`; a wrong-length (non-16-byte) auth tag or any GCM authentication failure throws `Failed to decrypt token`.

The encryption key is lazy-loaded so the server can boot in CI environments without performing crypto operations immediately.

### Token Refresh

When `getValidAccessToken()` is called and the current token's `expiresAt` is within a 60-second safety window (`STRAVA_REFRESH_SAFETY_WINDOW_MS`), the server automatically refreshes the token so an in-flight request never races a just-expired token:

1. POST to `https://www.strava.com/oauth/token` with `grant_type: refresh_token`
2. The new token set (access token, refresh token, expiration) is persisted back to the database via `updateStravaTokens()` (a narrow UPDATE that cannot clobber `strava_athlete_id`, `scope`, or the `last_synced_at` cursor)
3. The fresh access token is returned for use

Refresh requests retry on `429` and `5xx` responses.

**Concurrency**: Strava *rotates* the refresh token on every refresh and invalidates the old one, so two concurrent refreshes with the same stored token would brick the connection. The refresh is therefore serialized under a **per-user Postgres advisory lock** (`withPgAdvisoryLock`, key = SHA-256 of `strava-refresh:<userId>` truncated to int64 — cross-instance safe) with a re-read inside the lock: the loser of the race finds the winner's freshly-stored token and skips its own refresh. A request that fails the try-lock polls the connection briefly (3 × 500ms) for the winner's result before giving up with a transient error.

**Permanent failure / reauth tombstone**: if the token endpoint answers with a non-retryable `4xx` (e.g. `invalid_grant` after the user revoked the app on strava.com), the connection's `requires_reauth` flag is set instead of leaving a zombie row. From then on `/status` reports `requiresReauth: true`, `/sync` fails fast with the `STRAVA_REAUTH_REQUIRED` code, and the client shows a **Reconnect** button. The flag is cleared by a successful reconnect (upsert) or any successful refresh. A `401`/`403` from the activities API mid-sync sets the same flag. This mirrors the Garmin `lastError` fail-fast pattern.

All external Strava API calls use `AbortSignal.timeout(15000)` (the `EXTERNAL_API_TIMEOUT_MS` constant).

### Activity Sync

The engine is `syncStravaForUser()` in `server/strava.ts`, shared by the manual `POST /api/v1/strava/sync` route (rate-limited to 5 requests per 15 minutes) and the background `strava-sync` jobs described under [Automatic Sync](#automatic-sync), so a background import lands exactly as a manual one would. Every sync is **incremental**:

1. Computes an `after` cursor (`computeSyncAfterEpoch()`, epoch seconds):
   - First sync (`last_synced_at` is null): `now − 90 days` (`STRAVA_FIRST_SYNC_BACKFILL_DAYS`)
   - Subsequent syncs: `last_synced_at − 7 days` (`STRAVA_SYNC_OVERLAP_MS`) — the overlap catches activities uploaded late by a device (e.g. a watch synced days after the workout); the DB dedup absorbs the re-fetched rows
2. Fetches `GET https://www.strava.com/api/v3/athlete/activities?after=…&per_page=200&page=N`, paginating up to 5 pages per sync (`STRAVA_MAX_SYNC_PAGES`, ≤1000 activities / ≤5 read requests — well inside Strava's 100-reads-per-15-min app budget). With `after`, Strava returns activities in **ascending** `start_date` order. A short page ends pagination; 5 full pages sets `hasMore: true` in the response.
3. Checks which activity IDs already exist in the database via `storage.workouts.getExistingStravaActivityIds()` to avoid duplicates. An id counts as existing on a live workout log or on one in the recycle bin that has not expired, so an import the athlete deleted is not re-created by the next sync. This dedup is also what makes a manual link or unlink sticky: either way the activity's id is already on a row, so a re-sync never revisits it. An activity the athlete's Garmin sync already imported is dropped here too, before any detail fetch (see [Garmin and Strava both connected](#garmin-connect-integration))
4. New activities are mapped through `mapStravaActivityToWorkout()` which extracts:
   - Date (from `start_date_local`)
   - Start instant (from `start_date`) and duration (moving time, in whole minutes)
   - Focus (from `sport_type` or `type`)
   - Main workout description (distance + duration, or duration-only for non-distance activities)
   - Accessory data (elevation gain, pace)
   - Notes (activity name, heart rate data)
   - Metrics: calories, distance (meters), elevation gain, avg/max heart rate, avg/max speed, cadence (a run's is doubled, because Strava reports one leg and the column holds steps per minute; `stravaCadenceToStored`), watts, suffer score
5. **Detail enrichment** (`enrichFromActivityDetail`): the list endpoint never returns `calories` (and `kilojoules` only exists for power-meter rides) or the athlete's Perceived Exertion, so the newest ≤25 imported activities (`STRAVA_DETAIL_ENRICHMENT_LIMIT`) get a best-effort `GET /api/v3/activities/{id}` detail fetch. It fills calories where the list row had none (kilojoule-derived calories stay), and, when the athlete answered Strava's "How did that feel?", copies `perceived_exertion` into `rpe` (`perceivedExertionToRpe`: same 1–10 scale, rounded, dropped if off the scale). That rating is the only RPE a sync ever writes. Failures are non-fatal; a `429` stops the enrichment loop without failing the sync, and so does the pass's 30-second wall-clock budget (`STRAVA_ENRICHMENT_BUDGET_MS`), after which the remaining rows import without calories or a rating. Each detail call is retried once. The detail is read once, at import, so a rating added on Strava afterwards is not picked up: Strava's update webhooks cover title, type and privacy changes, and the sync skips activities it already has. In practice that means ratings given on the save screen of Strava's phone app arrive, and ones added later to a watch upload do not.
6. Distance and pace are formatted according to the user's preferred `distanceUnit` (km or miles)
7. **Reconciliation** (`server/services/stravaReconciler.ts`): a recording is a *measurement* of a session the athlete planned or logged, not a workout of its own, so before anything is inserted each new activity is scored against that local calendar day's rows — the day's workout logs that carry no device activity yet (`storage.workouts.listDeviceUnlinkedLogsForDates()`) and its open plan days (planned or missed, unlogged, plan still live — `storage.plans.listOpenPlanDaysForDates()`), read with a fixed number of queries for the whole batch. The matcher (`deviceActivityMatcher.ts`, pure functions) classifies the Strava `sport_type` and the prescription text (Hyrox-aware: sled, wall ball, ski erg and "sim" read as conditioning, so "8 x 1 km" inside a sim is not a run) and takes a weighted mean over the signals available for the pair — type compatibility 0.4, duration 0.35, time of day 0.15, distance 0.2 (only when the athlete's log carries a distance or the prescription names one unambiguous "8 km"). Words the activity's name shares with the row add up to 0.05 on top; they never lower a score. Incompatible types are damped so the numbers cannot rescue a ride onto a strength day, rest days score zero, and activities under 5 minutes never match. A sport the matcher cannot classify (yoga, soccer, golf) or one that only loosely fits a known prescription (type compatibility under 0.55, e.g. a Strava "Workout" on a run day) is capped just under the auto-link threshold, so a matching duration and time of day can make it a suggestion but never auto-complete the day (C29). The same cap holds a recording that is **too short to be the session**: it must cover at least half of the row's own duration or logged distance (either one is enough), or, when the row has neither, which is most plan days, at least half of what the row's exercise table, or failing that its text, says the session takes (`estimatePlannedSession` / `readWrittenSessionMinutes`), or 20 minutes when neither says and no written distance matches. Otherwise a 10-minute warm-up jog would complete an interval day on its sport alone. A recording longer than the estimate loses nothing. Across a batch the assignment is one-to-one, greedy by score, and on equal scores the longer recording wins (a warm-up and the session itself cannot both claim the plan day). Then, per activity:
   - **link → workout log** (score ≥ 0.75): the athlete already logged it. The recording is attached to that row, filling only the metric columns that are NULL — nothing the athlete typed is overwritten — and the raw activity plus the list of filled columns is snapshotted into `device_activity` so the link can be undone exactly. `rpe` is one of those columns (`DEVICE_METRIC_COLUMNS`), so a rating the athlete gave on Strava fills an empty RPE, never replaces one they gave here, and leaves with the recording on unlink.
   - **link → plan day** (score ≥ 0.75): not logged yet. The activity becomes the day's log: the day's prescription text with the recording's metrics on top, and the day marked completed. Nobody has reviewed an auto link, so it records only what the watch measured: the one set `deviceActivitySetRow` synthesises for a distance or cardio sport (none for "Weight Training" or "Workout", whose content a watch cannot see), no copied prescription sets and no adherence snapshot. Copying the prescription in as performed credited a planned 8 km tempo as 8 km when the watch measured 6.1, and let a "Weight Training" recording complete a strength day with a 110 kg squat nobody lifted (D12, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)). The athlete's own link (`POST /device-link`, below; unless they typed sets or structure on the import) and "Log as planned" still copy the prescription (`createWorkoutInTx`: copied sets and structure, adherence snapshot), because the athlete has said the session was done as written. Batch reparse, `GET /api/v1/workouts/unstructured` and the assisted-migration backfill skip a log an auto link created outright, linked still or since unlinked (`autoLinkedLogStillPrescription()` in `server/storage/workouts.ts`), so the prescription is never parsed back in as performed sets. Those paths parse `main_workout` and `accessory`, and on that log both are the day's prescription whatever the athlete edits: the review sheet's "Workout description" editor sends `PATCH {prescribedMainWorkout}` / `{prescribedAccessory}`, and no client path writes a log's `main_workout`. A rule of "skip while `main_workout` still equals `prescribed_main_workout`" therefore read one description edit as a rewrite and sent the plan's text to the parser, and that editor opens by default on a set-less log, which is what a "Weight Training" auto link leaves. The athlete's own description is parsed when they ask for it, by the per-log Parse; a missing bulk parse costs nothing they wrote, an invented set costs false volume. The skip is scoped by the log, not its text: the athlete's own log of the day, or one they logged as planned, is parsed as before. "Reopen workout" on the day folds the log back per exercise rather than replacing the day's sets with it, because the log never held the prescription: an exercise it lacks was not dropped, only not typed. While the log holds none of the athlete's sets, the prescribed sets are left alone. A set of an exercise the day prescribes is the athlete's version of it, and that exercise's prescribed sets give way to theirs, which take its place in the day's order: the 3x5 they actually lifted on a "Weight Training" day, or the wall balls they typed on a HYROX day a Run recording completed, whose prescribed runs stay. Exercises are matched by name, and custom ones by their label (`exerciseName` is `custom` for all of them). Running is the exception, and the rule is the same while the link stands and after unlink, whatever the recording was: a running set the athlete typed stands for no prescribed run and is appended, as it was when the log carried a copy of the prescription. Nothing on the log tells a run they typed as their version of the prescribed one from one they added: strides typed as a 6x100 m `run` on an 8 km day keep the 8 km, and a cool-down run on a HYROX day a "Workout" recording completed (which writes no set) keeps every prescribed 1 km run, where matched by name each deleted them. The worst this rule does is put a run on the reopened day twice: an athlete who typed all eight runs of a "Workout"-recorded HYROX sim gets them after the prescribed eight, and on a brick day a Ride recording completed, a 2 km run they added goes after the prescribed 5 km rather than in its place. Only the recording's own set, once they have corrected it, stands for prescribed running: all of it, when the recording was a run (a "Run" recording measured the tempo run the day files as `tempo_run`). It is recognised by `isCorrectedRecordingSet` (`server/services/deviceActivityLink.ts`): edited (version past 1), still the recording's exercise with no reps, weight or prescription, and still holding the distance or the moving time the recording measured, as correcting the watch's 6.1 km to the 8 km they ran keeps the time. A run typed in place of the recording's set after deleting it, or rewritten in both numbers, keeps neither and is appended. Other exercises keep the per-exercise rule. A set that stands for nothing prescribed (strides after the tempo, say) goes after the prescription. A log an auto link made before D12 holds a copy of the whole prescription and has no marker (below), so it replaces the day's sets outright, once, like the athlete's own log; so does a marked log the athlete has since filled with a copy of the prescription ("seed from plan" writes each set with its `planned*` snapshot) (`foldSetsOntoPlanDay` in `server/services/planService.ts`). Replacing the whole day with the log dropped every prescribed exercise the athlete had not retyped; appending a version of a prescribed exercise put it on the day twice. Both rules outlive the link. The log carries `workout_logs.auto_link_recording_only` (migration `0120`), set only when an auto link creates a log, or a manual link creates one from an import the athlete had typed sets or structure into, and never cleared: unlinking an edited log adopts it as `manual` and clears every link column, and the marker is then all that says the log never held the prescription. So a log unlinked after only an RPE, a note or a description edit, a set-less `manual` log whose `main_workout` is the prescription, is still skipped by batch reparse, `GET /api/v1/workouts/unstructured` and the backfill, and reopening its day leaves the prescription alone; a log they added strides to before unlinking keeps the 8 km on reopen and gets the strides after it. Once the link is undone the recording has left the log, so even the recording's set they had corrected stands for no prescribed run and is appended (they have since said the recording was not this session); the running rule is otherwise the one above, and other exercises keep the per-exercise rule. The marker is the server's: the workout insert and update schemas omit it (`shared/schema/types/workouts.ts`), so `POST /api/v1/workouts`, `PATCH /api/v1/workouts/:id` and `POST /api/v1/workouts/combine` drop it from the body, and the athlete can neither clear it (bringing back the whole-day replace and the parse of the prescription) nor set it on a log of their own. Rows written before the column read `false`, which is right for them: an auto link made before D12 copied the prescription in. RPE is the athlete's own Strava rating when they gave one, else NULL — a watch cannot say how it felt. The plan day's row is locked first, so a confirm racing the sync attaches to the athlete's log instead of creating a second one.
   - **suggest** (0.45 ≤ score < 0.75): imported standalone, with the candidate recorded in `suggested_plan_day_id` / `suggested_workout_log_id` / `suggested_link_confidence` for the timeline to offer as a one-tap link.
   - **none**: imported standalone, with no suggestion attached.

   Standalone rows are batch-inserted via `storage.workouts.createWorkoutLogs()` (`onConflictDoNothing` on the per-user Strava unique index, so a concurrent sync shows up as `skipped` rather than as a duplicate), and each one then gets the single cardio exercise set its recording describes via `storage.workouts.createDeviceActivitySets()` (`server/services/deviceActivitySets.ts`), in the same transaction as the rows — roughly half the Analytics tab aggregates sets rather than logs, so without it a Strava-only athlete saw no Running slice and an empty PR list. The thresholds are the one constant `DEFAULT_MATCH_THRESHOLDS`.
8. The `lastSyncedAt` cursor is updated: to *now* after a complete sync, or — when the page cap was hit — to the newest fetched activity's `start_date`, so the next sync resumes exactly where this one stopped and nothing is ever silently skipped

The response reports `imported` (activities now on the timeline, wherever they landed) broken down into `enriched` (attached to workouts the athlete had logged), `completedPlanDays`, `suggested` and `standalone`, plus `skipped` (already imported, claimed by a concurrent sync, or already imported from Garmin), `total`, and `hasMore` (true when a capped sync left older activities to fetch — the client hints to run Sync again).

**Manual override.** The athlete's judgement outranks the matcher. `POST /api/v1/workouts/:id/device-link` merges a standalone Strava import into a plan day or a workout they logged themselves (`device_link_source = 'manual'`, which the sync never revisits). A log the link creates on a plan day is dated the day the recording has, not the day the plan has the session on, so linking a run to a day that has since been moved leaves the run where it happened. A date the athlete corrected on the import first is the one the log takes; the link records it (`recordedOn` in the `device_activity` snapshot), so it is no edit of the log, and the import comes back on it at unlink. `DELETE /api/v1/workouts/:id/device-link` unlinks losslessly: an enriched manual log gets the columns the link filled set back to NULL, except one the athlete has typed over since, a plan-day log the sync created is deleted and the day's status re-derived while it is still exactly what the sync built, and either way the activity comes back as its own row (`server/services/deviceActivityLink.ts`). Once the athlete has put anything of their own on that plan-day log (actual sets, an RPE, notes, a block score, a new title, or any structure on a log an auto link created; `hasAthleteEdits`), it is their session: unlink unwinds it like their own log and it stays on the day as a `manual` log without the `Strava: <name>` line, rather than being deleted with everything they entered (D11, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)). A log an auto link created keeps its `auto_link_recording_only` marker through that, so reopening its day and the text-parsing paths still treat it as a log that never held the prescription (see the plan-day link above). On a log carrying that marker every structure block counts as the athlete's, scored or not (`hasAthleteStructure`): the auto link writes no structure, and a structure saved on a log that holds the recording's set derives no set from its steps and puts none on them, so nothing else on the log changes. Counting only scored blocks, unlink deleted a log whose only change was a structure as unedited, the structure with it and nothing in the recycle bin, and so too when the run was also annotated or the log had been moved off its day and back (D12, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)); it now keeps the log, adopted as `manual` with its blocks, and the run counts once, on the released row. A manual link that copied the prescription, and an auto link made before D12, copies the plan's structure in, so on those logs only a block score is the athlete's. For an auto link, the set synthesised from the recording leaves the kept log too unless the athlete corrected it (`isUncorrectedRecordingSet`), since the released row gets the same set and the session would otherwise count twice. A set still holding both of the watch's numbers is the recording's however often it was saved, so one the athlete only annotated (a per-set note bumps the version) leaves as well, and the note goes with it onto the released row's set (onto that row's own notes, should the recording describe no set there); keeping it as theirs counted the run twice, 6.1 km on the kept log and on the recording's row (D12, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)). Nor is that note an edit of the log: `hasAthleteEdits` reads the uncorrected set as the link's and ignores the adherence snapshot the set PATCH re-derived from it, so a log whose only change was a note on the run is deleted like an unedited one, its day re-derived, and the note still goes to the recording's row. Kept, it was an empty `manual` log that went on completing the day at 100% compliance, a second log of the one session. Reopen reads such a set the same way: it is no correction of the run, so it never stands for the prescribed one (`isCorrectedRecordingSet`), and it leaves with the recording rather than being folded onto the day, its note onto the released row's set (`isUncorrectedRecordingSet` in `athleteLoggedSets`, `server/services/planService.ts`; both predicates read one classification, `recordingSetState`). Reopen used to leave out only a set nobody had saved since the link wrote it (version 1, no note), so on an 8 km tempo day whose 6.1 km recorded run the athlete had only annotated, the reopened day held the 8 km and the 6.1 km while the release wrote the 6.1 km on the recording's row as well: "Log as planned" then copied the 6.1 km onto the new log beside the recording's own, and linking the recording back recorded it beside the prescribed 8 km as one session. A set the athlete corrected (one of the two numbers changed, the other kept), typed or added stays. A set the athlete made part of their session (a label, a structure step, an intensity, load, tempo, standards or rep mode on it: `AthleteSetDetails`) stays on the log with all of it, even with the watch's numbers: the release writes a fresh set that would drop those values, so such a run counts on both rows, as any run of theirs does. When a kept log on a plan day loses the recording's set and carries an adherence snapshot (a set edit wrote one, or moving the log back onto its day), the snapshot is re-derived without that set (`persistAdherenceSnapshot`), rather than going on counting a run the log no longer holds. Linking the released recording again (`POST /api/v1/workouts/:id/device-link`), the second tap of fixing a wrong match, deletes the released row, so what the athlete typed there goes onto the target first (`typedOnStandaloneLog`, `server/services/deviceLinkSession.ts`). Text goes onto the target's notes: a title or description they gave the import, every line of the row's own notes the import did not write, and the note on its set. Sets and structure go as they are, once there is one the import did not write itself (sets typed into a "Weight Training" recording, strides beside a run, a corrected distance, any structure block). On a plan day with no log they are what the new log records as performed, measured against the day's prescription, which is not copied in; that log carries `auto_link_recording_only` too, as one that never held the prescription. The link used to delete them with the row and copy the prescription instead, so 5x3 deadlifts typed into an import read as the day's 5x5 squats at 100% compliance. On a log the athlete already has, they go after its own sets, numbered on; the import's own synthesised set stays behind there, or one run would count twice. The link records the ids of the rows it brought (`carriedSession` in the `device_activity` snapshot), so they are no edit of the log: unlinking hands exactly those back to the recording's row, with no set synthesised beside them, and "Reopen workout" does the same rather than folding them onto the day. The one exception is a log a link created that the athlete has edited since, which keeps them as the day's session. On a plan day with no log, the manual link creates one from the prescription with the note in the notes it starts with, after the day's notes and the `Strava: <name>` line, so it is in the log's notes snapshot (`prescribed_notes`) and is not an edit of that log. Unlinking the log again while nothing else on it changed (the second tap of undoing a wrong link) still deletes it, sets the day back to planned and hands the note back to the recording's set (`notesCarriedByManualLink`: the lines after the `Strava: <name>` line, or for a recording with no name the lines that are not the day's notes). Added after the snapshot, the note read as the athlete's edit: unlink kept the log as `manual` with the copied prescription recorded as performed next to the released run, so the session counted twice and the wrong day stayed completed. A log the athlete has edited since keeps the note, like the rest of what it holds. A log an auto link created is still known for one after the athlete moves it off its day (`PATCH /api/v1/workouts/:id/plan-day` with no day) or the day is deleted: a `strava` log carrying `auto_link_recording_only` (`isLinkCreatedLog`). Unlinked while unedited it is deleted, with no day's status to re-derive; edited, it is adopted as `manual` without the recording's set, like one still on its day. Keyed on the plan day alone, it unwound like the athlete's own log: it stayed a `strava` log with no recording and kept the recording's set while the released row got another, so the run counted twice. With no day to compare against, its date is checked against the recording's local date (the only date an auto link matches a plan day on) and its title cannot be checked, so a renamed title is the one edit unlink does not see on such a log; moving it off its day is not an edit of its own. Reassigned to a different plan day (`PATCH /api/v1/workouts/:id/plan-day` with another day) and then unlinked, such a log reads as edited, since the move leaves its title (the first day's focus) as it was, and it no longer matches the day it is on (unless the two days share it): it is kept on that day as a `manual` log without the recording's set, which the released row holds, so nothing is counted twice. That errs towards edited, as `hasAthleteEdits` does throughout: a log kept by mistake costs the athlete one delete, which the recycle bin can undo. The set is recognised by its distance and moving time as well, rebuilt from the stored recording by the same `deviceActivitySetRow` that wrote it and compared at the single precision the `real` columns store, so a run the athlete typed after deleting the recording's (version 1 like it) stays on unlink, and on reopen goes after the prescribed run rather than in its place. `DELETE /api/v1/workouts/:id/device-link/suggestion` is "not this one": it drops a suggestion the athlete rejects. "Reopen workout" on a completed day whose log carries a recording folds the athlete's edits back onto the day as it always has, but releases the recording as its own row (`releaseStravaActivityInTx`, the same step unlink uses) instead of deleting it with the log, dropping the `Strava: <name>` line from the folded notes; the released row keeps the activity id, so a re-sync neither re-imports it nor re-completes the day just reopened. A log that is itself a recording, a Garmin or Health Connect import or a standalone Strava one put on the day with the plan-day picker, is not folded at all (`isRecordingItself` in `server/services/planService.ts`): it is taken off the day with everything on it, and the day keeps its prescription. Folded like a typed log, it was deleted for good, with nothing in the recycle bin, and its "10.1 km, 49m" replaced the session the day prescribes. On a day an auto link completed, the recording's synthesised set, untouched or only annotated (`isUncorrectedRecordingSet`), leaves with the recording, its note onto the released row's set, rather than being folded onto the day as its prescription, and the log's sets replace the day's per exercise: a prescribed exercise the athlete logged gives way to their sets, every other prescribed set stays, and sets that only add to the session, a run they typed among them, go after them (see the plan-day link above). On the timeline, a standalone import that carries a suggestion shows "Was this your <session>?" with Link / Not this one; the Strava badge on a linked entry opens a menu with "Unlink Strava activity", and on an import with no suggestion it lists the day's planned sessions and manual logs to link to (`client/src/components/timeline/timeline-workout-card/DeviceLinkControls.tsx`, `useDeviceLinkMutations`). The badge and device stats key off `stravaActivityId` rather than `source`, so an enriched manual log shows them too. On the review sheet a device import is as editable as any other logged workout — title, description, exercise rows, structure, RPE and notes — because a Strava "Workout" often arrives as a generic stub the athlete has to fill in; the recording's stats sit alongside, and the description's provenance hint reads "from Strava" rather than "from coach text".

**Heart-rate RPE suggestion.** When a logged workout has no RPE, the review sheet's picker marks the value its average heart rate suggests (dashed, with "Your heart rate suggests 7. Tap it to save, or pick your own."), and nothing is saved until the athlete taps a value. `GET /api/v1/workouts/:id` returns it as `suggestedRpe` (`server/services/rpeSuggestion.ts`): ten times the Karvonen heart-rate reserve, rounded onto 1–10 (`rpeEquivalentOfHrReserve`). That is exactly the RPE the cardio load model already scores the same as the heart rate, because both branches use `0.6 + x²·2`; `rpeSuggestion.test.ts` pins the equivalence. It is null without heart rate, without a measured max HR or an age to read it against (`hrReserveRatio` withholds rather than assume one), and for lifting, yoga and Pilates (`heartRateReflectsEffort` in `shared/deviceSportTypes.ts`, read from the recording's sport type rather than the log's title), whose average heart rate under-reads the effort. It is never written to `rpe` by the server. RPE is the only subjective signal the app has, and the coach's fatigue and undertraining flags (`computeRpeTrend`) gate what it may change in a plan, so an estimate must not reach them without the athlete confirming it. Garmin still uses the older bulk-insert path; the matcher is provider-agnostic, so wiring it is a normaliser plus the same reconciler call.

### Disconnect Flow

`DELETE /api/v1/strava/disconnect` first performs a **best-effort upstream revocation** (`POST https://www.strava.com/oauth/deauthorize` via `deauthorizeStravaBestEffort()` — failures are logged and ignored so a Strava outage can never block disconnect), then removes the Strava connection record via `storage.users.deleteStravaConnection()` and the athlete's [session streams](#session-streams-session-grading) (`storage.sessionStreams.deleteForUser()`). Previously imported workout logs, and the summary metrics on them, are not deleted. Account deletion reuses the same helper.

### Rate Limiting

Every limiter comes from `rateLimiter()` in `server/routeUtils.ts`, which keys its bucket by the Clerk user id when one resolves and by client IP otherwise. All routes except the browser callback, the native callback fallback page and the webhook run `isAuthenticated` before the limiter, so their buckets are per user.

- Auth, callback and native-connect endpoints: 20 requests per 15 minutes from one shared `stravaAuth` limiter, which covers `/auth`, `/callback`, `/native/complete` and the `/strava/mobile-callback` fallback page. `/auth` and `/native/complete` are keyed by user; `/callback` and the fallback page have no auth guard, so they count against the same user's budget when the request carries a Clerk session and against the client IP when it does not
- Sync endpoint: 5 requests per 15 minutes per user
- Status endpoint: 60 requests per 15 minutes per user
- Disconnect endpoint: 10 requests per 15 minutes per user
- Webhook endpoint (`GET` and `POST`): 300 requests per minute per client IP (`stravaWebhook`), a flood guard for the unauthenticated receiver

The Garmin equivalents mirror these: connect and sync at 5 per 15 minutes,
status at 60, disconnect at 10. Connect has three more limits, in the Garmin
[Safety Stack](#safety-stack).

### Registered Routes

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/v1/strava/status` | Required | Check if user has an active Strava connection |
| GET | `/api/v1/strava/auth` | Required | Generate Strava OAuth authorization URL |
| GET | `/api/v1/strava/callback` | None (state-verified) | OAuth callback from Strava |
| POST | `/api/v1/strava/native/complete` | Required | The native app's completion step: `{ code, state, verifier }` (see [Native App Connect](#native-app-connect)) |
| GET | `/strava/mobile-callback` | None | Static fallback page for the native redirect when the App Link does not hand off to the app |
| DELETE | `/api/v1/strava/disconnect` | Required | Remove Strava connection |
| POST | `/api/v1/strava/sync` | Required | Import recent activities from Strava |
| GET | `/api/v1/strava/webhook` | None (verify token) | Strava's subscription challenge (see [Automatic Sync](#automatic-sync)); `403` when the token does not match |
| POST | `/api/v1/strava/webhook` | None (unsigned) | Webhook event receiver; always answers `200`. Mounted ahead of the CSRF guard |

### Automatic Sync

Connected athletes no longer need the Sync button: activities are imported in the background by three cooperating paths, all of which end in the same `strava-sync` pg-boss job (`server/services/stravaSyncQueue.ts` → `server/services/stravaAutoSync.ts`) and therefore in the same engine as a manual sync.

1. **Webhook push** (`server/stravaWebhook.ts`) — near real time. Strava's Webhook Events API POSTs one event per activity create/update/delete (and per athlete deauthorization) to `POST /api/v1/strava/webhook`. The receiver answers `200` immediately (Strava expects it within two seconds and retries anything else up to three times), then maps `owner_id` → connected accounts (`storage.users.listStravaConnectionUsersByAthleteId()`, which leaves out accounts mid-erasure) and enqueues a debounced sync for each one whose connection is not tombstoned. A malformed body is acknowledged with the same `200` and ignored. Events are unsigned, so nothing in the payload is trusted: an event only ever *triggers an incremental sync for the athlete it names*, which fetches with that athlete's own token and dedups like any other sync. The worst a forged event can do is one extra debounced sync, bounded by a 300-per-minute-per-IP limiter. Athlete deauthorizations get the same treatment — the sync's own 401 handling tombstones the connection — and activity `delete` events are ignored (see Known Limitations). Events whose `subscription_id` differs from the verified subscription are dropped.
   - **Subscription registration** is automatic and idempotent (`ensureStravaWebhookSubscription()`): 30 seconds after boot and every six hours (cron `stravaWebhookEnsure`), the server lists the application's push subscriptions via `GET https://www.strava.com/api/v3/push_subscriptions`, verifies the one pointing at `${APP_URL}/api/v1/strava/webhook`, and creates it when none exists (`POST …/push_subscriptions` with `client_id`, `client_secret`, `callback_url`, `verify_token`; Strava validates the callback synchronously with `GET …/webhook?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`, which the receiver answers with `{ "hub.challenge": … }` when the token matches). Strava allows **one subscription per API application**: an existing subscription for a different callback URL is never replaced — it is logged as a mismatch and the deployment stays on the polling fallback until an operator resolves it with `pnpm strava:webhook delete`. Registration is skipped (polling only) unless `STRAVA_CLIENT_ID`/`STRAVA_CLIENT_SECRET` are set and `APP_URL` is a public `https://` origin, or when `STRAVA_WEBHOOKS_ENABLED=false`.
   - The **verify token** is `STRAVA_WEBHOOK_VERIFY_TOKEN` when set, otherwise an HMAC-SHA256 of a fixed label keyed by `STRAVA_CLIENT_SECRET` — stable across restarts and replicas with nothing extra to configure.
   - The verified subscription (id + callback URL) is memoised in-process and shared across replicas through `server_runtime_cache` (`strava:webhook-subscription`), which is also what `/status` reports as `autoSync.webhook`.
2. **Polling fallback** (cron `stravaAutoSync`, every 15 minutes) — covers deployments that cannot receive webhooks (no public https `APP_URL`), any event Strava drops, and a job that hit a transient failure. `runStravaAutoSyncScan()` selects working connections (no `requires_reauth` tombstone, account not mid-erasure) whose `last_synced_at` is older than `STRAVA_AUTO_SYNC_INTERVAL_MINUTES` (default 60) or null, never-synced first and then stalest first (`storage.users.listStravaConnectionsDueForSync()`), capped at **10 per tick** (`STRAVA_AUTO_SYNC_MAX_USERS_PER_TICK`), and enqueues a sync for each.
3. **Post-connect import** — `linkStravaAccount()`, shared by the browser callback and the native app's completion step, enqueues a sync the moment the connection is stored, so the first import (the 90-day backfill on a new connection) runs without a trip to the Sync button. A failed enqueue is logged and does not fail the connect.

**Debounce.** `enqueueStravaSync()` uses pg-boss's `sendDebounced` with `singletonKey: strava-sync:<userId>` and a 60-second window (`STRAVA_SYNC_DEBOUNCE_SECONDS`): at most one job per athlete per window, and a request that lands in a window whose job already exists (queued, running or done) schedules exactly one more run in the next window. A Strava upload typically fires a `create` and one or more `update` events seconds apart; they collapse into one sync, and an activity that finished uploading after the running sync listed activities is still picked up by the follow-up run. Webhook, poll and connect triggers share the key, so they coalesce with each other too.

**Budget.** Strava meters the whole application — 100 read requests per 15 minutes and 1,000 per day, shared by every athlete and every manual Sync. A sync costs one `athlete/activities` read when nothing is new, plus one activity-detail read per newly imported activity (≤25). The per-tick cap holds the fallback to 40 list reads an hour (10 athletes on each of four ticks), plus detail reads for whatever is new; each connected athlete costs about `1440 / STRAVA_AUTO_SYNC_INTERVAL_MINUTES` polling reads a day, so raise the interval as the athlete base grows (webhooks make polling a safety net, not the primary path). When any background sync gets a `429`, `runStravaSyncJob()` records a shared **cooldown** in `server_runtime_cache` (`strava:sync-cooldown`) for `max(Retry-After, 15 minutes)`; jobs and scan ticks skip until it lapses. Manual syncs are not gated by the cooldown (they have their own 5-per-15-minutes route limit).

**Failure handling in the worker.** Strava-side outcomes never fail the job: `rate_limited` starts the cooldown; `reauth_required` means the engine already tombstoned the connection (Settings shows Reconnect, and the scan's query excludes the row); `not_connected` means the athlete disconnected between enqueue and run; `transient` is left for the next scan tick — the cursor is untouched, so the athlete is still due. Only unexpected errors (a DB failure inside the reconciler) propagate, and pg-boss retries them with backoff (`DEFAULT_JOB_OPTIONS`). Account erasure purges pending `strava-sync` jobs like every other queue (`userId` is top-level in the payload).

**Kill switch.** `STRAVA_AUTO_SYNC_ENABLED=false` disables all three paths (no subscription registration, no polling, no post-connect job; events are still acknowledged but ignored), leaving the manual Sync button as the only import path. `GET /api/v1/strava/status` reports the active mode as `autoSync: { enabled, webhook, intervalMinutes }`, which the Settings page turns into "usually within a minute of finishing" vs "checked every hour" copy.

**Operator tool.** `pnpm strava:webhook status | register | delete` (`script/strava-webhook.ts`) shows what Strava holds for the application, forces a registration, or removes the current subscription.

### Session Streams (Session Grading)

Session grading ("did the session do its job?", `server/services/sessionGrades/`) measures each plan-linked easy or threshold run against what its day was for. Whole-run averages can't do that for a threshold session — the warm-up and cool-down dilute them, and they can't show HR drifting over the reps — so the app fetches the run's **stream** for those runs only.

- **Endpoint.** `GET https://www.strava.com/api/v3/activities/{id}/streams?keys=time,heartrate,velocity_smooth,distance,moving&key_by_type=true` (`fetchStravaActivityStreams()` in `server/strava.ts`). **One read per activity**, however long the run: an hour at one sample a second comes back as ~3,600 points per series in the same response. GPS (`latlng`) is never requested. Status mapping: `404` → `unavailable`, `401/403` → the connection is tombstoned like a sync's, `429` → the shared cooldown (no attempt is recorded against the run), `5xx`, any other non-2xx or a network error → `failed` (retried after 6 h, up to 3 attempts). One retry inside the call, like the detail enrichment.
- **Storage.** `downsampleStravaStreams()` folds the samples into 15-second buckets (time-weighted HR, metres, moving seconds; pauses and HR dropouts handled) and the result is upserted into [`workout_log_streams`](database.md#workout_log_streams) — ~3 KB per hour of running. Grades are recomputed from it on every read.
- **Which runs.** Plan-linked Strava logs whose sport is a run (`isRunSportType`) and whose plan day classifies as easy/recovery/long or threshold/tempo (`shared/sessionIntent.ts`). Anything else is written as `skipped` with **no Strava read**. The last 180 days are eligible.
- **Queue.** A per-athlete debounced `session-streams` job (see [Job Types](#session-streams)) fetches at most **5 streams per job**, newest first. It is enqueued after a sync that attached a recording to a log or plan day, after a manual device link, after `PATCH /workouts/:id/plan-day`, and when the athlete opens a run whose grade is still `pending`.
- **Backfill.** Cron `sessionStreamBackfill` (`11,26,41,56 * * * *`, offset from the auto-sync scan) queues a job for up to **3 athletes per tick** with pending streams — runs linked before the feature existed, or left over by the per-job cap.
- **Budget.** Streams take a soft share of the app budget: **20 reads per 15 minutes and 250 per day**, counted from `workout_log_streams.last_attempt_at` across all athletes (`skipped` rows cost nothing). A 3 × 5 scan tick stays inside the 15-minute share even with an empty ledger. A `429` on a stream read arms the same `strava:sync-cooldown` the activity sync uses, so both stop together. At typical volume an athlete costs one extra read per graded run (about four a week for a runner doing three or four runs).
- **Kill switch.** `STRAVA_AUTO_SYNC_ENABLED=false` stops stream fetches too; grades then use the summary metrics (`streamStatus: "unavailable"`).
- **Unlink / disconnect.** Unlinking a recording from the athlete's own log deletes that log's stream in the same transaction; a log the link created is deleted and its stream cascades. Disconnecting Strava purges every stream.

### Database Schema

The `strava_connections` table (`shared/schema/tables.ts`):

| Column | Type | Notes |
|---|---|---|
| `id` | varchar(255) | Primary key, auto-generated UUID |
| `user_id` | varchar(255) | Unique, foreign key to `users.id` (cascade delete) |
| `strava_athlete_id` | varchar(255) | Strava's numeric athlete ID (stored as string) |
| `access_token` | text | Encrypted with AES-256-GCM |
| `refresh_token` | text | Encrypted with AES-256-GCM |
| `expires_at` | timestamp | Token expiration time |
| `scope` | text | OAuth scope granted |
| `last_synced_at` | timestamp | Nullable; incremental-sync cursor, updated after each successful sync (to the newest fetched activity when the page cap was hit) |
| `requires_reauth` | boolean | Default false. Set when Strava permanently rejects our credentials (user revoked the app); cleared on reconnect or successful refresh. Kept as a tombstone so the UI can offer "Reconnect" |
| `created_at` | timestamp | Auto-set on creation |

### Known Limitations / Future Work

- **Deletions do not propagate**: a `delete` webhook event is acknowledged and ignored. The athlete may have enriched their own log with that recording, so removing it is left to the timeline's unlink control.
- **One push subscription per Strava application**: a staging deployment sharing the production client id cannot receive webhooks at the same time. Whichever deployment registered first keeps the subscription; the other logs a mismatch and stays on the polling fallback (see [Automatic Sync](#automatic-sync)).
- **Garmin parity**: a Garmin sync pages back to the same cutoff (the last sync less 7 days, 90 days on a first sync) but stops at 5 pages of 20 (`GARMIN_MAX_SYNC_PAGES`) with no `hasMore`, and `last_synced_at` then moves to now, so anything older than those 100 activities stays unimported. Garmin also has no automatic sync and no plan-day matching: it runs only from the Sync button and imports every activity standalone.

---

## Garmin Connect Integration

> **Caveat — unofficial integration.** Garmin Connect uses an unofficial, reverse-engineered SSO library ([`@flow-js/garmin-connect`](https://www.npmjs.com/package/@flow-js/garmin-connect)). There is no official Garmin OAuth application flow for end users; users provide their email + password directly. The integration is inherently fragile against upstream Garmin changes, and does **not** support accounts with 2-step verification (2SV) enabled. The safety stack below exists specifically because every outbound call shares the server's IP, so a single misbehaving code path could earn a Garmin-side ban that affects every user.

**Key files:**

- `server/garmin.ts` -- Route handlers, safety layers, circuit breakers, per-user mutex
- `server/services/garminMapper.ts` -- Maps a Garmin activity payload to the internal `WorkoutLog` shape
- `server/crypto.ts` -- AES-256-GCM encryption/decryption (shared with Strava; see [Encryption at Rest](#encryption-at-rest))
- `shared/schema/tables.ts` -- `garminConnections` table definition

### Why This Is Different From Strava

Garmin does not offer a public OAuth application flow for end users. The only way the application can fetch a user's activities is to log into Garmin Connect on their behalf using their email and password, via the reverse-engineered SSO flow implemented by the [`@flow-js/garmin-connect`](https://www.npmjs.com/package/@flow-js/garmin-connect) library. This has three important consequences:

1. **Credentials are stored at rest** (encrypted with AES-256-GCM) so the server can log in again once Garmin rejects the stored OAuth1 token (it lasts ~1 year). The OAuth2 token the API takes is short-lived, but an expired one is re-minted from the stored OAuth1 token (`HttpClient.refreshOauth2Token()`), one token exchange with no SSO login (D6, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)).
2. **Every outbound call shares the same server IP.** A single misbehaving user or buggy code path could earn the application's IP a Garmin-side ban that affects *every* user. The safety stack below is intentionally strict to prevent that.
3. **2-step verification is not supported.** The SSO library cannot pass Garmin's 2FA challenge; users with 2SV enabled must temporarily disable it to connect.

No server-side Garmin client/secret is needed -- there is nothing to configure in `.env` for this integration.

### HTTP Endpoints

| Method | Path | Description |
|---|---|---|
| GET | `/api/v1/garmin/status` | Returns `{ connected, garminDisplayName?, lastSyncedAt?, lastError? }` for the authenticated user. |
| POST | `/api/v1/garmin/connect` | Body `{ email, password }`. Attempts a fresh login *before* persisting credentials; stores the row only on success. Rate-limited per user, per Garmin email and app-wide (layer 1 of the [Safety Stack](#safety-stack)). |
| DELETE | `/api/v1/garmin/disconnect` | Removes the user's `garmin_connections` row (tokens, credentials, display name). |
| POST | `/api/v1/garmin/sync` | Pages through `getActivities()` 20 at a time back to the last sync less 7 days (90 days on a first sync), at most 5 pages per sync, dedupes against `(user_id, garmin_activity_id)`, writes each new log together with its one synthesised exercise set (`recordingSetRow` in `server/services/deviceActivitySets.ts`, none for a sport a set cannot describe, such as strength training) in one transaction, and returns `{ success, imported, skipped, total }` (C26). Rate-limited to 5 per 15-minute window per user. |

All mutating routes go through `protectedMutationGuards` (authentication + idempotency, `server/routeGuards.ts`). CSRF protection is not part of that guard: it comes from the global `csrfProtection` middleware that `server/routes.ts` mounts on `/api/v1` before the Garmin routes are registered.

### Safety Stack

The order matters: each layer is designed to short-circuit requests before they cost the application a Garmin round-trip. The layer numbers are the ones the header comment in `server/garmin.ts` uses, not the order the checks run in. The diagram shows the run order. After the per-route limiter, both routes check layer 5 (`rejectIfCircuitOpen()`): `/sync` the global breaker, before the connection row is even read, and `/connect` the login breaker, which is also open whenever the global one is. On `/connect` the rest of layer 1 comes after that check, so an attempt refused there doesn't count towards a daily or shared limit. `/sync` then runs its preflight on the stored connection (`rejectSyncPreflight()`: not connected, minimum interval, prior `lastError`). The per-user lock is taken last and held for the Garmin work itself. `/connect` skips layers 3, 4 and 6, because it has no stored connection to check and always performs a fresh login.

```mermaid
flowchart TD
    Req([Request hits /connect or /sync]) --> L1{"Layer 1 — Per-route limiter<br/>5 / 15min per user"}
    L1 -- over --> R429a["429 RATE_LIMITED"]
    L1 -- ok --> L5{"Layer 5 — 429 breaker open?<br/>/sync: the global one<br/>/connect: the global or the login one"}
    L5 -- tripped --> R503["503 GARMIN_CIRCUIT_OPEN"]
    L5 -- "ok, /connect" --> L1b{"Layer 1 — Sign-in limits<br/>10 / day per user, 10 / day per Garmin email,<br/>60 / hour app-wide"}
    L1b -- over --> R429a
    L1b -- ok --> L2
    L5 -- "ok, /sync" --> L3{"Layer 3 — Min sync interval<br/>lastSyncedAt &lt; 5min?"}
    L3 -- too soon --> R429b["429 GARMIN_SYNC_TOO_SOON"]
    L3 -- ok --> L4{"Layer 4 — Prior lastError<br/>on the connection?"}
    L4 -- yes --> R401["401 GARMIN_RECONNECT_REQUIRED"]
    L4 -- no --> L2{"Layer 2 — Per-user lock<br/>inFlightUsers + shared claim"}
    L2 -- held --> R409["409 GARMIN_BUSY"]
    L2 -- "ok, /connect" --> Login["Fresh login<br/>credentials stored only on success"]
    L2 -- "ok, /sync" --> L6["Layer 6 — Cached OAuth2 if fresh, else re-mint from OAuth1;<br/>login only if OAuth1 is rejected (no silent re-login on 401)"]
    Login --> Gate
    L6 --> Gate{"withCircuitBreaker — breaker open?<br/>re-read from server_runtime_cache"}
    Gate -- "open, record nothing" --> R503
    Gate -- closed --> Call["Call Garmin SSO / API<br/>60s timeout"]
    Call -. logged .-> Audit["Layer 7 — Audit log<br/>context=garmin, userId"]
    Call -- looksLike429 --> Trip["trip the login breaker for a login,<br/>the global one for any other call<br/>30-min cooldown, shared"]
    Call -- other error --> Fail
    Trip --> Fail([re-throw])
    Call -- ok --> Ok([success])
```

Two checks outside the numbered layers also answer early. `/connect` validates its body after the limiter and before the breaker check (400 `VALIDATION_ERROR`). `/sync` answers 404 `GARMIN_NOT_CONNECTED` ahead of layer 3 when the user has no stored connection.

| Layer | Mechanism | File location |
|---|---|---|
| 1. Per-route rate limiters | 5 requests per 15 minutes per authenticated user on `/connect` and `/sync`. `/connect` also allows 10 sign-ins per day per user, 10 per day for one Garmin email and 60 per hour for the whole app. The last two are counted across users, because every sign-in leaves from the server's IP with a password the caller typed, and someone with several accounts gets a new per-user limit with each. The counter's key holds a keyed digest of the Garmin email (`keyedDigest()` in `server/crypto.ts`), not the address. | `garminConnectLimiter`, `garminSyncLimiter`, `garminConnectDayLimiter`, `garminAccountLimiter`, `garminAppLimiter` in `server/garmin.ts` |
| 2. Per-user in-flight mutex | Rejects overlapping `/connect` or `/sync` calls for the same user with HTTP 409 `GARMIN_BUSY`. Catches the gap between the rate limiter and completion. Taken after the route-level checks and held for the Garmin work itself. The claim is held in the in-process `inFlightUsers` set and also as a `garmin:inflight:<userId>` key in `server_runtime_cache`, which is atomic across instances, so a double-tap that lands on two instances is caught too. That key has a TTL in case the process dies mid-call: 450 seconds, longer than the slowest sync (an OAuth2 refresh, a login and all `GARMIN_MAX_SYNC_PAGES` activity pages, each at its 60-second timeout), so a live sync never loses it. If the shared store is unreachable, the local set alone decides. | `withUserLock()` + `inFlightUsers: Set<string>` + `claimSharedUserLock()` |
| 3. Minimum sync interval | Rejects `/sync` with HTTP 429 `GARMIN_SYNC_TOO_SOON` if `lastSyncedAt` is under 5 minutes old. | `MIN_SYNC_INTERVAL_MS = 5 * 60 * 1000` |
| 4. Fail-fast on `lastError` | If a previous sync left `lastError` set, refuse to retry automatically and return HTTP 401 `GARMIN_RECONNECT_REQUIRED`. The user must disconnect + reconnect, which caps the cost of a broken connection to one failed login attempt. | `rejectSyncPreflight()` (called by `handleGarminSync`) + `getGarminClient()` |
| 5. 429 circuit breakers | On any Garmin error that looks like a 429, trip a breaker for 30 minutes. That means an HTTP status of 429, or, when the error carries no status, a message containing a standalone "429", "too many requests" or "rate limit". A 429 to a login trips the login breaker, which stops only other logins: Garmin may be refusing one account, and that mustn't stop everyone else's sync. A 429 to any other call trips the global breaker, which stops every Garmin call, logins included. While the global one is tripped, `/connect` and `/sync` return HTTP 503 `GARMIN_CIRCUIT_OPEN` for every user. While only the login one is, `/connect` still does, and a `/sync` does only if it has to log in (layer 6). `/status` and `/disconnect` are not gated. `/status` reports the end of a global pause as `syncPausedUntil`, after reading the shared state below, and the web client disables Sync until then. The route-level check reads only the instance's in-process copy. A trip is also written to `server_runtime_cache` (key `garmin:breaker` or `garmin:login-breaker`, expiring with the cooldown), and `withCircuitBreaker()` reads it back before every Garmin call, so a 429 seen by one instance blocks the same calls on all instances. A request that gets past the route-level check anyway (another instance tripped the breaker, it tripped mid-request, or a `/sync` has to log in while only the login one is tripped) is stopped at that per-call check, which throws `GarminCircuitOpenError`. `/connect` and `/sync` answer that with the same 503 and record nothing: Garmin never saw the request, so it is not stored as `lastError`, and the credentials are kept. | `garminCircuitBreaker`, `garminLoginBreaker`, `GLOBAL_429_COOLDOWN_MS`, `withCircuitBreaker()`, `rejectIfCircuitOpen()` |
| 6. Re-mint before re-login | The OAuth1 token lives ~1 year; the OAuth2 token the API takes is short-lived. A fresh OAuth2 is used as-is, and an expired one is re-minted from the stored OAuth1 (`refreshOauth2FromOauth1()` → `HttpClient.refreshOauth2Token()`), with no SSO login. A full email/password login happens only when Garmin rejects the OAuth1 token, or the stored tokens are missing or unparseable. A re-mint that fails for any other reason (a timeout, a 5xx, a 429) answers 502 without recording `lastError`, so the stored credentials survive. If a fresh-looking token unexpectedly 401s on the API call, the error surfaces to the user instead of auto-triggering a new login. Applies to `/sync` only, since `/connect` always logs in fresh. | `getGarminClient()`, `refreshOauth2FromOauth1()` |
| 7. Audit logging | Each login and each activity fetch is logged at `info` level, with the user ID and a `context: "garmin"` tag, before it goes out. Each successful `/connect` and `/sync` is logged the same way when it completes, so bans are traceable. Failed calls are logged at `warn` or `error` under the same tag. | `logger.info({ userId, context: LOG_CTX }, ...)` throughout `server/garmin.ts` |

### Error Translation

`translateGarminError()` converts the library's stringly-typed errors into user-facing messages. Notable mappings:

A structured HTTP status on the error wins; the message is consulted only when there is none, and digit matches are standalone (an activity id containing "429" does not count).

- 429 / "too many requests" / "rate limit" → circuit breaker tripped, surface the 30-minute cooldown message.
- 401 or 403 / "unauthor" / "forbidden" → invalid credentials, suggest disconnect + reconnect.
- "ticket" / "csrf" / "mfa" / "2fa" / "verification" → 2SV is enabled on the Garmin account; library cannot continue.
- Anything else → a generic "Garmin login failed" message that asks the athlete to disconnect and reconnect.

The mappings are checked in that order, so a 429 is never reported as a credentials problem. The response code depends on where the call failed, not on the message:

- A failed login answers `401 GARMIN_AUTH_FAILED`. On `/connect` nothing is stored; on `/sync` the translated message is recorded as `lastError`, which also clears the stored credentials and tokens (`setGarminError()`). The exception is a rate-limited `/sync` login: it answers `502 GARMIN_API_ERROR` with the cooldown message and records nothing, so the next sync after the cooldown can log in again.
- A failed activity fetch answers `502 GARMIN_API_ERROR`. Only a 401 or 403 from Garmin (and not a 429) records `lastError`; a timeout, a 5xx, a 429 or a malformed response leaves the connection usable for the next sync.
- A database error while importing the fetched activities propagates as a `500` and leaves the Garmin connection untouched.

### Token Storage

The `garmin_connections` row stores four encrypted fields. All four are encrypted with `encryptToken()`/`decryptToken()` and share the same AES-256-GCM scheme used for Strava -- see [Encryption at Rest](#encryption-at-rest).

| Column | Purpose |
|---|---|
| `encrypted_email` | The user's Garmin login email, needed to log in again once Garmin rejects the stored OAuth1 token. |
| `encrypted_password` | The user's Garmin password (same reason). |
| `encrypted_oauth1_token` | `JSON.stringify(IOauth1Token)` returned by `client.exportToken()` after login. |
| `encrypted_oauth2_token` | `JSON.stringify(IOauth2Token)` returned by `client.exportToken()` after login. |
| `token_expires_at` | UNIX-seconds-to-Date of `oauth2.expires_at`. When `now + 5 min >= token_expires_at`, the next request re-mints the OAuth2 token from the stored OAuth1 token (no SSO), and stores the new pair. It falls back to a fresh login only when Garmin rejects the OAuth1 token. |
| `last_error` | Plaintext (non-secret) error message. Surfaced to the UI as a "reconnect needed" banner. Cleared on successful sync. |

**Why the password is retained (and the risk that carries).** Garmin has no
public OAuth flow for this, so the integration drives an unofficial login client.
The short-lived OAuth2 token is re-minted from the stored OAuth1 token without a
login, but the OAuth1 token itself expires (~1 year) and has no refresh grant, so
the email and password are kept in order to log in again automatically when
Garmin rejects it. That makes this the one
place in the app where a credential is stored **reversibly** — AES-256-GCM is
encryption, not hashing, so anything holding the ciphertext and `ENCRYPTION_KEY`
recovers the athlete's real Garmin password, not a scoped token.

The 2026-09-19 security audit flagged this as an accepted design risk rather than
a defect. Mitigations in place: credentials are wiped on authentication failure,
the connect route is limited to 5 attempts per 15 minutes, a per-user mutex and a
global 429 breaker bound retry pressure, the request body is Zod-validated, and
no credential field is ever returned to the client (status responses carry only
the connected flag, the display name, the last sync time and the last error
message). Removing the password would mean asking the athlete
to reconnect whenever tokens expire — a product decision about the integration's
behaviour, not a code change, and so left to the repo owner.

A partial unique index on `workout_logs(user_id, garmin_activity_id) WHERE garmin_activity_id IS NOT NULL` guarantees dedupe at the DB layer even under concurrent imports. `createGarminWorkoutLogs()` uses `onConflictDoNothing`, and the route reports the true insert count (`imported`) plus anything swallowed by the partial index as `skipped`.

**Garmin and Strava both connected.** A Garmin watch that auto-uploads to Strava hands the app every session twice, once per sync and under unrelated ids, so each sync now also drops a fresh activity the other provider already imported (`server/services/crossProviderDuplicates.ts`, D16 in [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)). Two recordings count as one only when they start within two minutes of each other, their moving times agree to within the larger of two minutes and 10%, and their sport types are not plainly different (a generic type such as Strava's "Workout" never rules a pair out); a false merge would drop a real session, so anything less certain is imported as before. Strava runs the check before the detail fetch, so a duplicate costs no API read. The dropped activity counts as `skipped`; nothing is written for it, which keeps one recording per row. It is re-checked while later syncs still fetch it (on the Strava side, the 7-day overlap), so removing the other copy within that window lets it import. When Garmin's copy arrived first, the day is not completed from the Strava copy, because Garmin imports are not yet matched to plan days.

---

## Health Connect Integration

**Key files:**

- `server/routes/healthConnect.ts` -- `POST /api/v1/health-connect/sync` ([API Reference](api-reference.md#health-connect-routes))
- `server/services/healthConnectImport.ts` -- the import: what is skipped, what is inserted, what a deletion does
- `server/services/healthConnectMapper.ts` -- a session as a `workout_logs` row and its synthesised set
- `server/storage/healthConnectLogs.ts` -- the insert, the already-imported lookup, and the "untouched import" queries
- `shared/schema/types/native.ts` -- `healthConnectSyncSchema`, the request the app sends

Health Connect is not a service the server can reach: it is a store on the athlete's Android phone. The app reads exercise sessions there, with the heart-rate, distance and active-calorie totals for each session's span, and posts what changed since its last Changes API token. No credential is stored server-side and there is nothing to connect or disconnect in the API; the app side (permissions, the WorkManager schedule, the token handling) is described in the [mobile README](../mobile/README.md#health-connect).

### Source Priority

A Health Connect session carries less than a Strava or Garmin recording (no moving time, no laps) and is often a copy the watch's own app wrote there, so it ranks last: Strava, then Garmin, then Health Connect.

- **Written by a connected provider's app.** A session whose `dataOrigin` is `com.strava` or `com.garmin.android.apps.connectmobile` is skipped while that provider is connected here; its own sync brings the session in with more detail.
- **Already stored.** A session matching a stored Strava or Garmin recording, another Health Connect import, or another session in the same batch is skipped. The test is the cross-provider one described under [Garmin Connect](#garmin-connect-integration): starts within two minutes, durations within the larger of two minutes and 10%, and sports not plainly different. Health Connect records no moving time, so a session's span stands in for it.
- **Arriving later from Strava or Garmin.** When a Strava or Garmin sync brings in a session Health Connect already supplied, the Health Connect import moves to the recycle bin (`supersedeHealthConnectRecordings` in `server/services/crossProviderDuplicates.ts`), so the session counts once. An import the athlete has [taken over](#deletions-and-athlete-edits) stays instead, and the recording is not imported.

### What an Import Looks Like

Each session becomes a standalone `workout_logs` row with `source = 'health_connect'` and its id in `health_connect_id`: the sport as `focus`, a distance-and-duration line as `mainWorkout` (the distance is left out at 100 m or less), pace as `accessory`, the session's title and heart rate in `notes`, and the numeric distance, calories and heart-rate columns filled from the request. Its calendar date is the start instant shifted by the session's own UTC offset, or by the athlete's time zone when the app sent none. The rows and their synthesised exercise sets are written in one transaction, and the partial unique index on `(user_id, health_connect_id)` drops a session a concurrent sync already wrote.

### Deletions and Athlete Edits

- A session id that is already on a live workout, or on one still in the recycle bin, is never imported again, so an import the athlete deleted stays deleted.
- A session deleted in Health Connect moves its import to the recycle bin, where it can be restored for the bin's retention period.
- Both kinds of automatic removal, a deletion in Health Connect and a Strava or Garmin recording superseding the import, leave alone any import the athlete has taken over: one linked to a plan day or given an RPE stays. The Strava or Garmin recording of that session is then the one left out: the sync skips it (`dropRecordingsKeptFromHealthConnect`), so the session still counts once.

---

## Email System (Resend)

**Key files:**

- `server/email.ts` -- Resend client initialization and send functions
- `server/emailTemplates.ts` -- HTML template builders for each email type
- `server/emailScheduler.ts` -- Logic for deciding which emails to send to which users
- `server/routes/email.ts` -- HTTP endpoints for triggering email checks

**Delivery.** Each email's claim is taken before it is built and its job never reruns (the job also sends a push, which a rerun would duplicate), so `sendEmail()` retries the send itself: a failure that may pass (Resend's `rate_limit_exceeded`, `application_error` or `internal_server_error`, a concurrent-request clash, or no response at all) is tried twice more, 2 s and 8 s apart (`EMAIL_SEND_RETRY_DELAYS_MS`); a failure that won't (a bad address, key or quota) ends the send at once. Every attempt carries the same Resend `Idempotency-Key` from `emailIdempotencyKey()`, the email kind plus a hash of the athlete id and their local date, and Resend drops a repeat of a key within 24 hours, so an attempt that was delivered but looked failed cannot arrive twice. Before 2026-11-19 a single failed attempt cost the athlete that window's email (tech debt #39).

**Links.** The only links in an email are ours. Mail apps turn a bare web address into a link, and session text, exercise names and the coach's insights can be written by the AI, an imported plan or a synced app, so `withoutWebAddresses()` (`server/utils/sanitize.ts`) takes addresses out of them: one that names itself (`https://…`, `www.…`, `mailto:…`) becomes `[link removed]`, and any other (`name.com`) gets a space after its dots. The pushes built from the same sessions go through it too. A link the athlete keeps in a session is still there in the app. The athlete's own "Last week you said" line is quoted as typed.

### Environment Variables

| Variable | Required | Description |
|---|---|---|
| `RESEND_API_KEY` | Yes (for email delivery) | API key for the Resend email service. Optional in `server/env.ts`: without it the server boots, logs a warning, and `sendEmail()` returns `false` for every send |
| `RESEND_FROM_EMAIL` | No | Sender address. Defaults to `fitai.coach <Timmy@fitai.coach>` |
| `CRON_SECRET` | Yes (for HTTP trigger) | Shared secret for authenticating the external cron HTTP endpoint |

### Email Types

Each scheduled email goes out at its own **send hour** (0–23 in the athlete's timezone), resolved by `resolveNotifyHour()` in `shared/notifyHours.ts`: the email's per-type override column (`notify_hour_weekly_summary`, `notify_hour_missed_reminder`, `notify_hour_weekly_review_reminder`, `notify_hour_today_session`, `notify_hour_analysis_digest`; null means no override) when set, otherwise the athlete's default **notify hour** (`users.notify_hour`, default 07:00). The weekly review reminder is the exception to that fallback: with no override it goes out at 17:00 (`WEEKLY_REVIEW_SUNDAY_EVENING_HOUR` in `shared/weeklyReview.ts`, the same hour the in-app Timeline prompt opens). The default and the per-email hours are all picked in Settings. The cron ticks hourly and `planEmailJobsForUser()` resolves each athlete's hours and weekday against their `user_timezone`. The MAF test reminder (6, below) has no override column of its own: it goes out at the athlete's default notify hour.

#### 1. Weekly Training Summary

- **Trigger**: Sent on the athlete's local Monday at its send hour
- **Guard**: Claims `user.lastWeeklySummaryAt` before sending (`storage.users.claimWeeklySummary()`, 6-day window). The Monday gate sets the weekly cadence; the claim stops a second send on the same day. The job is not retried, but the send is: see Delivery below
- **Data gathered**: For the previous Monday-to-Sunday week in the athlete's timezone: completed workouts, plan days completed/planned/missed/skipped (rest, excused and let-go days excluded), a completion rate taken from plan days alone (none when no plan day was due), current streak, new PRs (from training only, as the weekly review counts them), total training duration
- **Subject line**: `Your Week in Review: X workout(s) completed`
- **Template**: Full HTML email with stat cards (completed count, total time, and completion rate when plan days were due), a progress bar for the same case, the streak and new-PR cards when there are any, and a CTA into `/review?week=<weekStart>`. The push that rides along opens the same link

#### 2. Missed Workout Reminder

- **Trigger**: Sent daily at its send hour, when yesterday (in the athlete's timezone) has a missed session
- **Guard**: Claims `user.lastMissedReminderAt` (`storage.users.claimMissedReminder()`, 20-hour window) only when there is something to send, so a day with nothing missed does not use the slot
- **Data gathered**: Plan days from yesterday that have "missed" status (`storage.analytics.getMissedWorkoutsForDate()`), leaving out a date inside a declared absence, sessions the athlete let go, optional sessions and rest days
- **Subject line**: `X missed workout(s) — get back on track`
- **Template**: HTML email listing each missed workout with focus area, description (truncated to 120 chars), date, and plan name. Includes a CTA to the timeline.

#### 3. Weekly Review Reminder

- **Trigger**: Sunday at its send hour — 17:00 local unless the athlete has given it an hour of its own (it never falls back to the default notify hour) — for athletes with `emailWeeklyReviewReminder` on
- **Guard**: Skipped — without burning the claim — when a `weekly_reviews` row already exists for the closing week (the review page writes that row), otherwise claims `user.lastWeeklyReviewReminderAt` (6-day window)
- **Data gathered**: `buildWeeklyReview()` for the in-progress week: sessions logged vs `weeklyGoal`, plan days done of planned, missed count, total time, average RPE, named PRs, and last week's intent
- **Subject line**: `Your week is wrapping up — N session(s) so far`
- **Template**: Stat cards for the week so far, the PRs, "Last week you said: …", and a CTA into `/review?week=<weekStart>`. A push with the same deep link rides along.

#### 4. Session Brief

- **Trigger**: Daily at its send hour, for athletes with `emailTodaySession` on, when a session is still `planned` on the target date. A send hour from 12:00 onward (`BRIEF_TOMORROW_FROM_HOUR`) briefs **tomorrow** instead of today.
- **Guard**: Claims `user.lastTodaySessionAt` (20-hour window) only when there is something to send; rest-like days (`isRestLikePlanDay` in `shared/planDayKind.ts`), days inside a declared absence, and retired plans send nothing
- **Data gathered**: `storage.analytics.getPlannedSessionsForDate()` — focus, expected duration/RPE, planned time of day, the prescription text, plan name
- **Subject line**: `Today: <focus>` / `Tomorrow: <focus>` (or `Today: N sessions`)
- **Template**: One card per session and a CTA that deep-links to `/?workout=<planDayId>` for a single session (the timeline root for several). The push mirrors the missed-workout push.

#### 5. Analysis Digest

- **Trigger**: Daily at its send hour, for athletes with `emailAnalysisDigest` on, when a stored `analytics_results` row (`race_prediction` or `coach_insights`) is newer than `user.lastAnalysisDigestAt`
- **Guard**: Claims `user.lastAnalysisDigestAt` (6-day window) — so at most about one digest a week however often the analyses refresh. **Never spends AI budget**: it reads stored rows only, so an athlete who has not opened those surfaces has no rows and gets no email. Malformed rows are ignored rather than treated as new.
- **Data gathered**: Predicted finish time, confidence, cohort percentile and race readiness from the stored prediction; the coach's Markdown rendered through `server/utils/markdownToEmailHtml.ts` (escaped first; headings, bold, lists and paragraphs only, without web addresses)
- **Subject line**: `Your training analysis: predicted finish H:MM:SS` (or `Your coach insights are ready`)
- **Template**: Headline card, readiness note, the rendered insights, and a CTA to `/analytics`.

#### 6. MAF Test Reminder

- **Trigger**: One-shot, for athletes on the MAF training style (`training_style_id = 'maf_method'`) once `users.maf_baseline_test_scheduled_at` has passed — the Settings form sets it seven days out when the athlete switches to that style. The hourly scan finds these athletes with its own query (`storage.users.getUsersWithDueMafBaselineTest()`) rather than through `planEmailJobsForUser()`, so the reminder has no per-type toggle and no send hour of its own. It is enqueued on the first tick at the athlete's default notify hour after the schedule comes due (`isMafReminderHour()`), not the moment it comes due.
- **Guard**: `storage.users.claimMafBaselineTest()` clears the schedule in one conditional UPDATE, and only the job that wins that claim sends. The job is not retried; the send is retried as for every email (see Delivery below).
- **Data gathered**: None beyond the athlete's name
- **Subject line**: `Time for your MAF test`
- **Template**: How to run the test (a fixed distance or time at or just under the MAF heart-rate ceiling) and a CTA to `/log`. The email needs only an address and the master toggle; the push that accompanies it (same `/log` link) goes out even when email is off.

### User Opt-In

Emails are only sent to users who meet all of these conditions:

1. `user.email` is set (non-null)
2. `user.emailNotifications` (the master toggle) is `true`
3. The per-type toggle for the specific email is `true`:
   - Weekly summary: `user.emailWeeklySummary` (default `false`)
   - Missed workout reminder: `user.emailMissedReminder` (default `false`)
   - Weekly review reminder: `user.emailWeeklyReviewReminder` (default `false`)
   - Session brief: `user.emailTodaySession` (default `false`)
   - Analysis digest: `user.emailAnalysisDigest` (default `false`)

The MAF test reminder is the exception to condition 3: it has no per-type
toggle, so conditions 1 and 2 are enough.

All six email toggles default to `false`, and legacy nullable values are
serialized as `false` by the preferences API. Users must explicitly opt in
from `/settings`; the per-type switches are nested under the master toggle
and are disabled (grayed out) when the master is off, below the **Default
send time** picker (`notifyHour`). Each enabled email also shows its own
**Send at** picker, whose "Default" option clears that email's override.
Every email footer links to the settings page and carries a login-free
**Unsubscribe** link (below).

### One-Click Unsubscribe

Every athlete email carries `List-Unsubscribe: <url>` and
`List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers (RFC 2369 /
RFC 8058 — what Gmail and Yahoo require of bulk senders) plus the same URL in
its footer. The URL is `/api/v1/emails/unsubscribe?token=…`, where the token is
the athlete's id and an HMAC over it (`<base64url(userId)>.<hex HMAC-SHA256>`),
keyed by a value derived from `ENCRYPTION_KEY` (from `ENCRYPTION_KEY_V2` once
that is set) under a fixed label (`server/emailUnsubscribeToken.ts`), so no
extra secret is configured and a forged link cannot turn someone else's email
off. Tokens do not expire; after an `ENCRYPTION_KEY_V2` rotation, links signed
with the old key keep verifying until that key is dropped.

`server/routes/emailUnsubscribe.ts` mounts **ahead of the CSRF guard** (like
the Strava webhook) because mail clients POST with neither cookie nor token:

- `GET` only renders a confirm page with a form — link-scanning mail security
  products prefetch every URL in an email, so a GET that unsubscribed would opt
  athletes out silently. An invalid token gets a 400 page pointing at Settings.
- `POST` flips the master `email_notifications` off (per-type choices are kept
  so re-enabling restores them) and answers 200, for both the RFC 8058 one-click
  POST and the confirm page's form.

### Email Sending Pipeline

For an end-to-end diagram covering the cron tick → pg-boss enqueue → per-user worker → Resend send flow (including the scoped-retry invariant and startup catch-up), see [architecture.md § 7 — Cron → Notification Pipeline](architecture.md#7-cron--notification-pipeline).

The `sendEmail()` function in `server/email.ts`:

1. Instantiates a `Resend` client with the API key
2. Calls `client.emails.send()` with from, to, subject, HTML body and any custom headers
3. Returns `true` on success, `false` on error (errors are logged but not thrown)

The per-type wrappers go through `sendEmailToUser()`, which attaches the
`List-Unsubscribe` headers for that athlete; templates render the matching
footer via `renderEmailFooter()` in `server/emailTemplates.ts`.

### Cron Enqueue

`runEmailCronJob()` in `server/emailScheduler.ts` does **not** send email directly — it enqueues one pg-boss job per user per email type, and the per-user worker performs the actual send:

1. Runs three queries concurrently: `storage.plans.markMissedPlanDays()` marks past planned days as missed in each timezone whose local date has changed since this instance last swept it (in practice the first tick after each local midnight; PF16), `storage.users.getUsersWithEmailNotifications()` fetches all users with `emailNotifications` enabled, and `storage.users.getUsersWithDueMafBaselineTest(now)` fetches MAF athletes whose baseline test is due
2. For each email user, `planEmailJobsForUser(user, now)` decides which jobs this tick owes them from their local hour and weekday: `send-weekly-summary` (local Monday only), `send-missed-reminder`, `send-today-session`, `send-analysis-digest` and `send-weekly-review-reminder` (local Sunday only), each when the local hour equals that email's send hour (`resolveNotifyHour()`) and its per-type toggle is on. On a day a spring-forward gap removes that hour (02:00 on the US March Sunday), it falls due on the first tick after the gap instead (`isLocalHourDue()` in `server/timezone.ts`), still once per day. An athlete whose stored timezone is unusable is logged and skipped rather than aborting the scan.
3. For each due MAF athlete whose local hour is their default notify hour (`isMafReminderHour()`), one `send-maf-test-reminder` job. A due reminder is rescanned every tick until it is claimed, so the gate only delays it to that hour. This is a separate scan because those athletes may be push-only and so missing from the email-notifications set.
4. Every `sendJobNoRetry()` enqueue is `await`-ed via `Promise.allSettled` so the returned counts reflect what actually committed to the queue
5. Returns a summary: users checked, jobs enqueued, and detail strings

The pg-boss workers then call the matching `process*()` function (`processWeeklySummary`, `processMissedWorkoutReminder`, `processWeeklyReviewReminder`, `processTodaySessionBrief`, `processAnalysisDigest`), which re-fetch the user, re-check the toggles and the claim ledger, and call the send wrapper. `processMafTestReminder` instead re-checks the training style and takes the one-shot schedule claim. `checkAndSendEmailsForUser()` is the synchronous equivalent used by the per-user `POST /api/v1/emails/check` route; it covers the weekly summary and missed reminder only.

### HTTP Endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/api/v1/emails/check` | User auth | Trigger email check for the authenticated user (rate-limited to 5 per minute) |
| GET | `/api/v1/cron/emails` | `x-cron-secret` header | External cron trigger for the full email pipeline. Secret is verified with timing-safe comparison; `401` when it is missing, wrong, or `CRON_SECRET` is unset. Rate-limited to 10 per minute. |
| GET | `/api/v1/emails/unsubscribe?token=…` | Signed token | Confirm page for the footer/header unsubscribe link. Side-effect free. |
| POST | `/api/v1/emails/unsubscribe?token=…` | Signed token | Turns the master email toggle off (RFC 8058 one-click, and the confirm page's form). Mounted ahead of the CSRF guard. |

The external cron endpoint (`/api/v1/cron/emails`) allows platforms like Railway or external cron services to trigger the email scan via HTTP, as an alternative to the internal node-cron scheduler. Because the scan gates per athlete on their local hour, an external scheduler must call it **hourly** (a once-a-day call would only ever reach the athletes whose send hours happen to match).

### Encryption at Rest

Strava and Garmin tokens are encrypted at rest using AES-256-GCM (`server/crypto.ts`):

- **Algorithm**: AES-256-GCM with random 12-byte IV per encryption
- **Key**: 32-byte key from `ENCRYPTION_KEY` env var. Accepts a 64-char hex string, or any other string (SHA-256 hashed to 32 bytes as fallback).
- **Format**: Stored as `${version}:${iv}:${authTag}:${encryptedText}` (all hex-encoded), with version `v1`, or `v2` for data written while `ENCRYPTION_KEY_V2` is set. The legacy 3-part `${iv}:${authTag}:${encryptedText}` format is still accepted on read.
- **No plaintext fallback**: A stored value matching neither format throws `Malformed encrypted data`. The unencrypted-legacy passthrough has been removed.
- **Lazy key loading**: The key is derived on first use and cached, not at boot, so startup performs no crypto work. `ENCRYPTION_KEY` itself is still mandatory: `server/env.ts` refuses to boot without it (minimum 32 characters).
- **Failure mode**: Decryption failures throw (strict) -- never return corrupted data. The auth tag must be exactly 16 bytes.

---

## Web Push Notifications

**Key files:**

- `server/pushNotifications.ts` -- VAPID setup (`web-push` library), `isWebPushEnabled()` / `isNativePushEnabled()` / `isPushEnabled()` and `sendPushToUser()`
- `server/fcm.ts` -- Native app push through FCM HTTP v1 (service-account token exchange, message shape, stale-token rules)
- `server/routes/push.ts` -- VAPID-key, subscribe, unsubscribe, device register/unregister and test endpoints
- `server/storage/push.ts` -- `push_subscriptions` and `device_push_tokens` rows and their per-user caps
- `client/src/hooks/usePushNotifications.ts` -- The browser subscription flow behind the Settings toggle

Web Push is the second delivery channel next to email. It needs `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_EMAIL` (see [Environment Variable Reference → Web Push (VAPID)](env-reference.md#web-push-vapid)); `isWebPushEnabled()` requires all three, and without them no browser push is sent and `GET /api/v1/push/vapid-key` returns `404 PUSH_NOT_CONFIGURED`. `isPushEnabled()` is true when either channel is configured, web push or the native app's FCM (`isNativePushEnabled()`), so `sendPushToUser()` is a no-op only when both are off.

- **Who sends**: each of the six email jobs in `server/emailScheduler.ts` also sends a push once it has claimed its send, fire-and-forget, with a `url` deep link (the payload is `{ title, body, url }`, plus an optional `category`). Only the MAF test reminder pushes when the athlete's email is off. The hourly `nutritionReminders` cron (`server/services/nutrition/reminders.ts`) sends the push-only post-workout refuel and 20:00-local logging reminders, and skips its scan entirely when push is not configured. `POST /api/v1/push/test` sends a test notification to the caller's devices.
- **Subscriptions**: `POST /api/v1/push/subscribe` accepts only an `https://` endpoint that does not point at a local or private address and whose host belongs to a known browser push service (`isAllowedPushEndpoint`: `fcm.googleapis.com`, `*.push.services.mozilla.com`, `*.push.apple.com`, `*.notify.windows.com`, matched exactly or on a dot boundary). The host in the raw endpoint string must also be a plain hostname (letters, digits, dots and hyphens; no port, userinfo, `%` escapes or `;`), because web-push connects to the host its legacy `url.parse()` reads. That parser ends the host at a `%` or `;`, so `https://127.0.0.1%2eweb.push.apple.com/p` would pass a `new URL()` check yet send to 127.0.0.1. An athlete keeps at most 10 subscriptions (`MAX_PUSH_SUBSCRIPTIONS_PER_USER`); registering an eleventh evicts the oldest rather than refusing the new one.
- **Native app push (FCM)**: the mobile app registers its FCM token with `POST /api/v1/push/devices` (rows in `device_push_tokens`, one per install, capped at 10, moved to whoever registers a shared phone). It needs `FCM_SERVICE_ACCOUNT_JSON`, and the route answers `404 PUSH_NOT_CONFIGURED` without it; `server/fcm.ts` signs a short JWT with the service account's key, trades it at Google's token endpoint (a constant, not the key file's `token_uri`) for an hour-long access token it caches, and posts each message to `fcm.googleapis.com/v1/projects/<project>/messages:send` with the same 10-second timeout. FCM reaches iOS through APNs once an APNs key is uploaded to the Firebase project. A payload's optional `category` (`training`, `coach`, `nutrition`) picks the Android notification channel and rides in `data` with the `url`. A token FCM answers `UNREGISTERED`, or rejects as a malformed `message.token`, is deleted; `SENDER_ID_MISMATCH` and bare 403/404s are logged, not pruned, because a wrong Firebase project in config would return them for every token.
- **Sending**: `sendPushToUser()` sends to all of the athlete's browser subscriptions and app installs in parallel, over whichever channels are configured, and returns how many succeeded. A stored endpoint outside the push-service allowlist (a row saved before subscribe enforced it) is deleted without sending. Each remaining endpoint's host is re-resolved just before the send (`assertResolvedHostIsPublic`); a subscription that now resolves to a private address, or that the push service answers with 404 or 410, is deleted. Each send has a 10-second socket timeout (`PUSH_SEND_TIMEOUT_MS`), so a push service that stops answering cannot hang the nutrition-reminder cron while it holds its advisory lock.

---

## Job Queue (pg-boss)

**Key file:** `server/queue.ts`

### Overview

The application uses [pg-boss](https://github.com/timgit/pg-boss), a PostgreSQL-backed job queue, for durable background processing. pg-boss stores jobs in dedicated PostgreSQL tables, providing persistence, retries, and distributed-safe job claiming.

### Initialization

```
export const queue = new PgBoss(buildQueueConnectionString(env.DATABASE_URL));
```

`buildQueueConnectionString()` adds `-c statement_timeout=<PGBOSS_STATEMENT_TIMEOUT_MS>` (45 minutes) to the URL's libpq `options` parameter. pg-boss opens its own pool, so the request pool's statement timeout does not apply to it.

The queue is started via `startQueue()`, which:

1. Calls `queue.start()` to initialize pg-boss tables and begin polling (wrapped in a 30s timeout that calls `queue.stop()` on failure to avoid leaking the connection pool)
2. Creates the ten named queues: `auto-coach`, `embed-coaching-material`, `send-weekly-summary`, `send-missed-reminder`, `send-maf-test-reminder`, `send-weekly-review-reminder`, `send-today-session`, `send-analysis-digest`, `plan-generation`, `recompute-analytics`. An eleventh, `strava-sync`, is created by `registerStravaAutoSyncWorker()`, and a twelfth, `session-streams`, by `registerSessionStreamWorker()`; `server/index.ts` calls both right after `startQueue()` — the workers import the Strava engine in `server/strava.ts`, which must stay out of `server/queue.ts`'s import graph.
3. Registers a worker function for each queue

Errors on the queue emit to a global error handler that logs via the application logger.

### Job Types

#### `auto-coach`

- **Purpose**: Triggers the AI auto-coaching pipeline for a user
- **Payload**: `{ userId: string, trigger: AutoCoachTrigger }` — enqueued through `server/services/autoCoachQueue.ts`. The `trigger` records why the pass was queued (see [What Triggers A Pass](ai-coach-auto-regulation-flow.md#what-triggers-a-pass)) and is log-only; the worker reads just `userId`.
- **Worker**: Calls `triggerAutoCoach(userId)` from `server/services/coachService.ts`
- **Enqueued via**: `enqueueAutoCoach()` → `queue.sendDebounced()` with `DEFAULT_JOB_OPTIONS`, `singletonKey: auto-coach:<userId>` and a 60-second window (`AUTO_COACH_DEBOUNCE_SECONDS`), so a burst of edits collapses to one pass per athlete per window plus one follow-up. `enqueueAutoCoachInBackground()` is the fire-and-forget variant that logs a failed enqueue.
- **On failure**: The error is re-thrown so pg-boss handles retries automatically

#### `embed-coaching-material`

- **Purpose**: Generates vector embeddings for user-uploaded coaching materials (used by the RAG pipeline)
- **Payload**: `{ materialId: string, userId: string }`
- **Worker**: Fetches the material from storage, then calls `embedCoachingMaterial()` from `server/services/ragService.ts`. The athlete's AI consent (`users.ai_coach_enabled`) and AI budget are re-checked first, and the job is skipped when consent is off or the budget has run out. A budget that can't be read fails the job, so pg-boss retries it.
- **Enqueued via**: `sendJob()` from `server/routes/coaching.ts`, not awaited; a failed enqueue is logged.
- **On failure**: If the material is not found, the job is skipped with a warning. Other errors are re-thrown for pg-boss retry handling.
- **Batch behavior**: Jobs are processed via `Promise.allSettled`. If any jobs in the batch fail, a summary error is thrown.

#### `send-weekly-summary`

- **Purpose**: Sends one user's weekly training summary email
- **Payload**: `{ userId: string }`
- **Worker**: Resolves the user, then calls `processWeeklySummary()` from `server/emailScheduler.ts`
- **Enqueued via**: `sendJobNoRetry()` — email sending is not safely replayable, so `retryLimit: 0` (see [Scoped Retries](#scoped-retries-idempotent-vs-side-effectful-jobs)). The `lastWeeklySummaryAt` claim, taken before the send, prevents duplicates.

#### `send-missed-reminder`

- **Purpose**: Sends one user's missed-workout reminder email
- **Payload**: `{ userId: string }`
- **Worker**: Resolves the user, then calls `processMissedWorkoutReminder()` from `server/emailScheduler.ts`
- **Enqueued via**: `sendJobNoRetry()` — `retryLimit: 0` for the same reason. The `lastMissedReminderAt` claim, taken before the send, prevents duplicates.

#### `send-maf-test-reminder`

- **Purpose**: Sends one user's MAF baseline-test reminder email (MAF training style only)
- **Payload**: `{ userId: string }`
- **Worker**: Resolves the user, then calls `processMafTestReminder()` from `server/emailScheduler.ts`
- **Enqueued via**: `sendJobNoRetry()` — `retryLimit: 0` like the other email jobs; the one-shot claim that clears `maf_baseline_test_scheduled_at` prevents duplicates.

#### `send-weekly-review-reminder`

- **Purpose**: Sends one user's Sunday weekly review reminder (17:00 local unless the athlete picked another hour)
- **Payload**: `{ userId: string }`
- **Worker**: Resolves the user, then calls `processWeeklyReviewReminder()` from `server/emailScheduler.ts`
- **Enqueued via**: `sendJobNoRetry()` — `retryLimit: 0`; the `lastWeeklyReviewReminderAt` claim prevents duplicates, and an existing `weekly_reviews` row for the week skips the send entirely.

#### `send-today-session`

- **Purpose**: Sends one user's session brief for today (or tomorrow, when the brief's send hour is 12:00 or later)
- **Payload**: `{ userId: string }`
- **Worker**: Resolves the user, then calls `processTodaySessionBrief()` from `server/emailScheduler.ts`
- **Enqueued via**: `sendJobNoRetry()` — `retryLimit: 0`; the `lastTodaySessionAt` claim prevents duplicates and is only taken when a session is actually planned.

#### `send-analysis-digest`

- **Purpose**: Sends one user's digest of the stored race prediction and coach insights — reads `analytics_results` only, never triggers a recompute
- **Payload**: `{ userId: string }`
- **Worker**: Resolves the user, then calls `processAnalysisDigest()` from `server/emailScheduler.ts`
- **Enqueued via**: `sendJobNoRetry()` — `retryLimit: 0`; the `lastAnalysisDigestAt` claim (6-day window) caps the digest at about one a week.

#### `plan-generation`

- **Purpose**: Runs an AI training-plan generation in the background so the request returns immediately
- **Payload**: `{ planId: string, userId: string, input: GeneratePlanInput }`
- **Worker**: Re-checks the athlete's AI consent and, when it is off, marks the plan `failed` with `PLAN_GENERATION_CONSENT_OFF_MESSAGE` instead of generating. Otherwise calls `executePlanGeneration(planId, input, userId, signal)`; the in-flight plan row is reconciled if the job fails, and a new generation is rejected while one is already running for the user (see [API Reference — `POST /api/v1/plans/generate`](api-reference.md))
- **Enqueued via**: `sendJobNoRetry()` from `POST /api/v1/plans/generate` — `retryLimit: 0`, so a failed generation is not replayed. `executePlanGeneration()` marks the plan `failed` when it throws, and a plan left in `pending`/`generating` by a crashed or interrupted worker is failed once its generation started more than an hour ago (`storage.plans.failStalePlanGenerations()`, `STALE_PLAN_GENERATION_THRESHOLD_MS`), at boot (see [Startup Maintenance](#startup-maintenance)) and by the `stalePlanGenerations` cron every 10 minutes, since the boot that follows a deploy finds an interrupted generation only minutes old. If the enqueue itself fails, the route marks the new stub `failed` before returning the error, so it never holds the in-flight slot.

#### `recompute-analytics`

- **Purpose**: Refreshes one of a user's **stored** analyses (the durable `analytics_results` row for Coach Insights, Race Prediction, the Overview analysis or Nutrition insights) when new activity was logged after it was generated, so the next open paints a fresh result. Enqueued by the `analyticsRecompute` cron at each user's local midnight (see [Cron Scheduling](#cron-scheduling-node-cron)), and for `coach_insights` right after a training-style switch (`enqueueTrainingStyleRecompute()`).
- **Payload**: `{ userId: string, feature: "coach_insights" | "race_prediction" | "nutrition_insights" | "overview_analysis", localDate: string, trigger?: "training_style_change" }`
- **Worker**: `processRecomputeAnalyticsJob()`. Performs an atomic once-per-day claim via `storage.analyticsResults.markRecomputedOn(userId, feature, localDate)` (skips silently if already claimed today or the row was deleted), then regenerates through `dispatchRecomputeAnalytics()` (`server/services/recomputeAnalyticsDispatch.ts`): `regenerateAndStoreRacePrediction()` for `race_prediction` (always refreshes — deterministic fallback when AI is unavailable), and `generateCoachInsightsIfAllowed()`, `generateOverviewAnalysisIfAllowed()` or `generateNutritionInsightsIfAllowed()` for the other three (each self-gates, on AI consent and budget for Coach Insights, and leaves the previous result intact when skipped). A regeneration that throws releases the day's claim (`releaseRecomputedOn()`) before the error is re-thrown, so pg-boss's retry can take it again. A `training_style_change` job skips the claim and leaves `recomputedOn` alone, so it and the midnight run do not block each other.
- **Enqueued via**: The midnight scan uses `queue.send()` with `DEFAULT_JOB_OPTIONS` plus `singletonKey: recompute:<feature>:<userId>` and `singletonSeconds: 3600`, which coalesces duplicate enqueues for the same user+feature within the hour. Combined with the per-day claim, this makes the job safely idempotent. The style-switch refresh uses `queue.sendDebounced()` with `singletonKey: recompute-style:<feature>:<userId>` and a 60-second window. See [API Reference — Coach Insights / Race Prediction](api-reference.md) for the stored-first read endpoints this keeps warm.

#### `strava-sync`

- **Purpose**: One incremental Strava sync for one athlete, in the background — the automatic-sync counterpart of `POST /api/v1/strava/sync`, running the same `syncStravaForUser()` engine (see [Strava → Automatic Sync](#automatic-sync)).
- **Payload**: `{ userId: string, trigger: "webhook" | "poll" | "connect" }`
- **Worker**: `registerStravaAutoSyncWorker()` in `server/services/stravaAutoSync.ts`. Calls `runStravaSyncJob()`, which skips during the shared 429 cooldown, runs the engine, and absorbs Strava-side outcomes (`rate_limited` starts the cooldown; `reauth_required`, `not_connected` and `transient` are logged and left for the next polling scan) rather than failing the job.
- **Enqueued via**: `enqueueStravaSync()` → `queue.sendDebounced()` with `DEFAULT_JOB_OPTIONS`, `singletonKey: strava-sync:<userId>` and a 60-second window (`singletonNextSlot` on), so bursts collapse to one job per athlete per window plus one follow-up. Retries apply only to unexpected errors (DB failures); the engine's dedup and reconciler make a replay safe.

#### `session-streams`

- **Purpose**: Fetch and store the HR/pace streams session grading reads, for one athlete's pending graded runs (see [Strava → Session Streams](#session-streams-session-grading)).
- **Payload**: `{ userId: string, trigger: "sync" | "link" | "assign" | "scan" | "read" }`
- **Worker**: `registerSessionStreamWorker()` in `server/services/sessionStreamSync.ts`. `runSessionStreamJob()` skips under the kill switch, during the shared 429 cooldown, or once the read budget is spent; lists the athlete's pending runs (`storage.sessionStreams.listPendingForUser()`), marks runs we don't grade `skipped` without a read, and fetches up to 5 streams. Strava-side outcomes become row statuses (`ok`, `no_heartrate`, `unavailable`, `failed`); a `429` arms the cooldown and a `401/403` tombstones the connection. Only unexpected (DB) errors fail the job.
- **Enqueued via**: `enqueueSessionStreams()` (`server/services/sessionStreamQueue.ts`) → `queue.sendDebounced()` with `DEFAULT_JOB_OPTIONS`, `singletonKey: session-streams:<userId>` and a 60-second window. The job reads what is pending from the database, so a duplicate is harmless. Account erasure purges pending jobs (`userId` is top-level).

### Job Processing Pattern

Every worker receives an array of `Job[]` objects and processes them concurrently via the shared `runBatch()` helper, which uses a bounded `p-limit` pool (`IN_BATCH_CONCURRENCY = 2`) and `Promise.allSettled` semantics so a single poison job does not discard the whole batch. Failed jobs still aggregate into a thrown summary error so pg-boss sees the batch as failed. pg-boss fails, and retries, the whole batch when the handler throws; that re-runs nothing that succeeded only because every `queue.work()` call here uses pg-boss's default batch size of 1, so a batch is one job. After each job, whatever its outcome, `runBatch()` drops the coach chat's cached training context for the job's athlete (`invalidateTrainingContext()`). Each job is additionally wrapped in a 50-minute wall-clock timeout (`JOB_TIMEOUT_MS`) that aborts the job — deliberately 10 minutes below the 60-minute job expiry (`expireInSeconds: 3600`) so an orphaned upstream call can tear down before pg-boss treats the job as re-dispatchable. pg-boss 12 reads `expireInSeconds` only; the options are typed `satisfies SendOptions`, so a misspelt key (the earlier `expireInMinutes`, which left every job on the 15-minute default) fails to compile.

### Scoped Retries (Idempotent vs. Side-Effectful Jobs)

`server/queue.ts` exposes two enqueue helpers with different retry policies. **Use the matching helper for your handler's idempotency guarantees** -- this is the project's contract for what "safe to retry" means:

| Helper | Retries | Use for |
|---|---|---|
| `sendJob(name, data)` | `retryLimit: 3`, `retryBackoff: true`, `expireInSeconds: 3600` (`DEFAULT_JOB_OPTIONS`) | Handlers that are safe to invoke multiple times for the same payload: pure DB reads/writes keyed by an ID, operations protected by DB-level uniqueness, embedding generation. |
| `sendJobNoRetry(name, data)` | `retryLimit: 0`, `expireInSeconds: 3600` (`NO_RETRY_JOB_OPTIONS`) | Handlers with side effects that cannot be safely replayed. Used by the six email queues and `plan-generation`. Each email job claims its send ledger before the external send (see [Email Types](#email-types)), so a send that fails after the claim is forgone rather than retried. |

### Queue Enqueue Reliability

Enqueues whose result is reported are `await`-ed, so a count is only reported once the jobs have been committed: the email scan (`Promise.allSettled` over every `sendJobNoRetry()`), the Strava and session-stream scans, the analytics recompute scan, and `POST /api/v1/plans/generate`. This prevents mismatches between reported and actual enqueue counts (e.g., email scheduler reporting "2 emails queued" when the jobs haven't been committed yet).

Best-effort enqueues are deliberately not awaited and only log a failure, because the write they follow has already committed: `embed-coaching-material` from `server/routes/coaching.ts`, `enqueueAutoCoachInBackground()`, and the session-stream enqueue at the end of a Strava sync.

---

## Cron Scheduling (node-cron)

**Key file:** `server/cron.ts`

### Overview

The application uses [node-cron](https://github.com/node-cron/node-cron) for in-process scheduled task execution. There are **eighteen recurring** scheduled jobs (the hourly email scan plus seventeen maintenance/telemetry/sync jobs), a one-shot **startup email catch-up** scan 30 seconds after every boot, and a one-shot Strava webhook subscription check on the same delay. Cron is safe for multi-replica production because each job body is wrapped in a PostgreSQL advisory lock (`runCronJobWithLock()`, keyed via `CRON_LOCK_KEYS` in `server/advisoryLockKeys.ts`), so duplicate schedulers skip work when more than one app instance is running. Route rate limits and short-lived auth/AI/RAG caches are also backed by Postgres shared state.

### Registered Cron Jobs

#### Email Scheduler

- **Schedule**: `0 * * * *` (every hour, on the hour)
- **Timezone**: `Etc/UTC`
- **Action**: Calls `runEmailCronJob(storage)`, which plans jobs per athlete against their own wall clock: each email at its own send hour (the per-email override, else `notify_hour`; the weekly review reminder falls back to 17:00 instead), with the weekly summary only on the local Monday and the weekly review reminder only on the local Sunday, plus a `send-maf-test-reminder` job, at their default notify hour, for every MAF athlete whose baseline test has come due. See [Email System → Email Types](#email-types).
- **Late ticks**: The task is scheduled with `missedExecutionTolerance` of 10 minutes (`EMAIL_TICK_MISSED_TOLERANCE_MS`), so a tick that fires up to ten minutes late after an event-loop stall still runs. No other job sets it.
- **Idempotency**: Each email has a claim ledger on `users` (`last_weekly_summary_at`, `last_missed_reminder_at`, `last_weekly_review_reminder_at`, `last_today_session_at`, `last_analysis_digest_at`) that prevents duplicate sends even if the scan runs several times in an hour; the MAF test reminder's claim clears `maf_baseline_test_scheduled_at` instead
- **Advisory lock**: `emailScheduler` (the numeric key is the one the old `dailyEmail` lock used, so mixed-version replicas still contend on it)

#### Maintenance and Telemetry

| Job | Schedule | Advisory lock |
|---|---|---|
| Idempotency cleanup | `30 3 * * *` UTC | `idempotencyCleanup` |
| AI usage cleanup | `0 4 * * *` UTC | `aiUsageCleanup` |
| Shared runtime state cleanup | `15 4 * * *` UTC | `sharedRuntimeCleanup` |
| Stale auto-coach recovery | `*/10 * * * *` UTC | `staleAutoCoaching` |
| pg-boss queue-depth telemetry | `*/5 * * * *` UTC | `queueDepthTelemetry` |
| Structured exercise health rollup | `10 2 * * *` UTC | `structuredExerciseRollup` |
| Analytics recompute | `5 * * * *` UTC (hourly; fires per-user at local midnight) | `analyticsRecompute` |
| Food embedding backfill | `*/30 * * * *` UTC (every 30 min; only when `NUTRITION_SEMANTIC_ENABLED=true` and AI is configured; skips a batch once `AI_GLOBAL_DAILY_LIMIT_CENTS` is reached) | `nutritionEmbeddingBackfill` |
| RAG chunk prune | `50 3 * * *` UTC | `ragChunkPrune` |
| Account erasure sweep | `35 * * * *` UTC (hourly) | `accountErasureSweep` |
| Nutrition push reminders | `25 * * * *` UTC (hourly; per-user refuel window + 20:00 local logging nudge; only when `NUTRITION_ENABLED=true`) | `nutritionReminders` |
| Strava auto-sync polling scan | `7,22,37,52 * * * *` UTC (every 15 minutes) | `stravaAutoSync` |
| Strava webhook subscription check | `20 */6 * * *` UTC (six-hourly, plus 30 s after boot) | `stravaWebhookEnsure` |
| Session-stream backfill | `11,26,41,56 * * * *` UTC (every 15 minutes, offset from the auto-sync scan) | `sessionStreamBackfill` |
| Recycle bin purge | `45 3 * * *` UTC (drops `recycle_bin_items` past their 90-day expiry; see [database.md](database.md#recycle_bin_items)) | `recycleBinPurge` |
| Plan-day move prune | `55 3 * * *` UTC (drops `plan_day_moves` older than 30 days, past the coach's two-week record; see [database.md](database.md#plan_day_moves)) | `planDayMovePrune` |
| Stale plan-generation sweep | `3,13,23,33,43,53 * * * *` UTC (every 10 minutes; fails plans still `pending`/`generating` an hour after their generation started, see [plan-generation](#plan-generation)) | `stalePlanGenerations` |

#### Analytics Recompute Scan

- **Schedule**: `5 * * * *` (hourly at :05) in `Etc/UTC`
- **Action**: Calls `runAnalyticsRecomputeScan(storage, now)` (`server/services/analyticsRecomputeScheduler.ts`). The scan ticks every hour but gates per user on their **local** hour being `0` (using `isLocalHourDue()` in `server/timezone.ts`), mirroring the email scheduler's per-timezone approach, so each user is processed once around their local midnight. Where the clocks spring forward at midnight (Santiago, Beirut, Havana), hour 0 does not exist that day and the user is processed at 01:00 instead.
- **Scope**: Only users who already have a stored `analytics_results` row for the feature (Coach Insights, Race Prediction, the Overview analysis or Nutrition insights) **and** whose stored result is stale against that feature's own history: the latest date no longer equals `last_workout_date_at_generation`, or the entry count no longer matches `entry_count_at_generation` (catches a change, like a same-day second session, that leaves the date untouched). The history is training logs for `race_prediction` and `overview_analysis`, every workout log for `coach_insights`, and food-log entries for `nutrition_insights` (`anchorKindFor()`). A row already stamped `recomputed_on` for the local date is skipped. AI is therefore never spent for users who never used the feature.
- **Effect**: Enqueues a [`recompute-analytics`](#job-types) job per stale (user, feature). The job's atomic per-day claim plus the queue `singletonKey` prevent duplicate recomputes (e.g. from a DST-doubled local hour or at-least-once delivery).
- **Advisory lock**: `analyticsRecompute`

#### Strava Automatic Sync

- **Polling scan** — `7,22,37,52 * * * *` (every 15 minutes) in `Etc/UTC`, advisory lock `stravaAutoSync`. Calls `runStravaAutoSyncScan(storage, now)` (`server/services/stravaAutoSync.ts`), which enqueues a [`strava-sync`](#strava-sync) job for up to 10 connections whose cursor is older than `STRAVA_AUTO_SYNC_INTERVAL_MINUTES`, stalest first. No-ops under `STRAVA_AUTO_SYNC_ENABLED=false` and while the shared 429 cooldown is in force. See [Strava → Automatic Sync](#automatic-sync).
- **Webhook subscription check** — `20 */6 * * *` (six-hourly) in `Etc/UTC`, advisory lock `stravaWebhookEnsure`, plus a one-shot run 30 seconds after every boot under the same lock. Calls `ensureStravaWebhookSubscription()` (`server/stravaWebhook.ts`): verifies the push subscription for this deployment's callback URL and creates it when missing. It runs after boot rather than as a startup phase because Strava validates the callback synchronously while creating the subscription, so the server must already be serving requests.
- **Session-stream backfill** — `11,26,41,56 * * * *` (every 15 minutes) in `Etc/UTC`, advisory lock `sessionStreamBackfill`. Calls `runSessionStreamBackfillScan(storage, now)` (`server/services/sessionStreamSync.ts`), which enqueues a [`session-streams`](#session-streams) job for up to 3 athletes whose graded runs still lack a stream. No-ops under `STRAVA_AUTO_SYNC_ENABLED=false`, during the shared 429 cooldown, and once the streams' read share is spent. See [Strava → Session Streams](#session-streams-session-grading).

### Startup Catch-Up

Thirty seconds after every boot (e.g. a deployment restart on Railway that straddled the top of an hour), one catch-up scan runs:

```
emailCatchUpTimer = setTimeout(() => {
  emailCatchUpTimer = null;
  void runCatchUp();
}, STARTUP_CATCH_UP_DELAY_MS);
emailCatchUpTimer.unref();
```

`STARTUP_CATCH_UP_DELAY_MS` is 30 seconds, and `runCatchUp()` calls `runEmailCronJob(storage)` inside `runCronJobWithLock("startupEmailCatchUp", …)`, logging rather than throwing if the scan or the lock fails.

It needs no time-of-day condition: the scan gates every email on the athlete's local hour, and the claim ledgers prevent a second send if the hourly tick already ran. The catch-up uses its own advisory lock (`startupEmailCatchUp`) and is cancelled by `stopCron()` on shutdown.

### Lifecycle

- `startCron(storage)` -- Initializes the cron schedule. Includes a guard against duplicate starts.
- `stopCron()` -- Stops every scheduled task and clears the two boot-time timers (the email catch-up and the Strava webhook check). Used during graceful shutdown.

---

## Error Tracking (Sentry)

Sentry provides centralized error tracking for both server and client. It is entirely optional: a missing DSN disables initialization without affecting the rest of the app.

**Key files:**

- `server/bootstrap/observability.ts` -- Server-side Sentry initialization. `configureObservability()` skips `Sentry.init` entirely when `SENTRY_DSN` is unset; `registerProcessErrorHandlers()` wires uncaught exceptions and unhandled rejections to `Sentry.captureException`. Both are invoked from `server/index.ts`.
- `client/src/lib/errorReporting.ts` -- Client-side Sentry initialization with `@sentry/react`. `setupErrorReporting()` runs `Sentry.init` only when `VITE_SENTRY_DSN` is set, the athlete has acknowledged the first-load privacy notice, and they have not opted out of error reporting, on that notice or in Settings (`client/src/lib/errorReportingConsent.ts`; reporting is on unless switched off). `startErrorReporting()` / `stopErrorReporting()` apply the Settings toggle without a reload.
- `client/src/main.tsx` -- Calls `setupErrorReporting()` at boot, passes `rootErrorHandlers` (`client/src/lib/rootErrorHandlers.ts`) to React's root error callbacks, and wraps the root `<App />` in `Sentry.ErrorBoundary` with `FallbackErrorBoundary` as its fallback UI.
- `client/src/components/FeatureErrorBoundaryWrapper.tsx` -- Per-feature `Sentry.ErrorBoundary`. Its `featureName` names the section in the fallback UI and is sent as the event's `feature` tag.

### Environment Variables

| Variable | Required | Description |
|---|---|---|
| `SENTRY_DSN` | No | Server DSN. When absent, the `@sentry/node` init is skipped. |
| `VITE_SENTRY_DSN` | No | Client DSN. When absent, `Sentry.init` on the client is skipped. When present, init still waits for the privacy notice and honours the athlete's opt-out. |
| `SENTRY_AUTH_TOKEN` | No (build-time) | Personal/organization auth token (scopes: `project:releases`, `org:read`). When set alongside `SENTRY_ORG` + `SENTRY_PROJECT_CLIENT` + `SENTRY_PROJECT_SERVER`, the build uploads sourcemaps and tags a release. |
| `SENTRY_ORG` | No (build-time) | Sentry organization slug. |
| `SENTRY_PROJECT_CLIENT` | No (build-time) | Sentry project slug for the browser bundle. |
| `SENTRY_PROJECT_SERVER` | No (build-time) | Sentry project slug for the Node bundle. |

The server Sentry environment tag derives from `NODE_ENV`; the client tag derives
from Vite's `MODE`. There is no separate `SENTRY_ENVIRONMENT` variable. Because
the app ships without a bundled DSN, local development does not report to Sentry
unless the developer explicitly opts in by setting the DSN variables.

### What Is Reported

- **Server**: errors that reach `globalErrorHandler` (`server/middleware/errorHandler.ts`), whether thrown from a route or rejected inside `asyncHandler`, but only when the response status is 500 or above, or 429 (`shouldReportToSentry()` in `server/errors.ts`); other 4xx responses are logged and not reported. `Sentry.setupExpressErrorHandler(app)` is mounted after it for errors that bypass that handler. Also reported: any error that fails a startup phase (including `runStartupMaintenance`), a failed Drizzle migration or vector-schema setup, and uncaught exceptions and unhandled rejections. `server/index.ts` binds the HTTP listener *before* running the startup phases, so a startup failure is captured while the process keeps running, with its health endpoints answering 503, rather than exiting. An uncaught exception or unhandled rejection is different: `registerProcessErrorHandlers()` captures it, flushes Sentry for up to 2 seconds, and exits with code 1.
- **Client**: render-time errors caught by `Sentry.ErrorBoundary` / `FeatureErrorBoundaryWrapper`, and the errors React reports through the root callbacks (`onUncaughtError`, `onCaughtError`, `onRecoverableError`), each wired to `Sentry.reactErrorHandler()` by `client/src/lib/rootErrorHandlers.ts`. `onCaughtError` skips an error caught by a `Sentry.ErrorBoundary`, which reports it itself (with a feature boundary's `feature` tag), so each caught error is sent once. The client code makes no explicit `Sentry.captureException` call.

PII-sensitive payloads are scrubbed before being sent. The server `beforeSend` hook (`scrubSentryEvent()` in `server/bootstrap/observability.ts`) strips the request body, query string (also from the request URL) and cookies; the `SENSITIVE_REQUEST_HEADERS` it shares with the pino log redaction in `server/logger.ts` (`authorization`, `cookie`, `x-csrf-token`, `x-idempotency-key`, `x-cron-secret`, `x-internal-analytics-secret`); the user's `email`, `username`, and `ip_address`; the `body`/`payload`/`request_body`/`response_body` data and URL query strings on breadcrumbs; and the `request`/`response` contexts. Performance transactions do not pass through `beforeSend`, so `beforeSendTransaction` (`scrubSentryTransaction()`) runs the same scrubber on them and also strips the query string from the transaction name, the trace and span URL attributes, and http span descriptions. The server trace sample rate is `0.1` in production and `1.0` otherwise; `dataCollection` switches off every PII-bearing category (user info, cookies, HTTP bodies, URL query parameters, gen-AI inputs and outputs) and keeps request headers minus `SENSITIVE_REQUEST_HEADERS`.

The client (`client/src/lib/errorReporting.ts`) switches every `dataCollection` category off (user info, cookies, HTTP headers and bodies, URL query parameters) and scrubs in two hooks from `client/src/lib/errorReportingScrub.ts`: `beforeSend` (`scrubClientSentryEvent()`) redacts API response bodies from error messages, drops the request body, query string, cookies and headers, and removes the user's `email`, `username` and `ip_address`; `beforeBreadcrumb` (`scrubClientBreadcrumb()`) strips payload keys and URL query strings from each breadcrumb as it is recorded. The client init sets no trace sample rate.

### Sourcemap Upload and Release Tagging (Build-Time)

Both bundles emit hidden sourcemaps (`build.sourcemap: "hidden"` in `vite.config.ts`, `sourcemap: true` in `script/build.ts`) and run through the official Sentry build plugins:

- `@sentry/vite-plugin` is the last plugin in `vite.config.ts` and handles the client bundle.
- `@sentry/esbuild-plugin` is the only plugin in the esbuild call in `script/build.ts` and handles the server bundle.

When `SENTRY_AUTH_TOKEN` is unset, both plugins are explicitly disabled (`disable: !sentryAuthToken`) and the build proceeds identically to today — sourcemaps are emitted locally but not uploaded. When the auth token is present alongside `SENTRY_ORG` and the appropriate `SENTRY_PROJECT_*` slugs, the plugins upload the sourcemaps to Sentry and create a release identified by the current git SHA.

**Sourcemaps never reach the deployed artifact, with or without a token.** The
plugins' own `filesToDeleteAfterUpload` only runs when an upload happens, so a
build without the token used to leave `dist/public/assets/*.map` in place — where
`express.static` served them at `/assets/*.map` with a one-year immutable cache,
since `sourcemap: "hidden"` omits the `//# sourceMappingURL` comment but still
writes the files. `script/build.ts` now sweeps `dist/**/*.map` unconditionally
after the Sentry step, so the outcome no longer depends on whether the upload
ran. Anything destined for Sentry has already been uploaded by that point, so no
symbolicated stack trace is lost. The build prints how many files it removed.

Both Sentry inits also pass an explicit `release` field:

- Server (`server/bootstrap/observability.ts`): reads `SENTRY_RELEASE` (through `server/env.ts`) first (the value injected by the esbuild plugin at build time), then falls back to `fitai-coach@${npm_package_version}`.
- Client (`client/src/lib/errorReporting.ts`): reads `import.meta.env.VITE_SENTRY_RELEASE` first (a manual override), then `import.meta.env.SENTRY_RELEASE` (the value injected by the Vite plugin at build time). Resolves to `undefined` in dev/contributor builds; Sentry buckets such events as releaseless, which is acceptable.

**Railway:** the production build runs on Railway (`pnpm install --frozen-lockfile --ignore-scripts && pnpm run build` via `.railway/railway.ts`; dependency install scripts never run there, as in CI). To enable sourcemap upload, set `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT_CLIENT`, and `SENTRY_PROJECT_SERVER` as build-time environment variables in the Railway service settings. They are not required at runtime.

---

## Startup Maintenance

**Key file:** `server/maintenance.ts`

The `runStartupMaintenance(storage)` function runs a consolidated sequence of checks and migrations every time the server starts. These ensure the database is in a consistent state before the API routes are registered. The HTTP listener is already bound by then, so the readiness probe (`/api/v1/health`) answers 503 `starting` meanwhile; a step that throws fails startup (both health endpoints then answer 503) without exiting the process. The maintenance logic was consolidated from multiple scattered startup functions into a single sequential pipeline.

### Execution Order

1. **Test database connection** -- Attempts to connect to PostgreSQL and run `SELECT 1`, up to 4 times; each attempt times out after 15 seconds, with exponential backoff between attempts (2 s, 4 s, 8 s). If every attempt fails, the server startup is aborted (fatal error).

2. **Run Drizzle migrations** -- Executes pending migrations from the `migrations/` folder using `drizzle-orm/node-postgres/migrator`, under a Postgres advisory lock (`drizzleMigrations`, key `42_010_010`): an instance that finds the lock held skips `migrate()`, since the holder applies the same migrations. Production applies its schema this way. Idempotency errors ("already exists", "duplicate key", "duplicate object") are expected on a database built by `drizzle-kit push` (CI's E2E database, whose ledger is empty) and are treated as non-fatal; on a migrated database the same error means the batch rolled back, and the next steps name what is left. Any other migration error is reported to Sentry and aborts startup.

3. **Assert critical tables exist** -- `assertCriticalTablesExist()` (`server/migrationGuards.ts`) throws if any of `users`, `workout_logs`, `plan_days`, `foods` or `analytics_results` is missing, so a failed or skipped migration cannot boot against an empty or partial schema.

   **Assert the schema has every declared column** -- `assertSchemaColumnsExist()` (same file) reads `information_schema.columns` once and throws if the database lacks any table or column the Drizzle schema declares (`document_chunks`, which lives on the vector DB, excepted). A migration that did not run (skipped by the migrator because its journal `when` is older than the newest ledger row, as 0019 was until 2026-10-07, or rolled back) would otherwise leave the release live with every query on the new columns failing while readiness answered `ok`. Before the check, `findUnappliedMigrations()` compares the ledger with `migrations/meta/_journal.json` and logs any unapplied entry by name, and the check's error repeats it. Failing boot keeps readiness at 503, so the deploy fails Railway's healthcheck and the previous deployment keeps serving: apply the named migration's SQL, then redeploy. Never run `drizzle-kit push` against production (D7, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md); [pending-manual-steps.md](operations/pending-manual-steps.md)).

4. **Ensure pgvector extension** -- Runs `CREATE EXTENSION IF NOT EXISTS vector` on the vector database to enable vector similarity search. A failure is logged as a warning.

5. **Ensure vector schema** -- Creates the `document_chunks` and `food_embeddings` tables on the vector database if they do not exist, converts a `text` `embedding` column on `document_chunks` to the native `vector` type, and creates the halfvec HNSW indexes (`idx_document_chunks_embedding_hnsw`, `idx_food_embeddings_hnsw`). Non-fatal: an index that cannot be created leaves search on a sequential scan (status `degraded`), and any other failure is reported to Sentry (status `failed`); `/api/v1/health` reports the status as `vectorSchema` but does not gate readiness on it. This step runs on the separate `vectorPool` that Drizzle migrations do not manage.

6. **Mark missed plan days** -- Calls `storage.plans.markMissedPlanDays()` to flag any past planned days that were never completed. Non-fatal; logged as a warning if it fails.

7. **Reset stale auto-coaching flags** -- Calls `storage.users.resetStaleAutoCoaching(STALE_AUTO_COACHING_THRESHOLD_MS)` to clear the `is_auto_coaching` flag on any user whose previous server process died mid-coach. Only a flag on a row whose `updated_at` is more than 15 minutes old is cleared, the same threshold the `staleAutoCoaching` cron uses, so a replica booting in a rolling deploy does not clear another replica's in-flight run. Non-fatal; logged as a warning if it fails.

8. **Fail stale plan generations** -- Calls `storage.plans.failStalePlanGenerations()` to mark plans still `pending`/`generating` whose generation started more than an hour ago as `failed` (the `plan-generation` job is not retried, so a worker that crashed mid-job would otherwise leave them loading forever). The `stalePlanGenerations` cron repeats it every 10 minutes. Non-fatal; logged as a warning if it fails.

9. **Restore AI circuit-breaker state** -- `loadPersistedBreakerState()` (`server/ai/circuitBreaker.ts`) reloads each AI breaker's snapshot (one per text provider, plus embeddings and vision) from `server_runtime_cache`, so a deploy in the middle of a provider outage does not reset it to closed (see [AI and RAG → Circuit Breaker](ai-and-rag.md#circuit-breaker)). Swallows its own errors.

10. **Optional key-rotation sweep** -- `maybeReencryptOnBoot()` (`server/services/keyRotation.ts`) re-encrypts stored Strava and Garmin credentials to the active key version. A no-op unless `ENCRYPTION_KEY_V2` is set and `ENCRYPTION_REENCRYPT_ON_BOOT=true`; swallows its own errors.

Historical schema-patching steps (defensive `ALTER TABLE` adds for `ai_coach_enabled`, `email_notifications`, `goal`, `is_auto_coaching`, `ai_source`, and the `coaching_materials` table) were removed once those columns and tables became part of the Drizzle migration sequence; see the resolution of `TECHNICAL_DEBT.md` #8.

---

See also: [Database -- stravaConnections Table](database.md#schema-tables), [Authentication](authentication.md), [Architecture -- Service Dependencies](architecture.md#6-service-dependencies)
