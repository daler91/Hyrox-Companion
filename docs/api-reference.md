# API Reference

[Back to README](../README.md)

## Overview

fitai.coach exposes a RESTful API under the `/api/v1/` prefix. All endpoints require Clerk JWT authentication except the two [health probes](#health-routes), [`GET /api/v1/csrf-token`](#get-apiv1csrf-token), the Strava OAuth callback and webhook (`GET /api/v1/strava/callback`, `GET`/`POST /api/v1/strava/webhook`), the signed-token email unsubscribe link (`GET`/`POST /api/v1/emails/unsubscribe`), and the `x-cron-secret`-gated [cron trigger](#get-apiv1cronemails). Request bodies are validated with Zod schemas, and rate limiting is applied per user and per limiter (category, cap and window).

**Base URL:** `/api/v1`
**Content-Type:** `application/json` (requests and responses)
**Authentication:** Clerk JWT via `credentials: "include"` (cookie-based) on the web; the native app sends its Clerk session token as `Authorization: Bearer`
**Caching:** responses are sent `Cache-Control: no-store`; the chat stream sends `no-cache`, and the health probes no caching header

**Machine-readable spec:** a committed OpenAPI 3.0 snapshot lives at [`docs/openapi.json`](openapi.json). It is regenerated from the same Zod registry that powers Swagger UI (`shared/openapi.ts`) via `pnpm docs:openapi` and is CI-gated — the `Build` workflow fails if the committed file drifts from the schemas. Use it for client-code generation, contract testing, or importing into tools like Postman / Insomnia. Path definitions live in per-area modules under `shared/openapiRoutes/`, which share the bearer security scheme, the two error envelopes (`ErrorResponse`, `ValidationErrorResponse`) and the native app's `426 AppUpdateRequiredResponse` (`shared/openapiRoutes/common.ts`). Every client endpoint below is registered; `test/docs/openapiCoverage.test.ts` fails CI when a new route is not, and lists the routes deliberately left out (webhooks, unsubscribe links, health probes, operator and debug endpoints) with the reason for each. Entities several areas return — `ExerciseSetRow`, `WorkoutStructureBlock`, `ParsedExercise`, `CoachNoteInputs`, `PlanProposal`, `SessionMafCompliance` — are registered once in `shared/openapiRoutes/entities.ts`. On pull requests, `openapi-breaking.yml` fails a change that would break installed app builds ([Testing → OpenAPI Breaking Changes](testing.md#5-openapi-breaking-changes-openapi-breakingyml)).

---

## Table of Contents

- [Error Responses](#error-responses)
- [Rate Limiting](#rate-limiting)
- [CSRF Protection](#csrf-protection)
- [Idempotency](#idempotency)
- [Request Validation](#request-validation)
- [Health Routes](#health-routes)
- [Auth Routes](#auth-routes)
- [Account Routes](#account-routes)
- [Workout Routes](#workout-routes)
- [Custom Exercise Routes](#custom-exercise-routes)
- [MAF Test Routes](#maf-test-routes)
- [Training Plan Routes](#training-plan-routes)
- [Timeline Annotation Routes](#timeline-annotation-routes)
- [Athlete Fact Routes](#athlete-fact-routes)
- [Recycle Bin Routes](#recycle-bin-routes)
- [Analytics Routes](#analytics-routes)
- [AI and Chat Routes](#ai-and-chat-routes)
- [Coaching Material Routes](#coaching-material-routes)
- [Plan Proposal Routes](#plan-proposal-routes)
- [Consent Routes](#consent-routes)
- [Preferences Routes](#preferences-routes)
- [Email Routes](#email-routes)
- [Push Notification Routes](#push-notification-routes)
- [Strava Routes](#strava-routes)
- [Garmin Routes](#garmin-routes)
- [Health Connect Routes](#health-connect-routes)
- [Timeline and Export Routes](#timeline-and-export-routes)
- [Nutrition Routes](#nutrition-routes)

---

## Error Responses

There are two standard error body shapes, both carrying a machine-readable `code`:

- **Global error handler** (`server/middleware/errorHandler.ts`) — thrown `AppError`s and anything else passed to `next(err)` (including CSRF failures). Handlers that respond directly — `sendNotFound`, the rate limiter, the auth guard — use the same `{ error, code }` pair. An uncaught error from another service (an AI provider's 400/401/403/429, say) is answered `502 EXTERNAL_API_ERROR` with a generic message, never with that service's own status or text.

  ```json
  {
    "error": "Human-readable error message",
    "code": "ERROR_CODE",
    "details": {}
  }
  ```

  - `details` is only included on 4xx responses whose error carries it.
  - A 500 always returns `"Internal Server Error"` to prevent leaking internals.
  - An error from another service is a `502` with `EXTERNAL_API_ERROR` and a generic message; its own status and text are not passed on.
  - A body the JSON parser refuses keeps its own status: malformed JSON is `400 BAD_REQUEST`, and a body over the route's size limit is `413 PAYLOAD_TOO_LARGE` with a fixed message. A bad percent-escape in a path parameter is `400 BAD_REQUEST` (`"Malformed URL"`).

- **Validation middleware** (`validateBody` / `validateQuery` / `validateParams` in `server/routeUtils.ts`) — a failed Zod parse returns `400` with `message` in place of `error` (see [Request Validation](#request-validation)).

**Validation error example (400):**

```json
{
  "code": "VALIDATION_ERROR",
  "message": "Workout date cannot be in the future",
  "details": {
    "issues": [
      { "path": "date", "message": "Workout date cannot be in the future" },
      { "path": "rpe", "message": "RPE must be at most 10" },
      {
        "path": "exercises.0.exerciseName",
        "message": "Too small: expected string to have >=1 characters"
      }
    ]
  }
}
```

**Rate limit error example (429):**

```
HTTP/1.1 429 Too Many Requests
Retry-After: 60
RateLimit-Policy: 5;w=60
RateLimit-Limit: 5
RateLimit-Remaining: 0
RateLimit-Reset: 45
```

```json
{
  "error": "Too many requests. Please wait 60 seconds before trying again.",
  "code": "RATE_LIMITED"
}
```

`Retry-After` is always the full window length in seconds (the handler overwrites express-rate-limit's time-to-reset value); `RateLimit-Reset` is the seconds left in the current window.

**Not found error example (404):**

```json
{
  "error": "Workout not found",
  "code": "NOT_FOUND"
}
```

**Common HTTP status codes:**

| Status | Code                                                                                                    | Meaning                                                                                                                                                           |
| ------ | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `BAD_REQUEST`, `VALIDATION_ERROR`, `INVALID_CSV`, `NO_SESSIONS_AFTER_START`                             | Invalid input                                                                                                                                                     |
| 401    | `UNAUTHORIZED`                                                                                          | Missing or invalid auth                                                                                                                                           |
| 403    | `EBADCSRFTOKEN`, `FORBIDDEN`, `AI_COACH_DISABLED`, `EMOM_BUILDER_DISABLED`                              | Rejected rather than unauthenticated — every CSRF failure lands here as `EBADCSRFTOKEN`; `FORBIDDEN` is a Strava verify-token mismatch or refused native connect  |
| 404    | `NOT_FOUND`                                                                                             | Resource not found                                                                                                                                                |
| 409    | `PLAN_OVERLAP`, `PLAN_GENERATION_IN_PROGRESS`, `IDEMPOTENT_REQUEST_IN_PROGRESS`, `RECYCLE_BIN_CONFLICT` | Conflicts with current state; most route-level conflicts (a stale set `expectedVersion`, a changed set list, a missed-session decision) use plain `CONFLICT`      |
| 412    | `PRECONDITION_FAILED`                                                                                   | A `limit` above a paginated route's maximum (`parsePagination`); the body also carries `maxLimit`                                                                 |
| 413    | `PAYLOAD_TOO_LARGE`                                                                                     | Body exceeded the route's size limit                                                                                                                              |
| 422    | `STRUCTURED_ROWS_REQUIRED`, `PARSE_WRITE_THROUGH_REQUIRED`                                              | A text-only workout write while structured rows are required, or a reparse that produced no saved exercise sets                                                   |
| 429    | `RATE_LIMITED`, `AI_BUDGET_EXCEEDED`                                                                    | Rate limit exceeded (includes `Retry-After` header), or this user's AI spend budget is spent                                                                      |
| 500    | `INTERNAL_SERVER_ERROR`                                                                                 | Server error                                                                                                                                                      |
| 502    | `EXTERNAL_API_ERROR`                                                                                    | A service the request depends on (an AI provider, Strava) failed; its own status and message are not passed on                                                    |
| 503    | `AI_FEATURES_DISABLED`, `AI_GLOBAL_BUDGET_EXCEEDED`, `AI_BUDGET_UNAVAILABLE`                            | AI is switched off for this deployment (`AI_FEATURES_ENABLED=false`), the application-wide AI spend ceiling is reached, or the budget check itself is unavailable |

`AI_GLOBAL_BUDGET_EXCEEDED` is deliberately a 503 rather than the 429 used for a
personal quota: it is a deployment-wide capacity condition that the caller did
not cause and cannot clear by waiting out their own allowance. See
[AI budget enforcement](./ai-and-rag.md#cost-controls).

---

## Rate Limiting

Rate limits are applied per-user (keyed by Clerk userId, falling back to the client IP when the request carries no Clerk session) and namespaced by limiter — category, cap and window — so limits are independent across route groups. Two limiters that share a category but not a cap or window (`workoutSet` at 120/min for set edits and 60/min for adding a set) keep separate counters; routes with the same category, cap and window share one.

- **Default window:** 60 seconds
- **Strava and Garmin routes, and the email unsubscribe link:** 15-minute window (the Strava webhook receiver keeps the default)
- **Shared limits:** [connecting Garmin](#post-apiv1garminconnect) is also limited per Garmin email and for the whole app, counted across users. Those `429`s carry their own message and no `RateLimit-*` headers, because the count is other people's use
- **Response on limit:** `429` with `RATE_LIMITED` code and a `Retry-After` header set to the full window length in seconds
- **Headers:** `RateLimit-Policy`, `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` (seconds until the window resets) — the IETF draft-6 set that express-rate-limit sends for `standardHeaders: true`; legacy `X-RateLimit-*` headers are off
- **Storage:** PostgreSQL-backed `rate_limit_buckets`, shared across app replicas outside tests
- **Coverage:** every authenticated `/api/v1` route carries a limiter. Reads fail
  **open** if the Postgres store errors (a store blip must not 500 the read
  surface); everything else — every mutation, and so every auth, AI-spend and
  write route — fails **closed**.

Implementation: `server/routeUtils.ts` — `rateLimiter(category, maxRequests, windowMs, options?)`

---

## CSRF Protection

All mutating endpoints (POST/PUT/PATCH/DELETE) require a valid CSRF token, with two exceptions that mount ahead of the guard because their callers carry neither a session cookie nor a token: [`POST /api/v1/strava/webhook`](#post-apiv1stravawebhook) (Strava's deliveries) and [`POST /api/v1/emails/unsubscribe`](#post-apiv1emailsunsubscribe) (mail clients' RFC 8058 one-click POST, authorised by its signed token alone). The token is obtained via:

### GET /api/v1/csrf-token

Retrieve a CSRF token for use in subsequent mutating requests.

- **Auth:** Not strictly required (works pre-login, bound to IP; after login, bound to userId)
- **Response:** `{ csrfToken: string }`
- **Side effects:** Sets a signed, `HttpOnly`, `SameSite=Strict` cookie: `__Host-fitai.x-csrf` (production, `Secure`) or `fitai.x-csrf` (any other environment)

The returned token must be sent as the `x-csrf-token` header on all mutating requests. Missing or invalid tokens result in `403 { "error": "invalid csrf token", "code": "EBADCSRFTOKEN" }` — csrf-csrf's error, rendered by the global error handler.

Requests authenticated with a Clerk session token in an `Authorization: Bearer` header and no Clerk session cookie (the native app) need no CSRF token; a mutating bearer request whose token Clerk rejects gets `401 UNAUTHORIZED`. See [Authentication -- Bearer-Token Clients](authentication.md#bearer-token-clients-native-app).

### Native app headers

The native app sends `X-App-Platform` (`android` or `ios`) and `X-App-Version` (`MAJOR.MINOR.PATCH`) on every request. Both are logged on the access line (validated values only). When the operator sets `MIN_APP_VERSION_ANDROID` / `MIN_APP_VERSION_IOS`, an older build — or one with a missing or malformed version — gets, on any `/api/v1` route but the two health probes (which mount earlier) and ahead of auth and CSRF:

```json
426 { "error": "This version of the app is no longer supported. Update it to keep going.", "code": "APP_UPDATE_REQUIRED", "minimumVersion": "1.4.0" }
```

Requests without a recognised `X-App-Platform` (the web app) are never affected. Implementation: `server/middleware/appVersion.ts`.

---

## Idempotency

Mutating endpoints support the `X-Idempotency-Key` header for safe request replay.

- **Header:** `X-Idempotency-Key` (optional, max 255 characters — a longer key gets `400 BAD_REQUEST`)
- **Behavior:** When present on a mutating request (POST/PUT/PATCH/DELETE) behind `protectedMutationGuards`, the server atomically claims `(userId, key)` — not scoped to the route — before the handler runs. Only a 2xx JSON response is cached, for 7 days; repeat requests with the same key return its status and body without re-executing the handler. Because the key is not scoped to the route, reusing a key on a different route replays the first route's response. A non-2xx response releases the claim, so a retry re-executes. If the claim itself fails (a store error), the request runs without idempotency rather than failing.
- **Concurrent duplicates:** a request that arrives while the first is still running gets `409 IDEMPOTENT_REQUEST_IN_PROGRESS`, including after the first request's client disconnected: the handler keeps running, and the replay gets the stored response once it finishes. An abandoned claim expires after 60 seconds.
- **Large responses:** a 2xx body over 64 KB is cached as the sentinel `{ "idempotencyReplayed": true }` rather than in full.
- **Use case:** The client's offline queue sends this header when replaying mutations that were queued while offline, preventing duplicate state changes.

---

## Request Validation

Most protected mutation routes now use a shared builder (`protectedPost`, `protectedPatch`, `protectedDelete`) that codifies middleware order and keeps error responses consistent.

### Protected mutation builder contract

For builder-backed routes, middleware runs in this order:

1. `protectedMutationGuards` (auth + idempotency guard chain)
2. route-local limiter (`rateLimiter(...)`)
3. `largeJsonBodyParser` — parses the body of the few large-body routes (plan import 1 MB, coaching materials 2 MB, chat 5 MB, image parses 10 MB) after auth and the limiter; a no-op elsewhere
4. `aiConsentCheck` then `aiBudgetCheck`, on routes that set `aiConsent` / `aiBudget`
5. route-specific validation and middleware lists (typically `validateBody(...)`, `validateParams(...)`, and optional feature guards)
6. handler (wrapped with `asyncHandler` for async routes)

This ordering guarantees auth/idempotency and cost guards execute before validation or business logic, while still letting validation produce the canonical `VALIDATION_ERROR` shape. CSRF is enforced separately at router registration (`app.use("/api/v1", csrfProtection)`).

Endpoints use Zod schemas for request body validation via two patterns:

1. **`validateBody(schema)` middleware** — Parses `req.body` with the schema, returns 400 on failure, replaces `req.body` with parsed data on success.
2. **Inline `safeParse()`** — Used in routes that need custom error messages or partial validation.

Validation middleware errors return (there is no `error` key — `message` is the first issue's message):

```json
{
  "code": "VALIDATION_ERROR",
  "message": "First validation error message",
  "details": {
    "issues": [{ "path": "field.nested", "message": "Must be at least 1" }]
  }
}
```

---

## Health Routes

Unauthenticated, like the few other routes listed in the [Overview](#overview). Both are public probes with no credentials attached, so their responses deliberately carry no secrets — a failed boot reports the fixed startup _phase_, never the raw error message (that goes to `logger.fatal` server-side). Defined in `server/bootstrap/health.ts`.

### GET /api/v1/health/live

**Liveness** probe: is the process up? It answers `200` before boot has finished, so it is not a deploy gate. Wire this one to a runtime restart policy, where the platform has one.

- **Auth:** None
- **Response:** `200` `{ status: "alive", uptimeMs, timestamp }`
- **Errors:** `503` `{ status: "startup_failed", phase, timestamp }` when boot failed

### GET /api/v1/health

**Readiness** probe: gates on startup state plus a cached DB / vector-DB probe. A `503` here means "don't route traffic to me right now" and should **not** be wired to a restart policy. `.railway/railway.ts` points Railway's deploy healthcheck here: Railway polls it only while a deploy rolls out, so a release whose boot fails never replaces the deployment that is serving (D2, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)).

- **Auth:** None
- **Response:** `200` `{ status: "ok", vectorSchema, uptimeMs, timestamp }`
- **Errors:** `503` with `status` of `"starting"` (still booting, plus `phase`), `"degraded"` (`db` / `vectorDb` booleans), or `"error"` (boot failed, with `error: "startup_error"` and `phase`; or the probe itself threw)

---

## Auth Routes

**File:** `server/routes/auth.ts`

### GET /api/v1/auth/user

Returns the current authenticated user's profile. The row itself is created by the auth guard (`isAuthenticated` → `ensureUserExists` in `server/clerkAuth.ts`) on the first authenticated request to any route, with name, email and image copied from Clerk when Clerk answers.

- **Auth:** Required
- **Rate limit:** `auth` category, 60/min — the client polls this route every 2 s (30/min) while the auto-coach runs
- **Response:** the whole `users` row: id, email, firstName, lastName, profileImageUrl, and the preference and profile columns (units, `userTimezone`, email toggles, `aiCoachEnabled`, `isAutoCoaching`, training style, onboarding state, and so on). There is no nested `preferences` object.

---

## Account Routes

**File:** `server/routes/account.ts`

### DELETE /api/v1/account

Permanently delete the authenticated user's account and all associated data (GDPR "right to erasure").

- **Auth:** Required
- **Rate limit:** `accountDelete` category, 3/min
- **Body:** none
- **Response:** `{ "success": true }` (or `404 { "error": "User not found", "code": "NOT_FOUND" }`)
- **Side effects, in order** (via `eraseAccount()` in `server/services/accountErasureService.ts`, resumable past its Clerk-delete point of no return — see the [runbook](operations/account-erasure.md)):
  1. **`users.erasure_requested_at` is stamped** before anything irreversible, then the user's private custom-food ids are captured.
  2. **RAG chunks and private-food embeddings are purged from the vector DB** (`document_chunks`, `food_embeddings` — neither is reachable by a main-DB FK cascade), then the user's cached RAG retrievals in `server_runtime_cache`. A failure here withdraws the stamp and fails the request, since nothing irreversible has happened yet.
  3. **Clerk identity is deleted.** If Clerk returns HTTP 404, the identity is treated as already-deleted (idempotent retry); any other error aborts the request so the DB row is not orphaned. Without this ordering, `ensureUserExists` on the next authenticated request would silently re-provision the account.
  4. **Best-effort Strava deauthorization** — `POST https://www.strava.com/oauth/deauthorize` is called with the stored access token. Failures are logged and ignored (non-fatal).
  5. **DB user row and private custom foods are deleted in one transaction.** FK `ON DELETE CASCADE` cleans up the user's child rows (about 30 tables reference `users` with a cascade), among them `workout_logs`, `exercise_sets`, `training_plans`, `plan_days`, `chat_messages`, `coaching_materials`, `strava_connections`, `garmin_connections`, `custom_exercises`, `push_subscriptions`, `ai_usage_logs`, `idempotency_keys`, and `timeline_annotations`. Public custom foods survive by explicit opt-in.
  6. **Best-effort purge** of the user's rate-limit buckets, then their queued pg-boss jobs.
  7. **Auth seen-cache eviction** — `evictUserFromSeenCache(userId)` clears the local and shared 5-minute `ensureUserExists` cache. A Clerk session minted before step 3 still authenticates until it expires, so before step 5 the erasure writes a 10-minute `auth-erased` tombstone (`rememberUserErased`) and `ensureUserExists` answers such a session with 401 instead of re-provisioning the account.
- **Stranded runs:** if a run dies after step 3, `runStrandedErasureSweep` (hourly cron) finds the still-stamped row and finishes it — the athlete can no longer authenticate to retry themselves.

---

## Workout Routes

**Files:** `server/routes/workouts/` — a composite router (`index.ts`) that mounts `workoutsCrud.routes.ts`, `workoutsAi.routes.ts`, `workoutsDeviceLink.routes.ts`, `workoutsTimeline.routes.ts`, `workoutsExport.routes.ts`, `workoutsMaf.routes.ts`, and `workoutsMigration.routes.ts`.

### GET /api/v1/workouts

List workout logs for the current user with pagination.

- **Auth:** Required
- **Rate limit:** `workoutList` category, 60/min
- **Query params:** `limit` (default 50, max 200), `offset` (default 0)
- **Response:** `WorkoutLog[]`, newest `date` first, logs on the same day by `startedAt` and then `id`, both descending, so pages never repeat or skip one (rows only; no exercise sets)
- **Errors:** `400 BAD_REQUEST` for a non-numeric or sub-1 `limit` or a negative `offset`; `412 PRECONDITION_FAILED` (with `maxLimit`) for a `limit` above 200 — it is refused, not clamped

### GET /api/v1/workouts/latest

Get the most recent workout log for the current user: the first row of the list above (latest `date`, then `startedAt`, then `id`). Unlike `GET /api/v1/workouts/:id`, it does not derive missing sets from structure and carries no `suggestedRpe`.

- **Auth:** Required
- **Rate limit:** `workout` category, 60/min
- **Response:** `WorkoutLog` with `exerciseSets` and `structureBlocks`
- **404:** No workouts found (`"No workouts found"`)

### GET /api/v1/workouts/:id

Get a single workout log by ID. If the workout has structure blocks but no exercise sets, the missing sets are derived from the structure on read.

- **Auth:** Required
- **Rate limit:** `workout` category, 60/min
- **Response:** `WorkoutLog` with `exerciseSets`, `structureBlocks` and `suggestedRpe`, plus `avgCadenceUnit` (when the log has a cadence) and `mafCompliance` (a log with a running set and an average heart rate, when the athlete has a MAF ceiling)
- **`suggestedRpe`:** the RPE (1–10) the log's average heart rate suggests, which the review sheet marks in its RPE picker for the athlete to confirm. It is never saved on its own. `null` without heart rate, for lifting, yoga and Pilates, or when the athlete has neither a max HR nor an age on file. It is returned whether or not `rpe` is set; the client shows it only while `rpe` is empty. The athlete's profile is read only for a log with an average heart rate. See [Heart-rate RPE suggestion](integrations.md) in the Strava section.
- **404:** Workout not found

### POST /api/v1/workouts

Create a new workout log, optionally with parsed exercises and/or structure blocks.

- **Auth:** Required
- **Rate limit:** `workout` category, 40/min
- **Body:** `InsertWorkoutLog` fields + optional `exercises: ParsedExercise[]` + `structureBlocks`
- **Validation:** `createWorkoutRouteSchema` (`insertWorkoutLogSchema` extended with `exercisesPayloadSchema` + `structureBlocksPayloadSchema`). `date` must be a real calendar day; reps, planned reps and set numbers are whole numbers; step numbers and minute indices are unique within a structure block. A value its column would refuse is a `400` naming the field, not a `500` that rolls back the save (C50, `docs/CODEBASE_ANALYSIS_2026-10-03.md`).
- **Date:** at most the athlete's own tomorrow (in their `userTimezone`); a later date is `400` "Workout date cannot be in the future".
- **`mainWorkout`:** optional; left out or blank, the server writes a summary of `exercises` in the athlete's units.
- **Server-owned fields:** `source`, `stravaActivityId`, `garminActivityId`, `healthConnectId` and `startedAt` are stripped from the body, as are the device-link, adherence and `prescribed*` columns. The provenance fields mark a workout as a device import and are written only by the activity syncs and the device-link routes, so accepting them from a client would let a manual log present itself as a Strava or Garmin recording. `planId` is likewise always derived: the server resolves plan linkage from `planDayId` (see below), and a client-supplied `planId` is discarded.
- **`planDayId`:** a day's id puts the workout on that day (ownership-checked; a day that is not the caller's is silently dropped). `null` keeps it out of the plan: no day, no `planId`. Left out, the server looks at the open sessions the plan covering the date has that day (planned or missed, with the race-week overrides applied) and links the one the workout reads as (`plannedSessionFor` in `server/services/workoutService/unplannedLogMatch.ts`): the same kind of training, a shared exercise other than running, or a title naming it. When several sessions fit, such as two runs on one day, it takes the one its title, its text or its exercises single out, and none if nothing does. A workout that says nothing of its kind takes a day's only open session. A rest day is never completed this way. With no match the workout belongs to the plan but to none of its days.
- **Plan-day logs:** a log with a `planDayId` marks the day completed and records its adherence snapshot. Sent without `exercises` or `structureBlocks`, it copies the day's prescribed sets and structure into the log. Sent with `structureBlocks` alone, its sets are the ones the blocks describe, and adherence is measured on those. If the day already has a log, such a create answers with that existing log when it is a plain "Done" (the day's own focus and text, nothing else), and is refused with `409 CONFLICT` otherwise.
- **Legacy parse:** with no `exercises`, no `structureBlocks` and no `planDayId` of the athlete's own, and a text AI provider configured, the server parses `mainWorkout`/`accessory` itself — only if the athlete has AI coaching on, AI is enabled and their budget allows; otherwise the log saves with its text and no sets. A parse that returns nothing is `400`.
- **Text-only guard:** while the structured-blocks gate is on (`STRUCTURED_BLOCKS_ENABLED=true`, the default, and `STRUCTURED_BLOCKS_FALLBACK_FORCE_LEGACY` not `true`), a body with `mainWorkout`/`accessory` text but no `exercises`, no `structureBlocks` and no `planDayId` of the athlete's own is refused with `422 STRUCTURED_ROWS_REQUIRED` (`rejectTextOnlyWriteIfNeeded`), so the legacy parse above is reached only when the gate is off. A `planDayId` that is another athlete's, or a deleted day, does not exempt the write: that link is dropped on save.
- **Side effects:** If user has AI coach enabled, sets `isAutoCoaching` flag and queues an `auto-coach` job (the flag is cleared again if nothing is queued). The athlete's cached analytics slices are dropped.
- **Response:** `200` with the created `WorkoutLog` and its `exerciseSets` (when it has any), plus `newPersonalRecords` when the sets set new PRs

**Request example:**

```json
{
  "date": "2025-03-15",
  "focus": "Strength and Running",
  "mainWorkout": "4x8 back squat at 80kg, then 5km easy run",
  "accessory": "3x12 lunges, 3x15 wall balls",
  "duration": 75,
  "rpe": 7,
  "exercises": [
    {
      "exerciseName": "back_squat",
      "category": "strength",
      "confidence": 95,
      "sets": [
        { "setNumber": 1, "reps": 8, "weight": 80 },
        { "setNumber": 2, "reps": 8, "weight": 80 },
        { "setNumber": 3, "reps": 8, "weight": 80 },
        { "setNumber": 4, "reps": 8, "weight": 80 }
      ]
    },
    {
      "exerciseName": "easy_run",
      "category": "running",
      "confidence": 90,
      "sets": [{ "setNumber": 1, "distance": 5000, "time": 28 }]
    }
  ]
}
```

**Response example:**

```json
{
  "id": "wl_abc123",
  "userId": "user_456",
  "date": "2025-03-15",
  "focus": "Strength and Running",
  "mainWorkout": "4x8 back squat at 80kg, then 5km easy run",
  "accessory": "3x12 lunges, 3x15 wall balls",
  "duration": 75,
  "rpe": 7,
  "source": "manual",
  "createdAt": "2025-03-15T10:30:00.000Z",
  "exerciseSets": [
    {
      "id": "es_001",
      "workoutLogId": "wl_abc123",
      "exerciseName": "back_squat",
      "category": "strength",
      "setNumber": 1,
      "reps": 8,
      "weight": 80,
      "distance": null,
      "time": null
    },
    {
      "id": "es_002",
      "workoutLogId": "wl_abc123",
      "exerciseName": "back_squat",
      "category": "strength",
      "setNumber": 2,
      "reps": 8,
      "weight": 80,
      "distance": null,
      "time": null
    }
  ]
}
```

### PATCH /api/v1/workouts/:id

Update an existing workout log.

- **Auth:** Required
- **Rate limit:** `workout` category, 40/min
- **Body:** Partial `UpdateWorkoutLog` fields + optional `exercises: ParsedExercise[]` + `structureBlocks` + optional `relinks: StructureSetRelink[]` (only beside `structureBlocks`, never with `exercises`; a non-empty `relinks` otherwise returns `400`)
- **Validation:** `updateWorkoutRouteSchema`. As on create, a `date` past the athlete's own tomorrow is `400`; a one-sided heart-rate change is checked against the stored value (max below average is `400`).
- **Response:** Updated `WorkoutLog` (with `exerciseSets` when the body carried `exercises`)
- **Errors:** `400` (validation, `relinks` misuse), `404` (workout not found, or a relink naming another owner's set), `422 STRUCTURED_ROWS_REQUIRED` — the same text-only guard as `POST`, so while the gate is on a body that changes `mainWorkout`/`accessory` text must also carry `exercises` or `structureBlocks`
- **Side effects:** a changed `date` queues a debounced `auto-coach` run; any successful update drops the athlete's cached analytics slices

A body with only `structureBlocks` (the workout sheet's block builder) replaces the log's structure blocks and leaves its columns unchanged.

A body with `exercises` replaces every logged set, so, as after a single set edit, a plan-linked log's adherence columns (`compliancePct` and the set counts) are recomputed against its plan day and, when the athlete has AI coaching on, the auto-coach is re-queued before the response (C32, `docs/CODEBASE_ANALYSIS_2026-10-03.md`).

`relinks` (at most 500, each `setId` once) moves the exercise rows that follow the steps a `structureBlocks` save renumbers, in the same transaction, before the blocks are replaced (CL15, `docs/CODEBASE_ANALYSIS_2026-10-03.md`). Each is `{ setId, fromBlockId, fromStepNumber, blockId, stepNumber, intervalMinute?, cycleNumber? }`; `blockId` and `stepNumber` both `null` unlink a row whose step was removed, which also clears its interval minute, cycle, step role and group. A relink naming a set that belongs to another workout or plan day fails the whole save with `404` and nothing is written. A relink naming a set that no longer exists (deleted after the client computed it) is skipped and the save goes through. A row no longer on `fromBlockId`/`fromStepNumber` was moved by a newer write and is left alone, so a replay moves nothing twice. `intervalMinute` and `cycleNumber` keep their stored values unless sent. Saves of one workout's blocks are serialized by a row lock on the log.

`planDayId` and `planId` are **not** accepted here; use
[`PATCH /api/v1/workouts/:id/plan-day`](#patch-apiv1workoutsidplan-day), which
checks that the target day belongs to the caller. This route scopes the row it
writes by `userId` but never validated the linkage _values_, so a caller could
point their own workout at another athlete's plan day — and the adherence
recompute that follows a set edit reads the prescribed sets for that day with no
owner check, writing the counts back onto the caller's row. The device-provenance
fields listed under `POST /api/v1/workouts` are stripped here too.

### DELETE /api/v1/workouts/:id

Delete a workout log and its exercise sets. The record graph is snapshotted into the [recycle bin](#recycle-bin-routes) first, so the delete can be undone for 90 days. A plan day the log was linked to has its status re-derived from the logs left on it.

- **Auth:** Required
- **Rate limit:** `workout` category, 40/min
- **Response:** `{ success: true, recycleBinItemId: string }` — pass the id to `POST /api/v1/recycle-bin/:id/restore` to undo (or `404` when the workout is not the caller's)

### POST /api/v1/workouts/:id/sets

Add a single exercise set to a workout log.

- **Auth:** Required (user must own the workout)
- **Rate limit:** `workoutSet` category, 60/min
- **Body:** `addExerciseSetBodySchema`
- **Response:** `201` Created exercise set, appended after the workout's last set (or 404 when the workout doesn't belong to the user)
- **Side effects:** as for every set write on a workout log (add, edit, delete): the athlete's cached analytics slices are dropped, a plan-linked log's adherence columns are recomputed and, when AI coaching is on, the auto-coach is re-queued, all before the response

### PATCH /api/v1/workouts/:id/sets/:setId

Update a single exercise set on a workout log.

- **Auth:** Required (user must own the workout)
- **Rate limit:** `workoutSet` category, 120/min
- **Body:** `patchExerciseSetBodySchema`. Optional `expectedVersion` makes the write conditional on the set's stored `version`; without it the update is last-write-wins. Every successful update bumps `version`.
- **Response:** Updated exercise set (or 404 when the set is not on this workout). `409 CONFLICT` when `expectedVersion` is stale, with `details: { currentVersion, expectedVersion }`; nothing is written.

### PATCH /api/v1/workouts/:id/set-order

Save the order of every exercise set on a workout log in one transaction: each set's `sortOrder` becomes its index in `setIds`. Dragging an exercise in the exercise table sends this once, where it used to send one `PATCH /sets/:setId` per moved set (PF5, `docs/CODEBASE_ANALYSIS_2026-10-03.md`).

- **Auth:** Required (user must own the workout)
- **Rate limit:** `setOrder` category, 30/min
- **Body:** `{ setIds: string[] }` (`exerciseSetOrderBodySchema`), every set on the workout exactly once, at most 1000
- **Response:** The workout's exercise sets in their new order (or 404). `409` (`CONFLICT`) when `setIds` does not name exactly the sets the workout holds, as when another device added or removed one; nothing is written. Set `version`s are unchanged, since a new position overwrites none of a set's values.

### DELETE /api/v1/workouts/:id/sets/:setId

Delete a single exercise set from a workout log.

- **Auth:** Required (user must own the workout)
- **Rate limit:** `workoutSet` category, 60/min
- **Response:** `{ success: true }`, also when the set no longer exists (or is not the caller's), so a repeated delete succeeds; `404` only when the set is the caller's but belongs to a different workout or plan day

### POST /api/v1/workouts/:id/seed-from-plan

Seed a workout log's exercise sets from its linked plan day. Copies the day's prescribed sets only when the log has no sets yet; it never returns `404`.

- **Auth:** Required
- **Rate limit:** `workoutSet` category, 20/min
- **Response:** `{ seededCount: number }` — `0` when the workout is not found, has no plan day, already has sets, or the day has none

### PATCH /api/v1/workouts/:id/plan-day

Attach workout log `:id` to a plan day, move it to a different one, or detach it entirely by sending `null`.

- **Auth:** Required
- **Rate limit:** `workout` category, 40/min
- **Body:** `{ planDayId: string | null }` — `null` detaches
- **Response:** the updated `WorkoutLog`
- **Errors:** `400` (validation), `404` (workout not found, or `"Plan day not found"` for a day that is not the caller's)
- **Side effects:** linking recomputes the log's adherence columns against the day and re-derives the day's status; detaching clears them. A day the log leaves has its status re-derived too. A Strava-recorded log linked to a day queues a session-stream fetch for grading.

This is the **only** way to change a workout's plan linkage. The target day is
resolved with `getPlanDay(planDayId, userId)`, so a day belonging to another
athlete reads as not found; `planId` is then derived from the day rather than
taken from the request.

### POST /api/v1/workouts/:id/device-link

Merge a standalone Strava import (`:id`) into the plan day or the manually logged workout it was a recording of. The recording's metrics fill only the target's NULL columns and the standalone row is removed. What the athlete typed on it goes to the target: sets and structure as they are, a title, a description and notes onto the target's notes. On a plan day with no log, the new log takes the import's own date, whatever date the day is on now, and those sets are what it records as performed; the prescription is copied in only when the athlete typed none. On a log that has sets, they go after its own. A manual link is never revisited by the sync. See [Integrations → Activity Sync](integrations.md#activity-sync) for how the sync links automatically.

- **Auth:** Required
- **Rate limit:** `workout` category, 40/min
- **Body:** exactly one of `{ planDayId: string }` or `{ workoutLogId: string }`
- **Response:** the merged `WorkoutLog`
- **Errors:** `400` (no target, both targets, unknown fields, or `workoutLogId` naming the import itself), `404` (import or plan day not found), `409` (not a Strava import, already linked, the target workout not found, or the target already carries a device activity)

### DELETE /api/v1/workouts/:id/device-link

Take the linked Strava activity off workout log `:id` and give it back its own row. An enriched manual log keeps everything the athlete typed on it and loses exactly the columns the link filled, and any sets and structure the link brought from the import, which go back onto the recording's row. A plan-day log a link created is deleted and the day's status re-derived while it is still what the link built; once the athlete has edited it (sets, structure, RPE, notes, title) it is kept as a manual log, without the set synthesised from the recording but with any the athlete had typed on the import. See the D12 unlink note in [integrations](integrations.md).

- **Auth:** Required
- **Rate limit:** `workout` category, 40/min
- **Response:** `{ log: WorkoutLog | null, standalone: WorkoutLog }` — `log` is `null` when the row only existed because of the link
- **Errors:** `404` (workout not found), `409` (no linked activity to remove)

### DELETE /api/v1/workouts/:id/device-link/suggestion

"Not this one": drop the plan day or workout the sync suggested for standalone Strava import `:id`. The import itself is untouched; the suggestion columns go back to NULL so the timeline stops offering it, and a re-sync cannot revive it because the activity is already imported.

- **Auth:** Required
- **Rate limit:** `workout` category, 40/min
- **Response:** the updated `WorkoutLog`
- **Errors:** `404` (workout not found)

### PATCH /api/v1/workouts/:id/structure-blocks/:blockId/score

Set or clear the score on a single structure block of a workout log.

- **Auth:** Required
- **Rate limit:** `workout` category, 40/min
- **Body:** `{ score: StructureBlockScore | null }` — `null` clears it
- **Response:** `{ structureBlocks }`, the workout's blocks after the write (or 404 when the block is not on this workout of the caller's); `400` when the score's `type` does not match the block's format

### GET /api/v1/workouts/:id/history

Get history stats for a workout log.

- **Auth:** Required
- **Rate limit:** `workoutHistory` category, 60/min
- **Response:** Workout history stats (or 404)

### POST /api/v1/workouts/bulk-delete

Delete multiple workout logs and/or plan days in a single request.

- **Auth:** Required
- **Rate limit:** `workoutBulkDelete` category, 20/min
- **Body:** `{ workoutLogIds: string[], planDayIds: string[] }` — both optional (default `[]`), at least one id and at most 100 across the two lists; repeated ids are counted once
- **Response:** `{ success: true, deletedWorkoutLogIds, deletedPlanDayIds, deletedCount, batchId: string, recycleBinItemIds: string[] }` (or `404` when any target is missing or not the caller's — the delete is all-or-nothing, so nothing is deleted). Plan days that deleted logs were linked to have their status re-derived. Every deleted record lands in the [recycle bin](#recycle-bin-routes) under the one `batchId`, so `POST /api/v1/recycle-bin/batches/:batchId/restore` undoes the whole bulk delete.

### POST /api/v1/workouts/combine

Combine multiple workout logs into a single new workout, deleting the sources, in one transaction. The sources' exercise sets are moved onto the merged workout (renumbered in date order) before the delete, so a manually logged source does **not** go to the recycle bin and its delete cannot be undone. A device-imported source (Strava, Garmin or Health Connect) is snapshotted into the recycle bin first, so the bin row keeps its activity id and the next sync does not re-import it. Structure blocks move with the sets.

The merged workout's metrics that `newWorkout` leaves out are worked out from the sources (`server/services/combinedMetrics.ts`):

| | Parts of one workout (default) | `sameSession: true` |
| --- | --- | --- |
| Duration, calories, elevation, relative effort | added up | from one source |
| Distance | added up when every part has one and they are all runs or none is; otherwise left out, so a run combined with lifting does not read as a very slow run | from one source |
| RPE | average of the rated parts, weighed by time | from one source |
| Heart rate | average weighed by time, if measured for at least half of it; the highest maximum | from one source |
| Speed, cadence, power | left out | from one source |
| Start | the earliest part's | from one source |
| Sets and structure | all of them | one source's; the others go to the recycle bin with theirs |

"From one source" is the athlete's own log where it has a value, otherwise the import's, as when a recording is linked to a log.

- **Auth:** Required
- **Rate limit:** `workout` category, 10/min
- **Body:** `{ newWorkout: InsertWorkoutLog, deleteWorkoutIds: string[] (1-10), skipPlanDayIds?: string[] (max 10), sameSession?: boolean }` — `sameSession` says the sources record one session twice (a typed log and its import) rather than being parts of one workout; `newWorkout` takes the same client-facing fields as `POST /api/v1/workouts` (no `planId` or device provenance); its `planId` is derived from its `planDayId`
- **Response:** `201` Created `WorkoutLog`
- **Errors:** `404` when a source or the kept `planDayId` is not the caller's; `400` when a source is linked to a plan day that is neither the kept one nor in `skipPlanDayIds`, or when `newWorkout.date` is past the athlete's own tomorrow (the create rule; checked before anything is written). Days in `skipPlanDayIds` (other than the kept one) are marked `skipped`, unless another workout is still on them. When a source had an adherence snapshot, the merged workout is measured against the day it keeps.

### GET /api/v1/workouts/unstructured

List workouts that have no parsed exercise sets and a non-blank `mainWorkout` (candidates for reparsing), unpaginated and in no set order. A plan-day log a Strava auto link created (`autoLinkedLogStillPrescription()` in `server/storage/workouts.ts`), linked still or since unlinked, is left out whatever its text: its main text is the plan's prescription, not what was done. (One an auto link made before migration `0120` carries no `auto_link_recording_only` marker, so it is left out only while its link stands.)

- **Auth:** Required
- **Rate limit:** `workoutList` category, 60/min
- **Response:** `WorkoutLog[]`

### POST /api/v1/workouts/:id/reparse

Re-parse a single workout's text into structured exercise sets using the configured text AI provider. The text parsed is the log's stored prescription (`prescribedMainWorkout`/`prescribedAccessory`, falling back to `mainWorkout`/`accessory`), or the body's replacement for either. Writes the parsed sets through; responds `422 PARSE_WRITE_THROUGH_REQUIRED` when parsing produces no persisted sets. A successful reparse replaces every logged set, so it then recomputes a plan-linked log's adherence columns and, when AI coaching is on, re-queues the auto-coach, as a set edit does (C32); `/reparse-from-image` does the same.

- **Auth:** Required (user must own the workout)
- **Rate limit:** `reparse` category, 5/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Body:** Optional `{ prescribedMainWorkout?: string | null, prescribedAccessory?: string | null }` (each at most 50,000 characters; unknown keys are `400`). A field sent here replaces the stored prescription text, and is saved only when the parse succeeds.
- **Response:** `{ exercises: ParsedExercise[], saved: true, setCount: number, rejectedCount: number, rejectionReasons: string[] }` (or `404` when the workout is not the caller's)

### POST /api/v1/workouts/batch-reparse

Re-parse all unstructured workouts for the current user — the same set `GET /api/v1/workouts/unstructured` lists, with no cap on how many, in chunks of five with at most three AI calls in flight. A plan-day log a Strava auto link created, linked still or since unlinked, is skipped whatever its text, as in `GET /api/v1/workouts/unstructured`, so the prescription is never parsed in as performed sets.

- **Auth:** Required
- **Rate limit:** `batchReparse` category, 2/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Response:** `{ total: number, parsed: number, failed: number }`

### GET /api/v1/workouts/migration/reviews

List assisted-migration backfill reviews for the current user.

- **Auth:** Required
- **Rate limit:** `migrationReviews` category, 20/min
- **Query:** `ownerType?` (`workoutLog` | `planDay`), `ownerId?` — must be supplied together
- **Response:** Backfill review rows, most recently updated first — up to 100, or at most the one row for the given owner

### POST /api/v1/workouts/migration/backfill

Run an assisted-migration backfill pass for the current user. It parses set-less logs from the last 90 days and set-less plan days scheduled after today (both dates by the server's UTC day) from their main workout and accessory, with whitespace trimmed (the characters JavaScript's `trim()` removes), skipping a log or day with no text left and a plan-day log a Strava auto link created (as in `GET /api/v1/workouts/unstructured`). A pass reads at most 25 logs, most recent first, and 25 plan days, soonest first, and parses the set-less ones among them one at a time (`runAssistedMigrationBackfill()` in `server/services/assistedMigrationService.ts`).

- **Auth:** Required
- **Rate limit:** `migrationBackfill` category, 2/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Response:** `{ queued: number, processed: number }` — candidates sent to the parser, and how many got sets
- **Side effects:** parsed rows are written in kg/km and stamped so. Each candidate gets a review row: `resolved` (`auto_resolved`) when every parsed exercise has confidence 70 or more, otherwise `needs_manual_review` (`low_confidence_conversion`, `parse_returned_no_rows` or `parse_error`).

### POST /api/v1/workouts/migration/reviews/resolve

Resolve a single assisted-migration backfill review.

- **Auth:** Required
- **Rate limit:** `migrationReviewResolve` category, 20/min
- **Body:** `{ ownerType: "workoutLog" | "planDay", ownerId: string (max 128), action: "accept" | "reject" | "edit", reason?: string | null (max 500) }`
- **Response:** `{ ok: true }` (or 404 when the workout or plan day is not the caller's). `accept` and `edit` set the review `resolved`, `reject` sets it `needs_manual_review`; the review row is created if there is none, and `reason` replaces the stored one.

---

## Custom Exercise Routes

**File:** `server/routes/workouts/workoutsCrud.routes.ts`

### GET /api/v1/custom-exercises

List all custom exercises defined by the current user.

- **Auth:** Required
- **Rate limit:** `customExercise` category, 60/min
- **Response:** `CustomExercise[]`

### POST /api/v1/custom-exercises

Create or upsert a custom exercise.

- **Auth:** Required
- **Rate limit:** `customExercise` category, 20/min
- **Body:** `{ name: string, category?: string }` — `name` trimmed, 1–100 characters; `category` at most 50, defaulting to `"conditioning"`
- **Validation:** `createCustomExerciseSchema` (`insertCustomExerciseSchema` without `userId`)
- **Response:** `200` with the `CustomExercise`. A name the athlete already has (same exact name) is updated in place, and its category is overwritten — with `"conditioning"` when the body leaves `category` out.

---

## MAF Test Routes

Tagging a logged run as a MAF (Maximum Aerobic Function) test records a `maf_test_results` row and, when the run carries heart-rate data, a `maf_workout_analysis` compliance row scored against the athlete's current aerobic ceiling. **Files:** `server/routes/workouts/workoutsMaf.routes.ts`, `server/services/mafTestService.ts`.

### POST /api/v1/workouts/:id/maf-test

Tag an already-logged run as a MAF test.

- **Auth:** Required
- **Rate limit:** `mafTest` category, 20/min
- **Body:** `{ protocolType?: string (≤120), notes?: string (≤2000), metrics?: { avgHeartRate?, maxHeartRate?, durationSeconds?, distanceMeters? } }` — every metric is nullable and optional; an omitted field keeps the auto-pulled value, an explicit `null` clears it. `maxHeartRate` may not be below `avgHeartRate`. Without `protocolType`, one is inferred from the duration.
- **Response:** `{ testResult, analysis }` (`analysis` is `null` without an average heart rate) — `201` on first tag; `200` with the existing record, untouched and ignoring the body, when the workout is already tagged
- **Errors:** `400` (validation, or `VALIDATION_ERROR` when the athlete is not on the MAF Method training style with a computed ceiling), `404` (workout not found)

### PATCH /api/v1/workouts/:id/maf-test

Apply manual HR / duration / distance corrections to a tagged test and recompute its compliance analysis against the athlete's current ceiling.

- **Auth:** Required
- **Rate limit:** `mafTest` category, 20/min
- **Body:** same shape as the `POST`; omitted metrics keep their stored values, and clearing `avgHeartRate` drops the compliance analysis
- **Response:** `{ testResult, analysis }`
- **Errors:** `400` (validation, or not on the MAF Method style with a computed ceiling), `404` (workout not tagged)

### DELETE /api/v1/workouts/:id/maf-test

Untag a workout, removing its MAF test and compliance analysis, so an accidental tag can be undone from the review surface.

- **Auth:** Required
- **Rate limit:** `mafTest` category, 20/min
- **Response:** `{ success: true }`
- **Errors:** `404` (workout not tagged)

### GET /api/v1/maf-tests

MAF test history and compliance trend, for the trend charts and the coach.

- **Auth:** Required
- **Rate limit:** `mafTest` category, 60/min
- **Response:** `{ tests, analysis, workoutDates }` — up to 200 rows each, most recently tagged first; `workoutDates` maps each tagged workout's id to its date (YYYY-MM-DD), which the charts date a test by instead of when it was tagged

---

## Training Plan Routes

**Files:** `server/routes/plans.ts`; the missed-session recovery routes are in `server/routes/planRecovery.ts`

### GET /api/v1/plans

List all training plans for the current user.

- **Auth:** Required
- **Rate limit:** `planRead` category, 60/min
- **Response:** `TrainingPlan[]` — every plan, including pending and failed generations: live plans before retired ones, then latest `startDate` first (unscheduled plans last)

### GET /api/v1/plans/:id

Get a training plan with all its days.

- **Auth:** Required
- **Rate limit:** `planRead` category, 60/min
- **Response:** `TrainingPlanWithDays` — days ordered by week, then Monday to Sunday (or 404)

### POST /api/v1/plans/import

Import a training plan from CSV content.

- **Auth:** Required
- **Rate limit:** `planImport` category, 5/min
- **Body:** `{ csvContent: string, fileName?: string, planName?: string }`
- **Body limit:** 1MB (elevated from default 100kb, so any CSV the schema accepts fits once JSON-encoded)
- **Validation:** `importPlanRequestSchema` (csvContent 1–100,000 chars; `fileName` and `planName` at most 255)
- **Response:** `200` with the `TrainingPlanWithDays`, unscheduled (follow with [`POST /api/v1/plans/:planId/schedule`](#post-apiv1plansplanidschedule)). The plan is named `planName`, else `fileName` without `.csv`, else "Imported Plan". Nothing is written until every row has passed the checks below.
- **Errors:** `400` `INVALID_CSV` — the CSV's own row problem when the import names one (no rows, a Week below 1, no valid week numbers, an unrecognised Day, a span over 52 weeks, no rows with both a Week and a Day), otherwise a generic "Failed to parse CSV content" message

### POST /api/v1/plans/sample

Create the built-in sample Hyrox training plan. Onboarding passes the goal the athlete picked and any race date they gave, so a template plan keeps them (the coach reads the plan's goal); the Timeline sends an empty body.

- **Auth:** Required
- **Rate limit:** `planSample` category, 5/min
- **Body (optional):** `{ goal?: string (max 500), raceDate?: "YYYY-MM-DD" }`
- **Validation:** `createSamplePlanSchema`. A `raceDate` already past returns `400`: it would make every day of the template post-race recovery, and no route edits a plan's race date afterwards. The schema cannot see the athlete's timezone, so the earliest date it takes is the day before today in UTC (CL9, `docs/CODEBASE_ANALYSIS_2026-10-03.md`). A `raceDate` that is not a real calendar day (`2026-13-45`, `2026-02-30`) also returns `400` ("Race date must be a real calendar date"); each bad date gets one issue. Onboarding's race-date field refuses a typed past date, or one that is not a real day (the browser's date field takes a five-digit year), before it gets here, and the wizard re-checks it against today when Continue is pressed.
- **Response:** `TrainingPlanWithDays` (unscheduled; follow with [`POST /api/v1/plans/:planId/schedule`](#post-apiv1plansplanidschedule))

### POST /api/v1/plans/generate

Kick off an **asynchronous** AI training-plan generation. The request creates a _pending_ plan immediately, enqueues a background `plan-generation` job (see [Integrations — Job Queue](integrations.md#job-types)), and returns the stub so the client can poll for completion.

- **Auth:** Required
- **Rate limit:** `planGenerate` category, 3/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Body:** `GeneratePlanInput` — `{ goal: string (1-500), experienceLevel: "beginner" | "intermediate" | "advanced", startDate: "YYYY-MM-DD", endDate: "YYYY-MM-DD", endDateIsRaceDate?: boolean (default true), daysPerWeek?: number (2-7, default 5), restDays?: weekday names, focusAreas?: string[] (max 10, each max 100), injuries?: string (max 500), supersedePlanIds?: string[] (max 5) }`. There is no weeks or race-date field: the plan's length is derived from the `startDate` to `endDate` span and must come to 1-24 weeks, and `endDateIsRaceDate` says whether `endDate` is the race the plan peaks for (it is then stored as the plan's `raceDate`, and the span is counted through the week that holds the race). `endDate` must be after `startDate`.
- **Validation:** `generatePlanInputSchema`
- **Response:** `202 Accepted` with the pending `TrainingPlan` stub (named `AI Plan: <goal>`, with `days: []`). Poll [`GET /api/v1/plans/:id/generation-status`](#get-apiv1plansidgeneration-status) for progress. If the job cannot be enqueued, the stub is marked `failed` (so it does not hold the in-flight slot) and the request fails with a `500`.
- **`supersedePlanIds?: string[]`** (max 5): plans the athlete is switching away from. They are retired **only** once this plan generates successfully, atomically with the flip to `ready`, and effective from the later of the new plan's start date and today. A failed or timed-out generation retires nothing, so the athlete is never left without an active plan.
- **`injuries?: string`** (max 500): the wizard's box. When present it goes on the [athlete card](#athlete-fact-routes) before the job is queued, a fact per sentence or line (category `constraint`, source `plan_generation`); a sentence already on the card is re-confirmed, and the older free-text note (`users.training_constraints`) the box arrives prefilled with is cleared once all of it fits. An empty string adds nothing and still clears the note. Best effort: a failed card write is logged and never fails the request. The plan is written around the card's active facts plus any sentence of the box the 20-fact cap left off; a sentence matching a retired fact stays out. Without `injuries` (an older client), the older note is read instead.
- **`409 PLAN_GENERATION_IN_PROGRESS`:** Returned when the user already has a generation in flight (`hasInFlightPlanGeneration`, backed by the `uq_training_plans_user_in_flight` unique index for two requests that race past the check), so rapid re-submits (triple-clicks, retries) can't enqueue parallel jobs that each burn AI budget and race to write the same user's plans.

### GET /api/v1/plans/:id/generation-status

Poll the status of an asynchronous plan generation.

- **Auth:** Required
- **Rate limit:** `planStatus` category, 60/min
- **Response:** `{ planId: string, generationStatus: "pending" | "generating" | "ready" | "failed", error?: string }` (404 when the plan is not found)
- **`error` is a client-safe message, never a raw exception.** Only messages from
  the app's own `AppError` (already written for users) and the server's own fixed
  messages (the job could not be started, AI processing was turned off) are surfaced; anything
  else — provider, database driver or HTTP-layer text, which can name internal
  hosts, models or query fragments — is replaced with a generic
  "Plan generation failed unexpectedly. Please try again." The full error still
  goes to the logs and Sentry, which is where triage happens.

### PATCH /api/v1/plans/:id

Rename a training plan.

- **Auth:** Required
- **Rate limit:** `planUpdate` category, 20/min
- **Body:** `{ name: string }` (trimmed, 1-255 chars)
- **Response:** Updated `TrainingPlan` (or 404)

### PATCH /api/v1/plans/:id/goal

Update a training plan's goal.

- **Auth:** Required
- **Rate limit:** `planUpdate` category, 20/min
- **Body:** `{ goal: string | null }` (max 500 chars; `goal` is required, `null` clears it)
- **Response:** Updated `TrainingPlan` (or 404)

### PATCH /api/v1/plans/:id/retirement

Archive a training plan from a date, or restore it.

- **Auth:** Required
- **Rate limit:** `planUpdate` category, 20/min
- **Body:** `{ retiredOn: string | null }` — an ISO `YYYY-MM-DD` that is a real calendar day, or `null` to restore
- **Response:** Updated `TrainingPlan`
- **`404`:** Plan not found (or not the caller's)
- **`409 PLAN_OVERLAP`:** Returned on a restore that would leave two live plans covering the same days — the state the lifecycle column exists to prevent. The message names the plan in the way.

`retiredOn` is a half-open cutoff: the plan stays the athlete's active plan for
every date before it. It is clamped forward to the athlete's own local today, so
a back-dated value is accepted but takes effect from today — a past cutoff would
strand days the missed-day sweep has already written, which `missed → planned`
forbids undoing.

### PATCH /api/v1/plans/:planId/days/:dayId

Update a plan day. Despite the path, `:planId` is not checked: the day is looked up by `dayId` and the caller's `userId`.

- **Auth:** Required
- **Rate limit:** `planDayUpdate` category, 20/min
- **Body:** Partial plan day (focus, mainWorkout, accessory, notes, scheduledDate, expectedDurationMin, expectedRpe, plannedTimeOfDayMin, priority); `scheduledDate` is a real `YYYY-MM-DD` calendar day or `null`
- **Validation:** `updatePlanDayRouteSchema` (`expectedDurationMin` 1–600, `expectedRpe` 1–10, `plannedTimeOfDayMin` 0–1439)
- **Response:** Updated `PlanDay` (or `404 "Day not found"`). A body with nothing to change returns the day as it is.

A new `scheduledDate` also rewrites the day's `weekNumber` and `dayName` to
match (on a plan that has a start date), and is recorded as the athlete's own move for the coach's record of plan
changes. `weekNumber` and `dayName` themselves are stripped from the body.

`priority` is the session's tier — `"key" | "supporting" | "optional"`, or
`null` to go back to the tier inferred from the day's title.

`status` and `skipReason` are **not** accepted here — use
[`PATCH /api/v1/plans/days/:dayId/status`](#patch-apiv1plansdaysdayidstatus),
which enforces the legal status transitions. The AI-provenance columns
(`aiSource`, `aiRationale`, `aiInputsUsed`, `aiNoteUpdatedAt`) and the recovery
record (`recovery`, `missedOn`, `recoveryUndo`) are server-managed and are likewise stripped
from the body;
writing `aiNoteUpdatedAt` directly would have let a client bypass the
coach-note regeneration cooldown. `updatePlanDaySchema`
remains the internal write surface used by the coach and suggestion services.

### PATCH /api/v1/plans/days/:dayId

Update a plan day (`updatePlanDayWithCleanup` in `server/services/planService.ts`). It cannot change `status` directly and does not touch linked workout logs; it differs from the scoped route above only in what an actual `scheduledDate` change does: it queues a debounced `auto-coach` run, and it folds a missed session moved forward.

- **Auth:** Required
- **Rate limit:** `planDayUpdate` category, 20/min
- **Body:** Same client-writable fields as the scoped route above (`updatePlanDayRouteSchema`)
- **Response:** Updated `PlanDay` (or `404 "Day not found"`). A body with nothing to change returns the day as it is.

Moving a missed session to today or later makes it planned again and records
it as folded (`recovery: "folded"`, `missedOn` = the date it was missed, and a
`recoveryUndo` record), the same as folding it through
[missed-session recovery](#get-apiv1plansdaysdayidrecovery) — so it can be
undone the same way.

### PATCH /api/v1/plans/days/:dayId/status

Update only the status, scheduled date and/or skip reason of a plan day.

- **Auth:** Required
- **Rate limit:** `planDayStatus` category, 20/min
- **Body:** `{ status?: "planned" | "completed" | "missed" | "skipped", scheduledDate?: string | null, skipReason?: "ill" | "injured" | "schedule" | "low_energy" | null }` (`scheduledDate` a real `YYYY-MM-DD` calendar day)
- **Response:** Updated `PlanDay` (or `404`). A body with nothing to change (empty, or only `skipReason`) returns the day as it is.
- **Transitions:** `planned` → `completed` / `skipped` / `missed`; `completed` →
  `planned` / `skipped`; `missed` → `completed` / `planned`; `skipped` →
  `planned` / `completed`; the same status again is always allowed. Any other
  change is `400 VALIDATION_ERROR` ("Invalid plan-day status transition").
- **Notes:** `skipReason` is only meaningful alongside `status: "skipped"` — any
  other status clears it. With `status: "skipped"`, omitting the key leaves an
  existing reason untouched and sending `null` clears it; without a `status` the
  key is ignored. Sending `scheduledDate` without `status` takes the reschedule
  path and skips the status-transition check; on that path, moving a missed day to
  today or later folds it, as on `PATCH /api/v1/plans/days/:dayId` (a date sent
  with a `status` does not fold).
  A status change away from `missed` clears a let-go (`recovery: "let_go"`).
- **Leaving `completed`** (reopening) copies the newest linked workout log's text
  and sets back onto the day and hard-deletes that log (it does not go to the
  recycle bin); a Strava recording on it gets its own standalone row back, with
  any sets the athlete had typed on that import, and any other logs linked to the
  day are unlinked, keeping their data. A log that is itself a recording (a Garmin
  or Health Connect import, or a standalone Strava one, attached with
  `PATCH /workouts/:id/plan-day`) is only ever unlinked: it is never copied onto
  the day or deleted, and with nothing else linked the day's text and sets stay as
  they were.
- **Side effects:** a change of date is recorded as the athlete's move; a status
  of `completed` or a change of date queues an `auto-coach` run.

### GET /api/v1/plans/days/:dayId/recovery

What each way forward for a missed session would do to the plan
(`getMissedSessionRecoveryPreview` in `server/services/missedRecovery`). The
preview is computed from the athlete's own timeline, in their timezone, read
across the missed session's week and the weeks of the days it could move to.

- **Auth:** Required
- **Rate limit:** `planDayRecoveryRead` category, 60/min
- **Response:** `MissedSessionRecoveryPreview` (`shared/schema/types/recovery.ts`):
  - `priority` — the session's tier; `session` — its length and RPE: the
    athlete's saved numbers, else the exercise table's estimate, else a length
    the workout text states ("40 min easy", "1h30", "15 min easy, 3 x 8 min
    with 2 min jog, 10 min easy" — read only when every part of the text is
    timed, `shared/sessionTextDuration.ts`), else an assumed hour
    (`estimated: true`). The sessions around it are sized the same way
  - `fold` / `shorten` — `{ available, unavailableReason, suggestedDate, targets }`,
    one target per day it could move to (today and the next six days, inside the
    plan, before the shakeout day that precedes race day, outside absences).
    `suggestedDate` is the option's best day: the recommendation's own day for
    the recommended option, otherwise
    the best day without cautions (then without severe ones), where sooner,
    same-week and lighter days rank higher. Each target lists the sessions
    already on that day and the option's `impact`: the day's minutes after the
    move, each changed week's minutes, load (UTSS) and key sessions before and
    after, and `notes` (`stacked_key`, `back_to_back_key`, `hard_neighbor`,
    `long_day`, `week_jump`, `race_close` cautions; `optional_on_day`,
    `blocks_not_trimmed`, `not_trimmable` tips). `shorten` also carries the
    shortened `durationMin`, `keptFraction` and the per-exercise `changes`.
  - `letGo.impact` — the same impact for leaving the session where it is.
    When the athlete has the AI coach on it also carries `followOn`: what
    staying missed changes in the sessions after it, one plain sentence per
    weighted lift ("Tuesday's Back Squat will repeat 5x5 @ 100 kg instead of
    climbing to 102.5 kg.") and for its long run ("Sunday's Long Run will
    repeat 9 km instead of climbing to 10 km."), from the plan adaptation's own rule
    (`previewMissedSessionFollowOn`). "Will repeat" before a coach pass has
    followed the miss, "stays at" once one has. Absent when nothing is held
  - `recommendation` — `{ action, targetDate, reason }`, chosen by tier: an
    optional session is let go; a key one is folded into a day with no
    cautions, else shortened onto a day without a severe one (`race_close`,
    `stacked_key`, `back_to_back_key`), else let go; a supporting one is folded
    only into a caution-free day in its own week, else shortened onto a
    caution-free day, else let go. A session missed again after a move is let
    go unless it is key and a shorter version still fits
- **`404`:** Plan day not found, unscheduled, or not the caller's
- **`409 CONFLICT`:** The day isn't missed (including a past day an absence
  excuses), is a rest day, or falls on or after its plan's retirement date

Folding and shortening are unavailable (`available: false`, only letting go is
offered) for a session missed more than seven days ago, a race-week day, or
when no day in the window qualifies.

### POST /api/v1/plans/days/:dayId/recovery

Carry out the athlete's choice for a missed session
(`applyMissedSessionRecovery`).

- **Auth:** Required
- **Rate limit:** `planDayRecovery` category, 20/min
- **Body:** one of `{ action: "fold", targetDate }`, `{ action: "shorten", targetDate }`,
  `{ action: "let_go" }`, `{ action: "reopen" }`
- **Validation:** `applyMissedRecoverySchema`
- **Response:** `{ day: PlanDay }`
- **`400`:** `targetDate` is not one of the preview's targets
- **`404`:** Plan day not found
- **`409 CONFLICT`:** Same as the preview for `fold`, `shorten` and `let_go` (`reopen` skips those checks); also when the chosen option is
  unavailable, when `reopen` targets a day with no decision to take back (or a
  moved session that has since been logged or missed again), or when the day
  changed (status, date or recovery) between reading and writing

- `fold` moves the session to `targetDate` as planned, with `recovery: "folded"`
  and `missedOn` set to the date it was missed. It records what it changed in
  `recoveryUndo`, as `shorten` does.
- `shorten` does the same with `recovery: "shortened"` and cuts the prescription
  to about 60%: the last sets of each exercise are dropped (the lightest first
  when they differ in weight), a continuous effort is scaled down at its own
  pace, and so is each part of a run written as several of different lengths,
  and timed structure blocks are left alone. When the
  table can't show the cut, `expectedDurationMin` is pinned to the shorter
  length and the notes gain a line saying how much of the session to do.
- `let_go` leaves the session on its day as `missed` with `recovery: "let_go"`;
  it drops out of the missed-workout reminder, the weekly review lists it as
  let go rather than missed, and the coach is told not to add it back. Like a
  declared absence, it leaves the missed count and every completion and
  adherence rate: the weekly summary email (which notes it separately), Avg
  Adherence, the weekly review's plan tile ("N let go"), the coach's training
  stats and the coach panel's completion rate. (A rest day is in none of them
  either: there is no session on it to do or miss.)
- `reopen` takes a decision back. A let-go reopens where it is; a session that
  had already been moved once before it was let go comes back as moved
  (`recovery: "folded"`), so the planner doesn't chase it as if it had never
  been. A fold or shorten, while the session is still planned, goes back to the
  day it was missed on with the state it had there (usually `missed` and
  undecided, so the card asks again), and a shorten's cut is reversed: dropped
  sets come back, and scaled values, the pinned length and the notes line
  return where the athlete hasn't changed them since. The undo it replaced
  becomes current, so a session moved twice goes back one move at a time.

The move and the prescription change are written in one transaction, guarded on
the day's status, date and recovery. `fold`, `shorten` and undoing either queue
a debounced `auto-coach` run.

### DELETE /api/v1/plans/:id

Delete a training plan and all its days (cascade). The plan, its days and their prescribed sets are snapshotted into the [recycle bin](#recycle-bin-routes) first; workout logs that pointed at the plan stay on the timeline as unplanned sessions and are re-linked on restore.

- **Auth:** Required
- **Rate limit:** `planDelete` category, 10/min
- **Response:** `{ success: true, recycleBinItemId: string }` (or 404)

### DELETE /api/v1/plans/days/:dayId

Delete a single plan day. Snapshotted into the [recycle bin](#recycle-bin-routes) first; a workout logged against the day keeps its log (unlinked) and is re-linked on restore.

- **Auth:** Required
- **Rate limit:** `planDayDelete` category, 10/min
- **Response:** `{ success: true, recycleBinItemId: string }` (or 404)

### POST /api/v1/plans/:planId/schedule

Schedule a plan by assigning dates to its days from a given start date. Week 1 is the Monday-anchored week that contains `startDate`, so every day keeps its weekday. No session is placed before `startDate`: a week-1 day that would land earlier is left unscheduled (`scheduledDate: null`, off the timeline) instead of back-dated into the past, where it would read as missed. A day the athlete already completed, skipped or logged a workout against always gets a date, even one before `startDate`, so it stays on the timeline. Weeks count from the plan's lowest week number. A missed or skipped day that moves to a new date on or after the athlete's today goes back to `planned`. The plan's own `startDate` is week 1's Monday; its `endDate` is the last scheduled day. A plan with no days returns success and writes nothing.

- **Auth:** Required
- **Rate limit:** `planSchedule` category, 10/min
- **Body:** `{ startDate: "YYYY-MM-DD" }`
- **Validation:** `schedulePlanRequestSchema`
- **Response:** `{ success: true }`; 404 for a plan the athlete does not own; 400 `NO_SESSIONS_AFTER_START` when every session of a one-week plan falls before `startDate`

### GET /api/v1/plans/days/:dayId/sets

List the exercise sets for a plan day. With `?includeStructure=true`, also returns structure blocks (and derives missing sets from structure when needed).

- **Auth:** Required
- **Rate limit:** `planDaySet` category, 60/min
- **Query:** `includeStructure?` (`"true"`)
- **Response:** `ExerciseSet[]`, or `{ exerciseSets, structureBlocks }` when `includeStructure=true` (or 404)

### POST /api/v1/plans/days/:dayId/sets

Add a single exercise set to a plan day.

- **Auth:** Required
- **Rate limit:** `planDaySet` category, 60/min
- **Body:** `addExerciseSetBodySchema`
- **Response:** `201` Created exercise set (or 404)

### PATCH /api/v1/plans/days/:dayId/sets/:setId

Update a single exercise set on a plan day.

- **Auth:** Required
- **Rate limit:** `planDaySet` category, 120/min
- **Body:** `patchExerciseSetBodySchema`
- **Response:** Updated exercise set (or 404); `409 CONFLICT` on a stale `expectedVersion`, as on [`PATCH /api/v1/workouts/:id/sets/:setId`](#patch-apiv1workoutsidsetssetid). Plan-day set writes are the prescription, so unlike workout-log set writes they recompute nothing downstream.

### PATCH /api/v1/plans/days/:dayId/set-order

Save the order of every exercise set on a plan day in one transaction; behaves as [`PATCH /api/v1/workouts/:id/set-order`](#patch-apiv1workoutsidset-order), scoped to the day's sets.

- **Auth:** Required
- **Rate limit:** `setOrder` category, 30/min
- **Body:** `{ setIds: string[] }` (`exerciseSetOrderBodySchema`)
- **Response:** The day's exercise sets in their new order (or 404); `409` (`CONFLICT`) when `setIds` does not name exactly the day's sets

### DELETE /api/v1/plans/days/:dayId/sets/:setId

Delete a single exercise set from a plan day.

- **Auth:** Required
- **Rate limit:** `planDaySet` category, 60/min
- **Response:** `{ success: true }`, also when the set no longer exists; `404` only when the set is the caller's but on a different plan day or workout

### PATCH /api/v1/plans/days/:dayId/structure

Replace the structure blocks of a plan day, moving the rows that follow any renumbered step in the same transaction.

- **Auth:** Required
- **Rate limit:** `planDaySet` category, 60/min
- **Body:** `{ structureBlocks?: StructureBlock[], relinks?: StructureSetRelink[] }` (`relinks` only beside `structureBlocks`; a non-empty `relinks` otherwise returns `400`)
- **Response:** `{ exerciseSets, structureBlocks }`, the day's rows and blocks as saved (or 404)

`relinks` behave as on [`PATCH /api/v1/workouts/:id`](#patch-apiv1workoutsid), scoped to this day's rows. As there, a non-empty `relinks` without `structureBlocks` returns `400` (`VALIDATION_ERROR`) and nothing is written; it used to fall through to a `[]` default and clear the day's blocks (CL15, `docs/CODEBASE_ANALYSIS_2026-10-03.md`). A body with neither (`{}`, or `relinks: []` alone) still saves `[]` and clears the day's blocks, as older clients expect. Saves of one day's blocks are serialized by a row lock on the plan day. Non-empty `structureBlocks` still require `EMOM_BUILDER_ENABLED` (`403` `EMOM_BUILDER_DISABLED` otherwise).

### POST /api/v1/plans/days/:dayId/reparse

Re-parse a plan day's `mainWorkout`/`accessory` text into structured exercise sets, replacing existing prescribed rows. Responds `422 PARSE_WRITE_THROUGH_REQUIRED` when parsing produces no persisted sets; the day's sets and structure are then left as they were (a replacement that would leave none is rolled back, as on the workout reparse).

- **Auth:** Required
- **Rate limit:** `planDayReparse` category, 5/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Body:** Optional `{ mainWorkout?: string | null, accessory?: string | null }` (unknown keys are `400`; unlike the workout reparse, the text has no length cap). A field sent here is parsed in place of the day's stored text and written to the day only when the parse produces sets (a `null` `mainWorkout` is stored as `""`).
- **Response:** `{ exercises, saved: true, setCount, rejectedCount, rejectionReasons }` (or 404)
- **AI errors:** answered by the route rather than the global handler — an `AppError` keeps its status and code (`AI_UNAVAILABLE` becomes `502 AI_UPSTREAM_FAILURE`); a raw provider error is classified as `429 AI_QUOTA_EXCEEDED`, `400 AI_INVALID_INPUT`, `502 AI_UPSTREAM_FAILURE` (provider unavailable) or `502 AI_ERROR`; a non-AI failure is `500 INTERNAL_ERROR` ("Failed to parse plan day"). The photo route below does the same.

### POST /api/v1/plans/days/:dayId/reparse-from-image

Photo sibling of `/reparse` — re-parse a plan day's prescribed exercises from an uploaded image. Same replace semantics.

- **Auth:** Required
- **Rate limit:** `planDayReparse` category, 5/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Body:** `{ imageBase64, mimeType }` (image at most 10 MB; the route's JSON body limit is 10 MB)
- **Response:** Same shape as `/reparse` (or 404)

### POST /api/v1/plans/days/:dayId/coach-note/regenerate

Manually refresh the AI coach note (`ai_rationale`) for a planned day. The service enforces a 30-second cooldown, counted from the note's `aiNoteUpdatedAt`, which the auto-coach also writes. A day that is not the caller's is `404`.

- **Auth:** Required
- **Rate limit:** `coachNoteRegenerate` category, 10/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Response:** `{ planDayId, aiRationale, aiNoteUpdatedAt }` — the new note, not the whole plan day — or `429 COOLDOWN` with `retryAfterMs` (and a `Retry-After` header) when called inside the cooldown window

---

## Timeline Annotation Routes

**File:** `server/routes/timelineAnnotations.ts`

User-authored bands spanning `[startDate, endDate]` that annotate injury, illness, travel, or rest periods on the Timeline and as shaded bands on Analytics charts. The DB layer (`timeline_annotations` table) enforces `type IN ('injury','illness','travel','rest')` and `end_date >= start_date`. Per-user ownership is enforced at the storage layer — mismatched IDs silently return 404 to avoid leaking existence.

### GET /api/v1/timeline-annotations

List all annotations for the authenticated user, ordered by `startDate` ASC.

- **Auth:** Required
- **Rate limit:** `annotations` category, 60/min
- **Response:** `TimelineAnnotation[]`

### POST /api/v1/timeline-annotations

Create a new annotation.

- **Auth:** Required
- **Rate limit:** `annotations` category, 20/min
- **Body:** `{ startDate: "YYYY-MM-DD", endDate: "YYYY-MM-DD", type: "injury" | "illness" | "travel" | "rest", note?: string }` (both dates real calendar days; `note` max 500 chars)
- **Validation:** `insertTimelineAnnotationSchema` (Zod), with a `.refine` that `endDate >= startDate` when both dates are present
- **Response:** `201 TimelineAnnotation`

### PATCH /api/v1/timeline-annotations/:id

Partially update an annotation. The handler fetches the existing row, merges the partial over it, and re-checks the date bounds before writing so a single-field PATCH cannot slip an invalid range past Zod.

- **Auth:** Required
- **Rate limit:** `annotations` category, 20/min
- **Body:** Partial `{ startDate?, endDate?, type?, note? }`
- **Validation:** `updateTimelineAnnotationSchema`
- **Response:** `TimelineAnnotation` (or 404 when the id doesn't belong to the user); `400 VALIDATION_ERROR` when the merged `endDate` falls before the merged `startDate`

### DELETE /api/v1/timeline-annotations/:id

Delete an annotation.

- **Auth:** Required
- **Rate limit:** `annotations` category, 20/min
- **Response:** `{ success: true }` (or 404 when the id doesn't belong to the user)

---

## Athlete Fact Routes

**File:** `server/routes/athleteFacts.ts`

The athlete card (coach-memory spec, Path C): short statements that are true every week, read by every coach prompt and the plan generator (see [Database → athlete_facts](database.md#athlete_facts)). No `aiConsent` or `aiBudget`: these routes call no model, and an athlete can record a fact with the AI coach off; consent applies where facts are read. Writes go through the per-athlete training-context cache invalidation like any other `/api/v1` write.

### GET /api/v1/athlete-facts

Every fact the athlete has, retired ones included, oldest first.

- **Auth:** Required
- **Rate limit:** `athleteFacts` category, 60/min
- **Response:** `AthleteFact[]`, with the active-fact cap (20) in the `X-Max-Active-Facts` header

### POST /api/v1/athlete-facts

Add a fact. One the athlete already has (same server-derived key) is re-confirmed instead: active again, the new wording and category, review date 90 days after their own today.

- **Auth:** Required
- **Rate limit:** `athleteFacts` category, 20/min
- **Body:** `{ fact: string (1-140 chars, trimmed), category: "constraint" | "equipment" | "schedule" | "preference" | "other", source?: "athlete" | "chat" }` (`createAthleteFactSchema`; `chat` marks a coach proposal the athlete saved, and the server's own sources can't be sent)
- **Response:** `201 AthleteFact` when added, `200 AthleteFact` when re-confirmed; `409 ATHLETE_FACT_LIMIT` when 20 facts are already active

### POST /api/v1/athlete-facts/import

Move the older free-text "Injuries & Limitations" note (`users.training_constraints`) into the card, a fact per sentence or line (category `constraint`, source `plan_generation`). The note is cleared only when all of it fits under the cap. The plan wizard's injuries box goes through the same path (see `POST /api/v1/plans/generate`).

- **Auth:** Required
- **Rate limit:** `athleteFacts` category, 20/min
- **Response:** `{ added: number, skipped: number }` (`added` counts re-confirmed facts too)

### PATCH /api/v1/athlete-facts/:id

Change a fact's wording or category, retire or restore it, or confirm it is still true. Confirming (`confirm: true`) and restoring (`active: true`) both set the review date 90 days out.

- **Auth:** Required
- **Rate limit:** `athleteFacts` category, 20/min
- **Body:** `{ fact?, category?, active?: boolean, confirm?: true }`, at least one (`updateAthleteFactSchema`)
- **Response:** `AthleteFact`; `409 ATHLETE_FACT_DUPLICATE` when the new wording is another fact's, `409 ATHLETE_FACT_LIMIT` when restoring past the cap, `404` when the id isn't the athlete's

### DELETE /api/v1/athlete-facts/:id

Delete a fact for good (retiring keeps it).

- **Auth:** Required
- **Rate limit:** `athleteFacts` category, 20/min
- **Response:** `{ success: true }`, or `404` when the id isn't the athlete's

---

## Recycle Bin Routes

**File:** `server/routes/recycleBin.ts`

Deleted workout logs, plan days and training plans are snapshotted into the `recycle_bin_items` table (see [database.md](database.md#recycle_bin_items)) at delete time and can be restored for **90 days**; the `recycleBinPurge` cron removes expired items nightly. Restore re-inserts the record with its original id and re-attaches whatever the delete detached (a workout's plan-day link and MAF analysis, a plan day's logged workouts). Items are scoped to the authenticated user at the storage layer — another user's id, an expired item, or an unknown id all return 404.

The client uses these in two places: an **Undo** action on the delete toast (single item or bulk-delete batch) and the **Recycle bin** tab under Settings (`?tab=recycle-bin`).

While a device-imported workout sits in the bin, the Strava, Garmin and Health Connect syncs treat its activity id as already imported, so the next sync does not re-create the workout the athlete just deleted. After _Delete forever_ or expiry the activity can be imported again if it is still inside the provider's fetch window.

### GET /api/v1/recycle-bin

List the user's restorable items, newest first (capped at 500), without payloads.

- **Auth:** Required
- **Rate limit:** `recycleBin` category, 60/min
- **Response:** `{ items: RecycleBinListItem[], counts: { total, workout_log, plan_day, training_plan } }` where each item is `{ id, entityType, entityId, batchId, label, summary, entityDate, childCount, deletedAt, expiresAt }`

### POST /api/v1/recycle-bin/:id/restore

Restore one item and remove it from the bin.

- **Auth:** Required
- **Rate limit:** `recycleBinMutation` category, 20/min
- **Response:** `{ ok: true, entityType, entityId, batchId, warnings: string[] }` — `warnings` lists anything that could not be put back exactly (e.g. the plan day a workout belonged to no longer exists, so it was restored unplanned)
- **Errors:**
  - `404` — unknown, expired, or another user's item; or, for a plan day, the parent plan has been deleted (restore the plan first)
  - `409 PLAN_OVERLAP` — restoring a live training plan whose dates overlap another live plan (archive that plan first, same rule as [`PATCH /api/v1/plans/:id/retirement`](#patch-apiv1plansidretirement))
  - `409 RECYCLE_BIN_CONFLICT` — a record with the same id or the same Strava, Garmin or Health Connect activity id already exists (a race with a concurrent sync)

### POST /api/v1/recycle-bin/batches/:batchId/restore

Restore every item a single bulk delete produced, all-or-nothing: if any item cannot be restored the whole batch is rolled back and the failure reported.

- **Auth:** Required
- **Rate limit:** `recycleBinMutation` category, 20/min
- **Response:** `{ ok: true, batchId, restored: Array<{ entityType, entityId }>, warnings: string[] }`
- **Errors:** as for single restore; `404` when the batch has no restorable items

### DELETE /api/v1/recycle-bin/:id

Permanently delete one item ("Delete forever").

- **Auth:** Required
- **Rate limit:** `recycleBinMutation` category, 20/min
- **Response:** `{ success: true }` (or 404)

### DELETE /api/v1/recycle-bin

Empty the bin.

- **Auth:** Required
- **Rate limit:** `recycleBinEmpty` category, 5/min
- **Response:** `{ success: true, purgedCount: number }`

---

## Analytics Routes

**File:** `server/routes/analytics.ts`

`GET /personal-records`, `GET /exercise-analytics` and `GET /training-overview` take optional date filtering via query parameters: `?from=YYYY-MM-DD&to=YYYY-MM-DD`. A malformed date is `400 BAD_REQUEST`; a `to` after the athlete's local today (in their `userTimezone`) is clamped to today. These three read training workouts only.

**Coalesced request cache.** Exercise sets, the column-slim sets behind personal records, and workout logs used by these routes pass through three in-memory promise caches (`getExerciseSetsCoalesced`, `getPersonalRecordSetsCoalesced` and `getWorkoutLogsCoalesced`, each built by `createCoalescedCache()` in `server/services/analyticsRouteCache.ts`) keyed by `userId + from + to`. The cache holds the _pending_ promise, so three concurrent requests for the same user/window trigger a single database query. Parameters:

| Knob                  | Value                                                                  | Source                                   |
| --------------------- | ---------------------------------------------------------------------- | ---------------------------------------- |
| TTL                   | 5 minutes (`ANALYTICS_CACHE_TTL_MS`)                                   | `server/constants.ts`                    |
| Max entries per cache | 500 (`MAX_CACHE_SIZE`)                                                 | `server/services/analyticsRouteCache.ts` |
| Eviction              | Expired entries first, then oldest-by-timestamp once over the size cap | `evictStale()` (same file)               |
| Failure behavior      | The rejected promise is evicted so the next caller retries immediately | `.catch` in `createCoalescedCache()`     |

Every workout write drops the athlete's entries from this process's caches before it answers (`invalidateAnalyticsCachesForUser()`), so the refetch that follows a save reads the write rather than the pre-write cache: create, update, plan-day assignment, delete, bulk delete, combine, seed-from-plan, reparse (single, from an image, batch), the assisted-migration backfill, device link and unlink, recycle-bin restore, set edits, reopening a completed plan day, deleting a plan or a plan day, and Strava, Garmin and Health Connect syncs that wrote anything (D10, `docs/CODEBASE_ANALYSIS_2026-10-03.md`). Other app instances keep their own copies until the TTL runs out.

### GET /api/v1/personal-records

Calculate personal records across all exercises.

A record carries the date and workout it was **first** set in: repeating a best
does not move it, so it is not counted again as a new PR in the weekly email or
listed again in the weekly review.

The dates choose which exercises are listed: those trained between `from` and
`to`. Their records are always all-time ones, up to `to`, so a record's date can
be before `from`.

- **Auth:** Required
- **Rate limit:** `analytics` category, 20/min
- **Query:** `from?`, `to?`
- **Response:** `PersonalRecord[]` — max weight, max distance, best time per exercise category

### GET /api/v1/exercise-analytics

Calculate per-exercise analytics (volume, intensity trends).

- **Auth:** Required
- **Rate limit:** `analytics` category, 20/min
- **Query:** `from?`, `to?`
- **Response:** Exercise analytics breakdown

### GET /api/v1/training-overview/summary

The home summary card's payload: only the numbers the card renders, from bounded reads (the distinct completed dates for the streak, the trailing 180 days of logs and sets for this week's count and the station radar). Keyed on the client as a child of the training-overview query so overview invalidations refresh it too.

- **Auth:** Required
- **Rate limit:** `analytics` category, 20/min
- **Response shape:**

  ```ts
  {
    currentStreak: number,
    weeklyCompletedWorkouts: number,
    weeklyGoal: number,
    stationCoverage: { station: string; lastTrained: string | null; daysSince: number | null }[],
    coverageLookbackDays: number, // a station outside the window reports lastTrained: null
  }
  ```

### GET /api/v1/training-overview

Calculate weekly training summaries, category totals, station coverage, and week-over-week deltas. `currentStreak` is the athlete's whole streak up to today, whatever `from` and `to` are.

- **Auth:** Required
- **Rate limit:** `analytics` category, 20/min
- **Query:** `from?`, `to?`
- **Response shape:**

  ```ts
  {
    weeklySummaries: WeeklySummary[],
    workoutDates: string[],
    categoryTotals: { /* per-category totals */ },
    stationCoverage: { /* Hyrox station coverage */ },
    movementPatternCoverage: MovementPatternCoverage[],
    muscleGroupCoverage: MuscleGroupCoverage[],
    currentStreak: number,
    weeklyCompletedWorkouts: number,
    weeklyGoal: number,
    currentStats: {
      totalWorkouts: number,
      avgPerWeek: number,
      totalDuration: number,
      avgDuration: number,
      avgRpe: number | null,
      totalRunningMeters: number,
      avgCompliancePct: number | null,
    },
    // Omitted when no meaningful previous window exists — e.g. the user
    // picked "all time" so `from` is absent.
    previousStats?: {
      totalWorkouts: number,
      avgPerWeek: number,
      totalDuration: number,
      avgDuration: number,
      avgRpe: number | null,
      totalRunningMeters: number,
      avgCompliancePct: number | null,
    },
    // UTSS, ACWR, Form, monotony and the governor's restrictions over the
    // trailing 70-day load window ending on `to` (or today).
    trainingLoad: TrainingLoadOverview,
    // The same window's sessions split by body system: session RPE × minutes
    // spread across aerobic, running impact, leg muscle and upper-body pull,
    // six rolling 7-day blocks per system, each against its own usual week.
    bodySystemLoad: BodySystemLoadOverview,
  }
  ```

- **Average adherence (`avgCompliancePct`):** the mean over the plan sessions that were due in the window. A session done counts its set compliance, or 100 when there is none to measure (a day prescribed as text only, or completed by a synced recording); one not done counts 0. Rest days are left out, and it is `null` when nothing was due.
- **Previous-window derivation (`computePreviousWindow`):** The previous period is the equal-length, non-overlapping range ending the day before `from`. If `to` is omitted, the current window's upper bound is pinned to midnight UTC of today (not wall-clock `now`) so the previous window doesn't drift across the day. Returns `null` when `from` is absent, and the route responds without `previousStats`.
- The client's `DeltaIndicator` component renders the percentage change between `currentStats` and `previousStats` for each of the six stat cards.
- **Load by body system (`bodySystemLoad`):** each session's load is its RPE × minutes (Foster session-RPE). A session with no RPE uses its heart-rate equivalent, then the default effort of what was logged; one with no duration uses an estimate from its sets; both are counted in `estimatedSessions`. The load is split by each exercise's profile, weighted by its share of the session's time, and each system is compared with the mean of the up-to-four full weeks before this one, once at least two of them are full (`ratio` bands 0.8 / 1.3 / 1.5). `sixWeekHigh` needs six full weeks of history and a week heavier than each of the five before it and at least 20% above the usual one. A parallel model: it never feeds UTSS or the governor. Types in `shared/schema/types/analytics.ts`; model in `server/services/trainingLoad/bodySystemLoad.ts`.

### GET /api/v1/weekly-review

The athlete's own Monday→Sunday week: completion against plan, prior-week comparison, PRs, annotations, and the intent they set for this week and last. Not persisted and not AI-gated — the same reads the weekly summary email makes (this week's and last week's training logs and plan days, the athlete's PR sets, annotations and both weeks' intents), run in parallel. See [weekly-review-spec.md](weekly-review-spec.md).

- **Auth:** Required
- **Rate limit:** `analytics` category, 20/min
- **Query:** `week` (optional) — any date inside the wanted week; defaults to the last completed week. The week is resolved in the athlete's `userTimezone` (falling back to UTC) and the payload reports the zone it was actually resolved in.
- **Session grades:** each `sessions[]` entry carries `grade: SessionGradeChip | null` — `{ intent, purpose, verdict, confidence, headline, streamStatus }` for a graded run (see [session grades](#get-apiv1session-grades)), `null` otherwise — and the review carries `gradeSummary: { graded, onTarget, driftedHarder, easyTooHard } | null`. Both are computed only for this route; the weekly email builds the review without them. A grading failure omits `grade` and `gradeSummary`, never the review; `gradeSummary` is `null` when no run in the week has a definite verdict.
- **Errors:** `400` (`Invalid 'week' date format`)

### POST /api/v1/weekly-review/intent

Write or clear the athlete's intent for a week. `POST` rather than `PUT` despite being an idempotent upsert: the repo has no `PUT` routes, and the protected-route builder only knows `post` / `patch` / `delete`.

- **Auth:** Required
- **Rate limit:** `analytics` category, 20/min
- **Body:** `{ week: string, intent?: string | null }` (`intent` max 280 chars) — `week` must be a real calendar day; it is anchored server-side to its Monday, since the unique index is on `(user_id, week_start)`. A blank or `null` intent clears the week's line.
- **Response:** `{ weekStart, intent }`
- **Errors:** `400 VALIDATION_ERROR`, including an impossible date such as `2026-02-31`, which the GET also refuses

### GET /api/v1/session-grades

"Did the session do its job?" for one plan: every plan-linked easy/recovery/long and threshold/tempo run graded against what its day was for, rolled up by plan week and training block. Computed on read (`server/services/sessionGrades/sessionGradeService.ts`), never stored — a changed max HR or a newly fetched stream shows up on the next read. Deterministic; no AI.

- **Auth:** Required
- **Rate limit:** `analytics` category, 20/min
- **Query:** `planId` (optional, 1-255 chars) — defaults to the active plan. Unknown query keys are rejected (`400`).
- **Response:** `SessionGradesResponse` — `{ plan: { id, name, totalWeeks, startDate, currentWeek } | null, sessions: SessionGrade[] (newest first), weeks: SessionGradeWeek[], blocks: SessionGradeBlock[], totals: SessionGradeRollupCounts | null }`. No plan at all is `plan: null` with empty lists, not an error.
- **`SessionGrade`:** `intent` (`easy` | `threshold`), `purpose` (`easy` | `recovery` | `long` | `threshold`), `verdict` (`on_target`, `crept_up`, `too_hard`, `drifted_harder`, `under`, `inconclusive`, `ungradeable`), `headline`, 1-3 `evidence` sentences, `confidence` (`high` | `medium` | `low`), `dataSource` (`stream` | `summary`), `streamStatus` (`ok`, `no_heartrate`, `unavailable`, `failed`, `skipped`, `pending`, `not_applicable`), `ungradeableReason` (`no_targets` | `no_data` | `too_short`), the `targets` it was measured against (HR bands from the app's Karvonen zones or the MAF ceiling; pace from the plan text, leaving out strides and the warm-up for a `threshold` run, the plan's engine VDOT, or recent runs), and `easy` / `threshold` metrics. A long run's planned harder finish is left out of an `easy` grade; a `summary` grade has only whole-run averages, so it allows for the finish instead and marks the run down only for what the finish cannot account for. `countsInRollup` is false for all but the best-recorded log when a plan day has several.
- **Rollups:** weeks are the plan's own `week_number`; blocks come from the plan generator's outline (a new block after each deload), or from the weeks whose text says "deload". Counts per verdict and intent, `graded`, `onTarget`, `onTargetRate`, `driftedHarder`, `easyTooHard`, `ungradeable`, `pending`, `plannedGradeable`.
- **Errors:** `400` (validation), `404` (`planId` is not the athlete's)

### GET /api/v1/workouts/:id/session-grade

One workout's grade, for the workout detail view. A separate read rather than a field on `GET /workouts/:id`, because PATCH responses replace the detail cache and a grade whose stream is pending refetches on its own cadence.

- **Auth:** Required
- **Rate limit:** `sessionGrade` category, 60/min
- **Response:** `{ grade: SessionGrade | null }` — `null` for anything not graded (not plan-linked, not a run, a session kind with no grader yet).
- **Side effect:** when the grade's `streamStatus` is `pending`, queues a (debounced) `session-streams` fetch for the athlete.
- **Errors:** `404` (`Workout not found`)

### GET /api/v1/race-prediction

Predict the athlete's HYROX finish time from their logged history. **Stored-first**: returns the last persisted prediction instantly (no AI spend) so the tab paints on open without a spinner. Only when no row is stored yet does it generate and persist one, as the POST below does; no query parameter forces it. The stored row is also kept warm by the midnight [analytics recompute job](integrations.md#job-types).

Each timed station set is scaled to the full station by its own distance or reps, and to the division's load by its own weight. The median session is then slowed for race fatigue and kept within a band around the cohort's median.

- **Auth:** Required
- **Rate limit:** `race-prediction` category, 12/min, shared with the POST
- **AI gates:** None — the service degrades to a deterministic estimate when AI is disabled, unconsented, or over budget, and only calls the model when consent + budget allow.
- **Response:** `RacePredictionResponse & { generatedAt: string, stale: boolean }` — on a stored read, `stale` is `true` when the athlete's training-log history has changed since the prediction was generated: the latest training-log date or the number of training logs differs from the one recorded with it (a new, deleted or back-dated training workout; editing a workout in place does not count, and a walk or other session that does not count as training leaves it fresh, as the prediction never reads it); a freshly generated prediction returns `stale: false`.

### POST /api/v1/race-prediction

Regenerate and persist the prediction: the manual refresh button. It used to be `GET ?refresh=1`, but a GET carries no CSRF check and is fired by anything that loads a URL, such as an image in an AI reply, and this spends AI budget and replaces the stored prediction.

- **Auth:** Required
- **Rate limit:** `race-prediction` category, 12/min, shared with the GET
- **AI gates:** None, as for the GET
- **Response:** As the GET, with `stale: false`

---

## AI and Chat Routes

**File:** `server/routes/ai.ts`

### POST /api/v1/parse-exercises

Parse free-text or voice input into structured exercise data using the configured text AI provider.

- **Auth:** Required
- **Rate limit:** `parse` category, 5/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Body:** `{ text: string }` (1-2000 chars)
- **Validation:** `parseExercisesRequestSchema`
- **Response:** `ParsedExercise[]` with confidence scores and category classification

**Request example:**

```json
{
  "text": "3 sets bench 225lbs x 8, then 3 miles in 24 min"
}
```

**Response example:**

```json
[
  {
    "exerciseName": "bench_press",
    "category": "strength",
    "confidence": 95,
    "missingFields": [],
    "sets": [
      { "setNumber": 1, "reps": 8, "weight": 225 },
      { "setNumber": 2, "reps": 8, "weight": 225 },
      { "setNumber": 3, "reps": 8, "weight": 225 }
    ]
  },
  {
    "exerciseName": "easy_run",
    "category": "running",
    "confidence": 80,
    "missingFields": [],
    "sets": [{ "setNumber": 1, "distance": 4828, "time": 24 }]
  }
]
```

### POST /api/v1/parse-workout-structure

Parse free text into a structured workout (blocks/structure) using the configured text AI provider.

- **Auth:** Required
- **Rate limit:** `parse` category, 5/min (shared budget with `parse-exercises`)
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Body:** `{ text: string }` (1-2000 chars)
- **Validation:** `parseExercisesRequestSchema`
- **Response:** Parsed workout structure

### POST /api/v1/parse-exercises-from-image

Parse a photo of a workout plan (whiteboard, printout, screenshot) into structured exercise data using Gemini's multi-modal vision model. Images are expected to be compressed client-side via `client/src/lib/image.ts` (`compressImage`) before upload. A route-scoped `express.json({ limit: "10mb" })` parser handles the base64 body.

- **Auth:** Required
- **Rate limit:** `parse` category, 5/min (shared budget with text parsing)
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Body:** `{ imageBase64: string, mimeType: "image/jpeg" | "image/png" | "image/webp" }`
- **Validation:** `parseExercisesFromImageRequestSchema` — enforces the mime-type enum, a 10MB cap on the base64 string, **and that the decoded leading bytes actually match the declared type** (JPEG `FF D8 FF`, PNG `89 50 4E 47 0D 0A 1A 0A`, WebP `RIFF....WEBP`). Without the byte check a mislabelled or non-image payload was billed for and forwarded to the vision model before anything noticed. A payload that is not valid base64 is rejected the same way. The client re-encodes every upload to JPEG through a canvas and strips the data-URL prefix, so real uploads are unaffected.
- **Response:** Same `ParsedExercise[]` shape as `/api/v1/parse-exercises`.

The same schema — and therefore the same byte check — guards every image route:
`/parse-workout-structure-from-image`, `/workouts/:id/reparse-from-image`,
`/plans/days/:dayId/reparse-from-image`, and the nutrition photo and label
parsers.

### POST /api/v1/parse-workout-structure-from-image

Photo sibling of `/parse-workout-structure` — parse a workout-structure photo into structured blocks.

- **Auth:** Required
- **Rate limit:** `parse` category, 5/min (shared budget)
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Body:** `{ imageBase64, mimeType }`
- **Response:** Parsed workout structure

### POST /api/v1/workouts/:id/reparse-from-image

Re-parse an existing workout's exercises against a newly-uploaded photo. Used from the workout detail dialog when the coach updates the prescribed block or when the athlete captures the post-session whiteboard. Defined in `server/routes/workouts/workoutsAi.routes.ts`.

- **Auth:** Required (user must own the workout)
- **Rate limit:** `reparse` category, 5/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Body:** `{ imageBase64, mimeType }` (same as above)
- **Response:** `{ exercises, saved: true, setCount, rejectedCount, rejectionReasons }`, or `422 PARSE_WRITE_THROUGH_REQUIRED` when no sets are persisted.

### POST /api/v1/chat

Send a message to the AI coach and receive a complete response.

- **Auth:** Required
- **Rate limit:** `chat` category, 10/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Body:** `{ message: string (1-4000 chars, CHAT_MESSAGE_MAX_LENGTH), photo?: { mimeType, imageBase64 }, userMessageId?: uuid, assistantMessageId?: uuid, replaceAssistantId?: uuid, focusPlanDayId?: string, focusWorkoutLogId?: string, history?: ChatMessage[], planEditing?: boolean (default true) }`. `planEditing` is accepted but has no effect here: this route always answers in prose and never raises a plan-change proposal or a fact offer (both are `POST /api/v1/chat/stream` only).
  - **`photo`** (I20) is one image with the message: `mimeType` `image/jpeg`, `image/png` or `image/webp`, `imageBase64` at most `CHAT_PHOTO_MAX_BASE64_CHARS` (4 MiB of base64, about 3 MB of image), whose first bytes must match the declared type. The two chat send routes accept a 5 MB body for it. Gemini vision reads it into words for the coach (`server/services/chatPhoto.ts`) alongside the context build; the coach reads that reading after the message, marked as data, and the athlete's turn keeps it as `attachment: { kind: "photo", reading }`. The image itself is never stored. A photo that can't be read refuses the send with `502 CHAT_PHOTO_UNREADABLE` before anything is saved.
  - **The message ids** hand the conversation to the server, and the current client always sends them. They must come together and differ. The server reads the history from its own saved conversation (see [AI and RAG → Chat History](ai-and-rag.md#chat-history)) and, once the reply exists, saves both turns under these ids. A retry sends the same `userMessageId`, which is saved once, and the failed reply's id as `replaceAssistantId`; the server deletes that reply first.
  - **`history`** is read only from a request without the ids (a tab opened before the server owned the conversation), keeping its last 20 messages within a 30,000-character window (older turns past it are cut to 200 characters); nothing is saved for such a request.
  - **The focus ids** (max 255 each) name the workout the athlete is chatting from; the server loads them, ownership-checked, into the prompt's FOCUSED WORKOUT block, ignores ids that aren't theirs, and stores them with both turns.
- **Validation:** `chatRequestSchema`
- **Response:** `{ response: string, ragInfo: RagInfo, safetyNotice?: ChatSafetyNotice }` — `safetyNotice` (`{ level: "urgent" | "caution", message }`) is present when the athlete's message, or their previous one, matches the red-flag symptom (`urgent`) or heart-rate-medication (`caution`) patterns in `server/services/aiSafety.ts`. It is fixed copy, shown above the reply whatever the model wrote.

### POST /api/v1/chat/stream

Send a message to the AI coach and receive a streaming response via Server-Sent Events.

- **Auth:** Required
- **Rate limit:** `chat` category, 10/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Body:** Same as `/api/v1/chat`; here `planEditing?: boolean` (default `true`; `false` is the opt-out for a chat surface that does not render proposal cards, and skips plan proposals) takes effect. `focusPlanDayId` is also passed to the proposal generator
- **Saving (with the message ids):** the athlete's turn is saved before the first event; if that fails, the request ends in a 500 and is not answered. The reply is saved when the stream ends, whether finished, cut off or a proposal, with the text that was sent, its `ragInfo` (without excerpts), its `safetyNotice`, a `factProposal` it offered and, for a proposal, `kind: "proposal"` and the `proposalId`.
- **Athlete facts (with the message ids):** a message that may state something lasting (a keyword gate) is read by the fast model alongside the reply. When it states a fact the [athlete card](#athlete-fact-routes) doesn't hold, the reply's last event before `done` offers it, on prose and proposal replies alike. Nothing is written to the card until the athlete answers with [`POST /api/v1/chat/messages/:id/fact`](#post-apiv1chatmessagesidfact). Never after a red-flag symptom, and the stream waits at most 2 seconds for a read still running.
- **Plan editing:** when `planEditing` is on and the message is classified as a plan-change request, the reply is a [plan proposal](#plan-proposal-routes) instead of streamed prose; if the athlete has `coachAutoApplyPlanChanges` on, the stream tries to apply it immediately. A failure before any of the proposal's summary is sent falls back to the normal chat stream; after that, the reply ends saying the change could not be drafted. A message that trips the red-flag symptom patterns is never treated as a plan change: it gets the normal chat reply, told to put medical care first. With `AI_CHAT_TOOLS=true` the coach model decides instead of the classifier: it streams its reply with lookup tools and may itself call for a plan change, whose proposal then follows the prose already sent; a failed draft on that path ends with the failure text. The classifier runs there only for an athlete with `coachAutoApplyPlanChanges` on, after the draft: the proposal is applied at once only when their own message reads as a plan-change request.
- **Response headers:** `Content-Type: text/event-stream`, `Cache-Control: no-cache`
- **SSE events:**
  - `{ ragInfo: RagInfo }` — First event with RAG metadata
  - `{ safetyNotice: ChatSafetyNotice }` — Only when the athlete's words matched the safety patterns (see `POST /api/v1/chat`); sent before any text so the client shows it above the reply
  - `{ status: ChatStatusStep }` — What the coach is doing (`CHAT_STATUS_STEPS` in `shared/chat.ts`); `drafting_plan` means a proposal is being generated
  - `{ text: string }` — Streaming text chunks (on the plan-editing path, the proposal summary, streamed as the model writes it)
  - `{ planProposal: { id, planId, status, summaryMessage, changes, createdAt } }` — The proposal that was created (`status: "applied"` when auto-applied)
  - `{ factProposal: { fact, category, status: "pending" } }` — A lasting fact the athlete stated, offered for their athlete card (see "Athlete facts" above); sent just before `done`
  - `{ done: true }` — Stream complete
  - `{ error: "timeout", reason: string }` — The stream hit its 5-minute hard cap. The deadline is not tied to the Clerk session token, which lives 60 seconds and is refreshed in the background; the session is checked when the request arrives
  - `{ error: "Stream error" }` — Unexpected stream error, or the server shutting down mid-reply
- **Cancellation:** a client that disconnects (Stop, closing the panel or tab) aborts the reply's provider calls, plan-change drafting included. A proposal drafted for a stream that was cut off is never auto-applied

**Request example:**

```json
{
  "message": "How should I pace my sled push at competition?",
  "userMessageId": "4f1c8a2e-5b7d-4e0a-9c3f-1a2b3c4d5e6f",
  "assistantMessageId": "9b2e7d41-0c6a-4f3e-8a15-2d7c9e0b4a68"
}
```

**SSE response sequence:**

```
data: {"ragInfo":{"source":"rag","chunkCount":3,"materialCount":2}}

data: {"text":"For the sled push, "}

data: {"text":"I recommend breaking it into "}

data: {"text":"three phases: an aggressive start, steady middle, and controlled finish."}

data: {"done":true}
```

If an error occurs mid-stream:

```
data: {"error":"Stream error"}
```

### GET /api/v1/chat/history

Retrieve saved chat messages for the current user, cursor-paginated.

- **Auth:** Required
- **Rate limit:** `chatHistory` category, 60/min
- **Query:** `limit?` (1-200), `before?` (ISO datetime), `beforeId?` (string) — `before` and `beforeId` must be supplied together. `focusPlanDayId?` and `focusWorkoutLogId?` read one workout's own conversation (rows saved with either id); without them, the general conversation (rows saved with neither).
- **Response:** `ChatMessage[]` (plain array for backward compatibility), oldest first, the newest `limit` rows (default 50) before the cursor. When the page is full, so older rows may exist, the cursor for the next page is returned in the `X-Next-Cursor` (timestamp) and `X-Next-Cursor-Id` (row id) response headers, both of which must be echoed back as `before` and `beforeId`; a shorter page carries neither. The coach chat reads them through `api.chat.getHistoryPage` and offers "Load older messages" while a cursor comes back (CL56, `docs/CODEBASE_ANALYSIS_2026-10-03.md`).
- **Row fields:** `id, role, content, timestamp`, plus:
  - `kind`: `text`, `proposal` or `summary`. A `summary` row is the note the coach carried into a new session after a break, not something it said to the athlete. `rolling` rows (the note on the start of a long session) are left out of the response.
  - `proposalId`, `safetyNotice`, `ragInfo` (source, excerpt count and material titles), `focusPlanDayId` and `focusWorkoutLogId`.
  - `factProposal`: a fact the reply offered for the athlete card, `{ fact, category, status }`, where `status` is `pending`, `saved` or `dismissed`.
  - `proposal`: on a proposal reply whose proposal still exists, the proposal (same shape as `GET /api/v1/plan-proposals/pending`) with its **current** status.

### GET /api/v1/chat/welcome

The Coach panel's opening line and prompt chips, built from the athlete's training without a model call: their first name, a race in the next three weeks, today's session, load trend, new bests and a missed session to decide on (`server/services/coachWelcome.ts`).

- **Auth:** Required
- **Rate limit:** `chatWelcome` category, 30/min
- **Response:** `{ greeting: string, quickActions: Array<{ id, label, message? }> }` — at most four chips; `message` is what sending a chip says (its label when absent), and the `suggestions` chip runs the workout-suggestions flow instead.

### POST /api/v1/chat/message

Save a chat message to history: a turn the chat routes don't save themselves (the Coach panel's suggestions request and apply confirmations), or either turn from a client that predates the message ids.

- **Auth:** Required
- **Rate limit:** `chatMessage` category, 20/min
- **Body:** `{ role: "user" | "assistant", content: string (1-50000 chars) }`
- **Validation:** `insertChatMessageSchema` — `role` is an enum and `content` is length-bounded. The underlying column is a bare `varchar(20)`, so before these constraints any short string was accepted and later replayed into the model's context; the client legitimately persists both its own turn and the assistant reply it streamed, and nothing else. A `userId` in the body is ignored: the server always takes it from the session.
- **Response:** Saved `ChatMessage`

### PATCH /api/v1/chat/messages/:id

Rate one of the coach's saved replies, or clear the rating. Only the athlete's own visible coach replies (`text` and `proposal` rows) can be rated; anything else is a 404.

- **Auth:** Required
- **Rate limit:** `chatFeedback` category, 60/min
- **Body:** `{ feedback: "up" | "down" | null }` (`chatMessageFeedbackSchema`)
- **Response:** `{ id, feedback }`; `404` when there is no such reply. The client retries a 404 once after a second, since a reply that just finished streaming may still be on its way into the database.

### POST /api/v1/chat/messages/:id/fact

The athlete's answer to a fact the coach offered under one of their replies (`factProposal`, see `POST /api/v1/chat/stream`). `save` puts it on the athlete card with source `chat` (a fact the card already holds is re-confirmed), then marks the offer saved; `dismiss` marks it dismissed. An offer is answered once. No `aiConsent`: this calls no model, as the card's own routes don't. A save drops the athlete's cached training context, which chat routes otherwise leave alone, so the next reply reads the new fact.

- **Auth:** Required
- **Rate limit:** `athleteFacts` category, 20/min
- **Body:** `{ decision: "save" | "dismiss" }` (`chatFactDecisionSchema`)
- **Response:** `{ factProposal, fact? }` (`fact` is the saved `AthleteFact`); `409 ATHLETE_FACT_LIMIT` when the card already holds 20 active facts, leaving the offer pending; `404` when the reply has no pending offer. The client retries a 404 once after a second, as for ratings.

### DELETE /api/v1/chat/history

Clear all chat messages for the current user, in every thread: the general conversation and each workout's.

- **Auth:** Required
- **Rate limit:** `chatHistoryDelete` category, 5/min
- **Response:** `{ success: true }`

### GET /api/v1/coach-insights

Return the **last stored** Coach Insights analysis instantly, with no AI spend, so the Analytics tab paints the previous result on open instead of a blank state.

- **Auth:** Required
- **Rate limit:** `analytics` category, 60/min
- **AI gates:** None (read-only; never calls the model)
- **Response:** `{ ...CoachInsightsResult, generatedAt: string, stale: boolean }` — `stale` is `true` when the athlete's workout history has changed since the result was generated: the latest log date or the number of logs differs from the one recorded with it (every log counts, walks included; editing a workout in place does not). Returns `{ insights: null }` when the user has never generated insights.

### POST /api/v1/coach-insights

Regenerate the single-shot AI analysis of the athlete's progress against their stated goal and **persist** it to the durable `analytics_results` store. Generation lives in `services/coachInsightsService` so the route and the midnight [recompute job](integrations.md#job-types) share one path.

- **Auth:** Required
- **Rate limit:** `suggestions` category, 3/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Response:** `{ ...CoachInsightsResult, stale: false }` — freshly generated against the current latest workout, so never stale (`CoachInsightsResult` includes `insights` and `ragInfo`).

### GET /api/v1/overview-analysis

The last stored "what this means for you" reading for each Overview-tab chart, keyed so every chart card renders its own explanation inline. Same stored-first shape as Coach Insights: this GET paints the stored result instantly with no AI spend.

- **Auth:** Required
- **Rate limit:** `analytics` category, 60/min
- **Query:** `range` (optional) — the Analytics page's selected range: a day count from 1 to 366 (the page sends `30`, `90`, `180` or `365`) or `all`. With it, a stored analysis of a different range answers `{ sections: null }`, so a reading never sits beside charts of another range. A result stored before analyses had a range is returned for any `range`. Without it, the stored result is returned whatever its range. An invalid value is a `400`.
- **Response:** the stored `OverviewAnalysisResult` (including `rangeDays`: the day count it covers, or `null` for all time) plus `generatedAt` and a `stale` flag (`true` once the athlete's training-log history has changed since it was generated: the latest training-log date or the number of training logs differs; a walk or other session that does not count as training does not mark it stale, nor does editing a workout in place); `{ sections: null }` when nothing has been generated yet for the range

### POST /api/v1/overview-analysis

Regenerate the Overview chart analysis and persist it. One AI call produces every chart's reading. The analysis reads the same range as the Overview charts: the last `range` days ending on the athlete's today (in their timezone), or all time. Only one analysis is stored per athlete, so generating one range replaces the stored one. When the nightly recompute refreshes a stale analysis it keeps that analysis's range, and moves one stored before analyses had a range to 90 days.

- **Auth:** Required
- **Rate limit:** `suggestions` category, 3/min — plus AI consent and budget checks
- **Query:** `range` (optional) — as for GET; defaults to `90`, the range the Analytics page opens on
- **Response:** the fresh `OverviewAnalysisResult` with `stale: false` (it is generated against the current latest workout)

### POST /api/v1/timeline/ai-suggestions

Generate AI coaching suggestions for upcoming planned workouts.

- **Auth:** Required
- **Rate limit:** `suggestions` category, 3/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Response:** `{ suggestions: WorkoutSuggestion[], ragInfo?: RagInfo, message?: string, responseMetadata?: Record<workoutId, { trainingStyleId, phase, strategyRuleVersion, promptBundleVersion, rationaleCodes? }> }` — only `suggestions` is always present. `message` is a note for the athlete (no upcoming workouts, a safety escalation, or why nothing changed); `responseMetadata` is the recommendation trace, keyed by each suggestion's `workoutId`.
- **Note:** Returns empty suggestions if no upcoming planned workouts exist. An empty `suggestions` list otherwise means the coach looked and found nothing to change.
- **Errors:** a failed model call (provider error, open circuit breaker, timeout, or a reply that isn't the JSON array asked for) is an error, not an empty list: `503 AI_UNAVAILABLE`, `429 AI_QUOTA_EXCEEDED`, `400 AI_INVALID_INPUT` or `502 AI_ERROR`. The one exception is a red-flag safety escalation, which is still returned as the single suggestion.

### POST /api/v1/timeline/ai-suggestions/apply

Apply a generated timeline AI suggestion to a plan day's field.

- **Auth:** Required
- **Rate limit:** `suggestionApply` category, 10/min
- **AI gates:** `aiConsentCheck`
- **Body:** `{ workoutId: string, targetField: "notes" | "mainWorkout" | "accessory", action: "replace" | "append", recommendation: string, rationale?: string | null, aiSource?: "rag" | "legacy" | "none" | null }`
- **Response:** The updated plan day (or 404 when the plan day is not found)
- **Errors:** `503 AI_BUDGET_UNAVAILABLE` when applying to a day with an exercise table needs a structured re-parse and the AI budget can't be confirmed; nothing is written. The route leaves out `aiBudgetCheck` so an apply that needs no AI never waits on the budget.

### GET /api/v1/timeline/ai-suggestions/debug/:workoutId

Inspect the AI suggestion trace and metadata for a plan day. Debugging aid.

- **Auth:** Required
- **Rate limit:** `aiSuggestionsDebug` category, 30/min
- **Response:** `{ workoutId, focus, aiSource, aiRationale, aiNoteUpdatedAt, trace, debugSummary }` (or 404)

---

## Coaching Material Routes

**File:** `server/routes/coaching.ts`

### GET /api/v1/coaching-materials

List all coaching materials for the current user, with their full text.

- **Auth:** Required
- **Rate limit:** `coaching` category, 60/min
- **Response:** `CoachingMaterial[]`

### GET /api/v1/coaching-materials/summaries

List the current user's coaching materials without their text, oldest first. Settings reads this one: it shows only each material's length, which it used to compute by downloading every material's full text (PF4, `docs/CODEBASE_ANALYSIS_2026-10-03.md`).

- **Auth:** Required
- **Rate limit:** `coaching` category, 60/min
- **Response:** `CoachingMaterialSummary[]`: `{ id, title, type, createdAt, updatedAt, contentLength }`, where `contentLength` is the text's length in characters, counted by Postgres

### POST /api/v1/coaching-materials

Create a new coaching material. Triggers background embedding via pg-boss queue.

- **Auth:** Required
- **Rate limit:** `coaching` category, 10/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Body limit:** 2MB (elevated from default 100kb)
- **Body:** `{ title: string (1-255 chars), content: string (1-1,500,000 chars), type: "principles" | "document" }`
- **Validation:** `createCoachingMaterialSchema` (`insertCoachingMaterialSchema` without `userId`)
- **Side effects:** Queues `embed-coaching-material` job for RAG chunking/embedding.
- **Response:** `201` Created `CoachingMaterial`; `409 COACHING_MATERIAL_LIMIT` when it would take the athlete past 50 materials, or past 5,000,000 characters across them (`shared/coachingMaterials.ts`)

### PATCH /api/v1/coaching-materials/:id

Update a coaching material. Re-embeds if content or title changed.

- **Auth:** Required
- **Rate limit:** `coaching` category, 10/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Body:** Partial `{ title?, content?, type? }`
- **Side effects:** Queues re-embedding if content or title changed.
- **Response:** Updated `CoachingMaterial`; `409 COACHING_MATERIAL_LIMIT` when longer text would take the athlete past 5,000,000 characters (shortening, retitling or re-saving is never refused); `404` when the material isn't the athlete's

### DELETE /api/v1/coaching-materials/:id

Delete a coaching material, then purge its RAG chunks (`deleteChunksByMaterialId`) and clear the user's retrieval cache. The FK cascade only covers single-DB mode — with `VECTOR_DATABASE_URL` set (as in production) `document_chunks` lives in a separate Postgres with no FKs — so the purge is best-effort: a failure is logged and the daily `ragChunkPrune` cron (03:50 UTC) sweeps the orphans.

- **Auth:** Required
- **Rate limit:** `coaching` category, 10/min
- **Response:** `{ success: true }`, or `404` when the material isn't the athlete's

### GET /api/v1/coaching-materials/rag-status

Check the RAG pipeline status (embedding counts, dimension info).

- **Auth:** Required
- **Rate limit:** `coaching` category, 60/min
- **Response:** `{ hasApiKey, totalMaterials, totalChunks, allEmbedded, materials: [{ id, title, type, contentLength, chunkCount, hasEmbeddings }], storedDimension, expectedDimension, dimensionMismatch, embeddingApi }`

### POST /api/v1/coaching-materials/re-embed

Re-embed all coaching materials for the current user, inline in the request (not queued).

- **Auth:** Required
- **Rate limit:** `coaching` category, 5/min
- **AI gates:** `aiConsentCheck`, `aiBudgetCheck`
- **Response:** `{ success: true, materialsProcessed: number, errors: string[] }` — a material that fails is listed in `errors` (`"<id>: <message>"`) rather than failing the request

---

## Plan Proposal Routes

When a coach-chat message reads as a plan-change request, [`POST /api/v1/chat/stream`](#post-apiv1chatstream) raises a proposal (`createPlanAdjustmentProposal` in `server/services/planAdjustmentService.ts`) rather than rewriting the plan silently; these routes are how the athlete accepts all or some of it, declines it, or undoes an apply. With `coachAutoApplyPlanChanges` on, the stream tries to apply it straight away. The background auto-coach (`server/services/coachService.ts`) raises no proposals — it writes its plan-day adjustments directly. **File:** `server/routes/planProposals.ts`.

### GET /api/v1/plan-proposals/pending

The athlete's currently pending proposal, if any. A pending proposal with a change for a day before the athlete's today (the day it moves a session to, or the session's own day) has expired: it is resolved `invalidated` and not returned.

- **Auth:** Required
- **Rate limit:** `analytics` category, 60/min
- **Response:** `{ proposal: { id, planId, status, summaryMessage, changes, createdAt } | null }`. An `applied` or `reverted` proposal also carries `appliedPlanDayIds` (the days the apply changed, which may be some of the changes), and an `applied` one `undoable` (whether `/undo` still works). `status` is one of `pending`, `applied`, `dismissed`, `superseded`, `invalidated` or `reverted`.

### GET /api/v1/plan-proposals/:id

One of the athlete's proposals with its current status, for its card at the chat turn that produced it (it may have been applied, dismissed or replaced since).

- **Auth:** Required
- **Rate limit:** `analytics` category, 60/min
- **Response:** `{ proposal: { id, planId, status, summaryMessage, changes, createdAt } }`
- **Errors:** `404` (no such proposal, or not the athlete's)

### POST /api/v1/plan-proposals/:id/apply

Apply the proposed changes to the plan: all of them, or the ones the athlete picked.

- **Auth:** Required
- **Rate limit:** `suggestionApply` category, 10/min — requires AI consent. The AI budget is deliberately _not_ checked up front: it is checked internally only if a structured re-parse actually turns out to be needed.
- **Body:** optional `{ planDayIds?: string[] }` (1–14 ids). Without it, every change is applied. Only the picked changes are re-checked, re-parsed and written; the others are never applied.
- **Response:** `{ applied: true, changeCount }`, or `{ applied: false, reason, message }` for a retryable failure (`structured_parse_failed`, `ai_budget_exceeded`, `ai_disabled`), with the proposal left pending.
- **Errors:** `400` (`invalid_selection` — an empty pick, or a day the proposal doesn't change), `404` (proposal not found), `409` (`not_pending` or `stale` — the plan moved on underneath it, or a picked change is for a day before the athlete's today). A `stale` failure resolves the proposal `invalidated` and lists the affected days as `staleChanges: [{ planDayId, dayLabel }]`. The days are checked once before any re-parse and again under a row lock before writing. `503 AI_BUDGET_UNAVAILABLE` when a picked change needs a structured re-parse and the AI budget can't be confirmed; nothing is written and the proposal stays pending.

### POST /api/v1/plan-proposals/:id/undo

Take an applied proposal back, within a week of the apply. Each day's fields, coach note and exercise table return to what they were, except what has changed since the apply (an edit by the athlete, a newer coach note, a changed exercise table, or a day no longer planned), which stays. The proposal becomes `reverted`.

- **Auth:** Required
- **Rate limit:** `suggestionApply` category, 10/min. No AI consent check: the undo calls no model.
- **Response:** `{ undone: true, restoredCount, keptDays: [{ planDayId, dayLabel }] }` — `keptDays` are the days where something stayed as the athlete left it.
- **Errors:** `404` (proposal not found), `409` with `{ undone: false, reason, message }`: `not_applied`, `not_undoable` (applied before undo existed), `expired` (over a week ago) or `changed_since` (nothing left to restore)

### POST /api/v1/plan-proposals/:id/dismiss

Decline the proposal and leave the plan untouched.

- **Auth:** Required
- **Rate limit:** `suggestionApply` category, 10/min
- **Response:** `{ dismissed: boolean }` — `false` when the proposal is no longer pending
- **Errors:** `404` (proposal not found)

---

## Consent Routes

An auditable server-side record of consent decisions (W4). The privacy banner and the Sentry opt-in still write `localStorage` for the fast client-side gate, but authenticated users also get a durable record, so consent is demonstrable (GDPR Art. 7) and an opt-out is on file (CCPA). **File:** `server/routes/consent.ts`.

### POST /api/v1/consents

Record a consent decision.

- **Auth:** Required
- **Rate limit:** `consent` category, 20/min
- **Body:** `{ consentType: "privacy_notice" | "error_reporting", granted: boolean }` (`recordConsentSchema`); stored as `{ userId, consentType, granted, consentedAt }`, one row per consent type: a later decision overwrites the earlier one and moves `consentedAt`
- **Response:** `{ success: true }`

### GET /api/v1/consents

The user's recorded consent decisions — the read behind a DSAR.

- **Auth:** Required
- **Rate limit:** `consent` category, 30/min
- **Response:** `{ consents: Array<{ consentType, granted, consentedAt }> }` — the latest decision per type, newest first

---

## Preferences Routes

**File:** `server/routes/preferences.ts`

### GET /api/v1/preferences

Get the current user's preferences.

- **Auth:** Required
- **Rate limit:** `preferencesRead` category, 60/min
- **Response:** Serialized preferences — `{ weightUnit, distanceUnit, userTimezone, weeklyGoal, mealSchedule, emailNotifications, emailWeeklySummary, emailMissedReminder, emailWeeklyReviewReminder, emailTodaySession, emailAnalysisDigest, notifyHour, notifyHourWeeklySummary, notifyHourMissedReminder, notifyHourWeeklyReviewReminder, notifyHourTodaySession, notifyHourAnalysisDigest, showAdherenceInsights, aiCoachEnabled, coachAutoApplyPlanChanges, trainingStyleId, trainingStylePreviousId, trainingStyleChangedAt, trainingStyleRecomputeNow, onboardingCompleted, division, gender, age, bodyweightKg, heightCm, restingHr, maxHr, ftp, activityLevel, weightGoalDirection, weightGoalRateKgPerWeek, mafAge, mafInjuryIllnessMedication, mafConsistency, mafTrend, mafCategory, mafHrDataAvailable, mafHr, mafBaselineTestScheduledAt }` (an unset per-email `notifyHour*` override stays `null`, meaning that email follows the default send time) plus two derived fields: `planWeeklyDensity` (the active plan's per-week density — a real number to 2 dp, e.g. `2.5` for a 10-day plan over 4 weeks — or `null`) and `weeklyGoalExceedsPlan` (boolean hint when the user's `weeklyGoal` exceeds that density).

### PATCH /api/v1/preferences

Update user preferences.

- **Auth:** Required
- **Rate limit:** `preferences` category, 20/min
- **Body:** Partial of the serialized preference fields above (e.g. `weightUnit?: "kg" | "lbs"`, `distanceUnit?: "km" | "miles"`, `userTimezone?` (IANA name), `weeklyGoal?` (a whole number, 1-14), `mealSchedule?: 3 | 4 | 5`, the `email*` toggles, `notifyHour?` (0-23) and the per-email `notifyHour*` overrides (0-23, or `null` to clear), `aiCoachEnabled?`, `coachAutoApplyPlanChanges?`, `showAdherenceInsights?`, `onboardingCompleted?`, `trainingStyleId?` (one of `balanced_default` or `maf_method`, or `null` for the default; any other value is a `400 VALIDATION_ERROR`), the profile fields `division` … `weightGoalRateKgPerWeek`, and the `maf*` fields). Also accepts three fields the response does not echo: `pushRefuelReminder?`, `pushLoggingReminder?` and `trainingConstraints?` (max 500 chars; the client only ever sends `null`, the athlete card's "Remove note", and the Settings save leaves it out).
- **Validation:** `updateUserPreferencesSchema`
- **Timezone validation:** a `userTimezone` the server runtime does not recognise returns `400 { code: "INVALID_TIMEZONE" }`.
- **MAF validation:** Switching `trainingStyleId` to `maf_method` requires `mafAge` plus either `mafCategory`, or the legacy `mafConsistency`/`mafTrend` pair, to be set (in the body or already persisted); otherwise the route returns `400 { code: "MAF_SETUP_REQUIRED" }`.
- **Style-change record:** when a save changes the effective style, the server sets `trainingStylePreviousId` and `trainingStyleChangedAt` itself and appends a `user_training_style` history row. The request still accepts both fields (deprecated) and ignores what it is sent.
- **Training-style refresh:** `trainingStyleRecomputeNow: true`, or a `trainingStyleId` that differs from the stored one, queues an immediate background refresh of the athlete's stored Coach Insights (only if one exists; the job still checks AI consent and budget). The flag is a request: the stored value is written back as `false`.
- **Response:** Updated serialized preferences object (without the two derived fields)
- **Email toggle semantics:** `emailNotifications` is the master switch — when `false`, no email is sent regardless of the per-type flags. `emailWeeklySummary`, `emailMissedReminder`, `emailWeeklyReviewReminder`, `emailTodaySession` and `emailAnalysisDigest` gate the individual categories and take effect only when the master is on. All six default to `false` at the database level for new users (GDPR-compliant opt-in).
- **Auto-apply semantics:** `coachAutoApplyPlanChanges` (default `false`) makes the coach chat try to apply its [plan proposals](#plan-proposal-routes) as soon as they are raised instead of waiting for an explicit apply. It covers changes the athlete's own message asks for; one only the coach called for (`AI_CHAT_TOOLS=true`) still waits.
- **AI consent semantics:** `aiCoachEnabled` gates every outbound AI provider call (workout parsing, chat, auto-coach, embeddings, and image parsing). It defaults to `false` for new users; the AI features are hidden or disabled in the UI until the user explicitly opts in. Flipping it to `false` immediately stops new AI requests; already-persisted chat history and plan AI artifacts remain until the user deletes them.
- **Onboarding completion:** `onboardingCompleted` stores whether the welcome flow has finished across devices. It is app state, not a visible Settings preference.

---

## Email Routes

**File:** `server/routes/email.ts`

### POST /api/v1/emails/check

Manually trigger email checks for the current user (weekly summary, missed reminders).

- **Auth:** Required (Clerk JWT)
- **Rate limit:** `emailCheck` category, 5/min
- **Response:** `{ sent: string[] }` — list of email types sent (`weekly_summary`, `missed_reminder`); always empty when the athlete has no email address or `emailNotifications` is off, and each type also needs its own toggle

### GET /api/v1/cron/emails

External cron trigger endpoint for batch email processing across all users.

- **Auth:** `x-cron-secret` header (timing-safe comparison with `CRON_SECRET` env var)
- **No Clerk auth required**
- **Rate limit:** `cronEmails` category, 10/min
- **Response:** `{ usersChecked, emailsSent, details: string[] }` — `emailsSent` counts the send jobs enqueued, not emails delivered; `401 UNAUTHORIZED` when the header is missing, wrong, or `CRON_SECRET` is unset
- **Side effects:** marks past planned days `missed`, enqueues each due email as a job, and enqueues MAF baseline-test reminders for athletes whose test is due (at their notify hour, whatever their email settings)
- **Note:** The scan gates per athlete on each email's own local send hour (its override, else their default `notifyHour`), so an external scheduler should call this hourly.

### GET /api/v1/emails/unsubscribe

**File:** `server/routes/emailUnsubscribe.ts`. Confirm page for the unsubscribe link every email carries in its footer and `List-Unsubscribe` header. Side-effect free — link scanners prefetch email URLs.

- **Auth:** `token` query parameter (HMAC-signed athlete id; see `server/emailUnsubscribeToken.ts`). No Clerk auth, no CSRF token — mounted ahead of the CSRF guard.
- **Rate limit:** `emailUnsubscribe` category, 60 per 15 min
- **Response:** `200` HTML confirm page with a form posting to the same URL; `400` HTML "link no longer valid" page for a bad token

### POST /api/v1/emails/unsubscribe

Turns the master `emailNotifications` toggle off for the athlete the token names. Handles both the RFC 8058 one-click POST from mail clients (body `List-Unsubscribe=One-Click`) and the confirm page's form.

- **Auth:** `token` query parameter, as above
- **Rate limit:** `emailUnsubscribe` category, 60 per 15 min
- **Response:** `200` HTML "you're unsubscribed" (or a graceful `200` when the account no longer exists); `400` for a bad token

---

### GET /api/v1/analytics/internal/structured-exercise-health

Internal structured exercise health rollup endpoint. Defined in `server/routes/analytics.ts`.

- **Auth:** Clerk auth plus `x-internal-analytics-secret` header (timing-safe comparison with `INTERNAL_ANALYTICS_SECRET` env var)
- **Rate limit:** `internalAnalytics` category, 5/min
- **Response:** `{ rollups, counters }` — the daily rollups for the last 30 days, newest first, and today's counters; `401 UNAUTHORIZED` when the secret header is missing or wrong

---

## Push Notification Routes

**File:** `server/routes/push.ts`

Push registration for two channels. **Web push** (VAPID) serves the PWA and counts as configured only when `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_EMAIL` are all set (`isWebPushEnabled()`). **Native push** (FCM) serves the mobile app and needs `FCM_SERVICE_ACCOUNT_JSON` (`isNativePushEnabled()`). `sendPushToUser` delivers to every browser subscription and app install over whichever channels are configured. `GET /api/v1/push/vapid-key` and `POST /api/v1/push/devices` check their channel up front; the other routes still run, and `POST /api/v1/push/test` then reports `sent: 0`.

### GET /api/v1/push/vapid-key

Return the server's VAPID public key so the client can call `PushManager.subscribe`.

- **Auth:** Required
- **Rate limit:** `push` category, 60/min
- **Response:** `{ publicKey: string }`
- **Errors:** `404 PUSH_NOT_CONFIGURED` when web push is not configured

### POST /api/v1/push/subscribe

Persist a `PushSubscription` for the authenticated user. Multiple endpoints per user are allowed (one per device), capped at **10**; past that the oldest rows are evicted rather than the new registration refused, so replacing devices never locks an athlete out of notifications.

- **Auth:** Required
- **Rate limit:** `push` category, 10/min
- **Body:** `{ endpoint: string, keys: { p256dh: string, auth: string } }` — `endpoint` must be HTTPS, must pass the [SSRF guard](../server/ssrfGuard.ts) and must be on a known browser push service (FCM, Mozilla autopush, Apple or WNS; see `isAllowedPushEndpoint` in `server/pushNotifications.ts`), since the server later POSTs to it. Any other host gets `400`
- **Response:** `{ success: true }`

The cap matters because each row is an arbitrary URL the server will send requests
to: an unbounded list would turn `POST /api/v1/push/test` into a way to fan out
requests to many third-party hosts. See `MAX_PUSH_SUBSCRIPTIONS_PER_USER` in
`server/storage/push.ts`.

### DELETE /api/v1/push/unsubscribe

Remove a specific subscription endpoint for the authenticated user.

- **Auth:** Required
- **Rate limit:** `push` category, 10/min
- **Body:** `{ endpoint: string }`
- **Response:** `{ success: true }`

### POST /api/v1/push/devices

Register (or refresh) a native app install's FCM registration token for the authenticated user. The app calls it on every launch and whenever FCM rotates the token. The token is unique across users: registering a token another athlete held moves it to the caller, so a shared phone notifies whoever is signed in. Capped at **10** installs per user, evicting the least recently seen (`MAX_DEVICE_PUSH_TOKENS_PER_USER`).

- **Auth:** Required (bearer token from the app; no CSRF token needed)
- **Rate limit:** `push` category, 10/min
- **Body:** `{ token: string, platform: "android" | "ios" }` — `token` is 1–4096 characters of `[A-Za-z0-9_:-]`
- **Headers:** `X-App-Version`, when well formed, is stored with the token
- **Response:** `{ success: true }`
- **Errors:** `404 PUSH_NOT_CONFIGURED` when native push is not configured

### DELETE /api/v1/push/devices

Unregister an install for the authenticated user (on sign-out). Only the caller's own row is touched.

- **Auth:** Required
- **Rate limit:** `push` category, 10/min
- **Body:** `{ token: string }`
- **Response:** `{ success: true }`

### POST /api/v1/push/test

Dispatch a test notification to every registered browser subscription and app install for the authenticated user. Used by the Settings UI to verify notifications are wired up correctly.

- **Auth:** Required
- **Rate limit:** `push` category, 5/min
- **Response:** `{ success: true, sent: number }`

---

## Strava Routes

**File:** `server/strava.ts`

### GET /api/v1/strava/status

Check if the current user has a Strava connection.

- **Auth:** Required
- **Rate limit:** `stravaStatus` category, 60 per 15 minutes
- **Response:** `{ connected: boolean, athleteId?: string, lastSyncedAt?: string, requiresReauth?: boolean, autoSync: { enabled: boolean, webhook: boolean, intervalMinutes: number } }` — `requiresReauth: true` means Strava rejected our stored credentials (the user revoked the app on strava.com); the client should offer a Reconnect flow. `autoSync` describes how the deployment keeps Strava current without the Sync button (see [Integrations → Automatic Sync](integrations.md#automatic-sync)): `webhook` is true once the push subscription is verified, otherwise the polling fallback runs every `intervalMinutes`.

### GET /api/v1/strava/auth

Generate a Strava OAuth authorization URL with CSRF-protected signed state.

- **Auth:** Required
- **Rate limit:** `stravaAuth` category, 20 per 15 minutes, per user (the limiter runs after `isAuthenticated`; the bucket is shared with `/callback`)
- **Response:** `{ authUrl: string }` — Strava consent URL to open
- **State parameter:** HMAC-SHA256 signed with `userId:timestamp:nonce:signature`, max age enforced, single-use (atomically claimed on callback). The authorize URL also sets `approval_prompt=force`
- **Cookie:** sets the `HttpOnly`, `Secure`, `SameSite=Lax` browser-binding cookie (`__Host-fitai.strava-oauth` in production, `fitai.strava-oauth` elsewhere) holding the SHA-256 of the state, valid for the state's max age; the callback requires it ([Integrations → CSRF State Verification](integrations.md#csrf-state-verification))
- **Errors:** `500` when `STRAVA_CLIENT_ID` is not configured
- **Native app:** with `?codeChallenge=<base64url(SHA-256(verifier))>` (43 characters, else `400 VALIDATION_ERROR`) it returns `{ authUrl }` for Strava's mobile consent page with `redirect_uri` = `<APP_URL>/strava/mobile-callback` and a state carrying the challenge, and sets no cookie. The app finishes with `POST /api/v1/strava/native/complete` ([Integrations → Native App Connect](integrations.md#native-app-connect))

### GET /api/v1/strava/callback

OAuth callback handler. Exchanges authorization code for tokens, encrypts and stores them.

- **Auth:** Not required (redirect from Strava)
- **Rate limit:** `stravaAuth` category, 20 per 15 minutes (shared with `/auth`) — keyed by userId when the request carries a Clerk session, otherwise by IP
- **Query:** `code`, `state` (CSRF-verified, single-use — replays redirect to `/settings?strava=error`), `scope`
- **Cookie:** the browser-binding cookie `/auth` set must match the state, so only the browser that started the flow can complete it; a missing or mismatched cookie redirects to `/settings?strava=error` before the code is exchanged. The cookie is cleared on every outcome
- **Side effects:** Creates `stravaConnections` record with AES-256-GCM encrypted tokens; clears any `requires_reauth` tombstone on reconnect; queues the first import (a `strava-sync` job), whose failure to enqueue does not fail the connect
- **Response:** Redirect to `/settings?strava=connected`, or `/settings?strava=error` on any failure (including Strava refusing the code)

### POST /api/v1/strava/native/complete

The native app finishing a Strava connect with the `code` and `state` Strava's App Link redirect gave it, plus the verifier whose challenge it sent to `/auth`.

- **Auth:** Required (the app's bearer token; no CSRF token needed)
- **Rate limit:** `stravaAuth` category, 20 per 15 minutes (shared with `/auth`)
- **Body:** `{ code: string, state: string, verifier: string }` — `verifier` must be an RFC 7636 code verifier (43–128 of `[A-Za-z0-9._~-]`)
- **Response:** `{ success: true }`; the connection is saved and the first import queued, as for the browser callback
- **Errors:** `400 VALIDATION_ERROR` for a malformed body; `403 FORBIDDEN` when the state is invalid, expired, replayed, a browser-flow state, minted for another user, or the verifier does not match (one response for all, so it never says which); `502 EXTERNAL_API_ERROR` when Strava rejects the code

### GET /strava/mobile-callback

Strava's `redirect_uri` for the native app: an Android App Link, so normally the app opens instead of this page. Rate-limited by the `stravaAuth` bucket (20 per 15 minutes). When it does not, the server answers a static HTML page with an "Open fitai" link to itself (following it is a user gesture, which Android routes to a verified app). `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex`; nothing from the query is echoed.

### POST /api/v1/strava/sync

Incrementally sync Strava activities into workout logs (since `lastSyncedAt` with a 7-day overlap; 90-day backfill on first sync; up to 5 × 200-activity pages per call). Runs the same `syncStravaForUser()` engine as the background [automatic sync](integrations.md#automatic-sync); the button remains for an on-demand refresh.

- **Auth:** Required
- **Rate limit:** `stravaSync` category, 5 per 15 minutes, per user
- **Side effects:** Fetches activities from Strava API, maps to WorkoutLog format, deduplicates by `stravaActivityId` (and drops an activity the athlete's Garmin sync already imported), auto-refreshes expired tokens (serialized under a per-user advisory lock), enriches calories for the newest ≤25 imports from the activity-detail endpoint, then reconciles each new activity against that day's logged workouts and open plan days — attaching the recording to the workout the athlete already logged (filling only NULL metrics), completing the open plan day with a log that carries the day's prescription text but only what the recording measured (one set built from a distance/cardio recording, none from a "Weight Training" one, no compliance; nothing prescribed is copied in as an actual), or importing standalone (with a suggested match when one was plausible but not certain; see [Integrations → Activity Sync](integrations.md#activity-sync)) — and advances the `lastSyncedAt` cursor. When a recording landed on a plan day it queues a `session-streams` fetch; a Strava 401 mid-sync tombstones the connection (`requiresReauth`).
- **Response:** `{ success: true, imported: number, enriched: number, completedPlanDays: number, suggested: number, standalone: number, skipped: number, total: number, hasMore: boolean }` — `imported` is the sum of the four landing counts; `hasMore: true` means the page cap was hit and another sync will continue where this one stopped.
- **Errors:** `401 { code: "STRAVA_REAUTH_REQUIRED" }` (revoked — reconnect needed), `401 { code: "UNAUTHORIZED" }` (not connected), `429 { code: "RATE_LIMITED", retryAfterSeconds }` with a matching `Retry-After` header (Strava rate limit, after retries), `502 { code: "EXTERNAL_API_ERROR" }` (transient upstream failure), `500 INTERNAL_SERVER_ERROR` for anything else.

### DELETE /api/v1/strava/disconnect

Disconnect the Strava integration. Performs a best-effort upstream `POST /oauth/deauthorize` (non-fatal on failure) before deleting the local connection, then deletes the athlete's stored session streams (the HR/pace streams fetched from Strava). Imported workouts and their summary metrics stay.

- **Auth:** Required
- **Rate limit:** `stravaDisconnect` category, 10 per 15 minutes
- **Response:** `{ success: true }`

---

### GET /api/v1/strava/webhook

Strava's subscription-validation challenge, sent once (synchronously) while the server registers its push subscription.

- **Auth:** Not required (the request comes from Strava)
- **Rate limit:** IP-based, 300 per minute (shared with the POST below)
- **Query:** `hub.mode=subscribe`, `hub.verify_token`, `hub.challenge`
- **Response:** `200 { "hub.challenge": string }` when `hub.verify_token` matches this deployment's token (`STRAVA_WEBHOOK_VERIFY_TOKEN`, or the value derived from `STRAVA_CLIENT_SECRET`); `403 FORBIDDEN` otherwise

### POST /api/v1/strava/webhook

Strava webhook event receiver — the push half of [automatic sync](integrations.md#automatic-sync). Mounted ahead of the CSRF guard because Strava's deliveries carry neither cookie nor token.

- **Auth:** Not required and unsigned — the payload is treated as a hint only. An event never writes anything itself: it enqueues a debounced `strava-sync` job for the connected account(s) behind `owner_id`, and that job fetches from Strava with the athlete's own token and dedups like any other sync.
- **Rate limit:** IP-based, 300 per minute
- **Body:** `{ object_type: "activity" | "athlete", object_id: number, aspect_type: "create" | "update" | "delete", owner_id: number, subscription_id: number, event_time?: number, updates?: object }`
- **Response:** `200 { received: true }` immediately, for well-formed and malformed bodies alike (Strava retries non-2xx responses up to three times). Processing happens after the acknowledgement: everything is ignored while automatic sync or webhooks are switched off for the deployment (or it lacks the Strava credentials or a public `APP_URL`), and activity `delete` events, unknown athletes, tombstoned connections and events for a `subscription_id` other than the verified one are ignored; an athlete deauthorization enqueues a sync whose 401 handling tombstones the connection.

## Garmin Routes

**File:** `server/garmin.ts`

Garmin Connect sync uses a reverse-engineered SSO flow (email + password), not a public OAuth application. See [Integrations → Garmin Connect](integrations.md#garmin-connect-integration) for the rationale, safety stack, and storage model.

All mutating routes apply `protectedMutationGuards` (auth + idempotency; CSRF is enforced globally, as for every mutation). When Garmin answers a call with a 429, the server stops making such calls for 30 minutes and answers a request that needs one with HTTP 503 `GARMIN_CIRCUIT_OPEN`. A 429 to a login stops only logins: `POST /connect`, and a `POST /sync` whose stored tokens no longer work. A 429 to any other call stops every `/connect` and `/sync`. `/status` and `/disconnect` make no Garmin call, so they keep working. Both pauses are persisted to `server_runtime_cache` (`garmin:login-breaker` and `garmin:breaker`), and every instance re-reads them before each Garmin call, so a 429 seen by one instance counts on them all.

### GET /api/v1/garmin/status

Returns the Garmin connection state for the authenticated user.

- **Auth:** Required
- **Rate limit:** `garmin-status` category, 60 per 15 minutes
- **Response:** `{ connected: false }` or `{ connected: true, garminDisplayName: string | null, lastSyncedAt: string | null, lastError: string | null, syncPausedUntil: string | null }`. `syncPausedUntil` is set while every Garmin call is paused (read from the shared state first, so a pause begun on another instance shows), and until then `/connect` and `/sync` answer `503 GARMIN_CIRCUIT_OPEN`. It is `null` while only logins are paused.

### POST /api/v1/garmin/connect

Authenticate with Garmin using email + password and persist the encrypted credentials / OAuth tokens.

- **Auth:** Required
- **Rate limit:** four categories, checked in this order. The last three come after the route's own `503 GARMIN_CIRCUIT_OPEN` check, so an attempt refused there doesn't count towards them.
  - `garmin-connect`: 5 per 15 minutes per user
  - `garmin-connect-day`: 10 per day per user
  - `garmin-account`: 10 per day for one Garmin email, whichever user asks
  - `garmin-connect-app`: 60 per hour for the whole app
- **Body:** `{ email: string (valid email, max 254), password: string (1-256) }`
- **Behavior:** Logs into Garmin _before_ writing any DB row — nothing is stored on failure. Fetches `getUserProfile()` to capture the display name (optional; non-fatal if it fails).
- **Responses:**
  - `200 { success: true, garminDisplayName: string | null }`
  - `400 { code: "VALIDATION_ERROR" }` — invalid email / empty password (`validateBody`)
  - `401 { code: "GARMIN_AUTH_FAILED" }` — invalid credentials or 2SV enabled (see error translation in `server/garmin.ts`)
  - `409 { code: "GARMIN_BUSY" }` — another Garmin op for the same user is in progress (per-user mutex)
  - `429 { code: "RATE_LIMITED" }` — one of the limits above; the message says which
  - `503 { code: "GARMIN_CIRCUIT_OPEN" }` — logins or all Garmin calls are paused after a 429; the message says for how long

### DELETE /api/v1/garmin/disconnect

Removes the `garmin_connections` row for the user (credentials, tokens, display name).

- **Auth:** Required
- **Rate limit:** `garmin-disconnect` category, 10 per 15 minutes
- **Response:** `{ success: true }`

### POST /api/v1/garmin/sync

Imports the most recent activities from Garmin into `workout_logs`.

- **Auth:** Required
- **Rate limit:** `garmin-sync` category, 5 per 15-minute window per user
- **Preflight rejections (checked before login):**
  - `404 { code: "GARMIN_NOT_CONNECTED" }`
  - `429 { code: "GARMIN_SYNC_TOO_SOON" }` — less than 5 minutes since `lastSyncedAt`
  - `401 { code: "GARMIN_RECONNECT_REQUIRED" }` — prior `lastError` is set; user must disconnect + reconnect
  - `503 { code: "GARMIN_CIRCUIT_OPEN" }` — all Garmin calls are paused after a 429, or only logins are and this sync has to log in
- **Behavior:** Calls `client.getActivities(start, 20)` a page at a time until a short page, a page reaching back past the last sync less 7 days (90 days back on a first sync), or 5 pages, whichever comes first; a failed page fails the whole sync. Skips activities already imported (on a live workout or one in the recycle bin) and recordings the athlete's Strava sync already brought in, dedupes against the partial unique index `(user_id, garmin_activity_id) WHERE garmin_activity_id IS NOT NULL`, and inserts the new rows via `onConflictDoNothing`, each with its one synthesised exercise set (a distance-and-time set for runs, rides, swims, rows and walks; none for strength or generic sessions) in the same transaction (C26).
- **Success response:** `{ success: true, imported: number, skipped: number, total: number }` — `imported` is the true insert count; already-imported activities, Strava duplicates and anything caught by the partial index are rolled into `skipped`. `lastSyncedAt` is advanced, and the analytics caches are invalidated when anything was imported.
- **Error responses:** `401 GARMIN_AUTH_FAILED` (the stored session could not be restored), `502 GARMIN_API_ERROR` (a token refresh or activity fetch failed, or the login was rate limited; `lastError` is persisted, so later syncs answer `GARMIN_RECONNECT_REQUIRED`, only when Garmin rejected the credentials), `409 GARMIN_BUSY`.

---

## Health Connect Routes

**File:** `server/routes/healthConnect.ts`

The server never calls Health Connect. The Android app reads exercise sessions on the device and posts them here. See [Integrations → Health Connect](integrations.md#health-connect-integration) for source priority and the duplicate rules.

### POST /api/v1/health-connect/sync

Imports the sessions the app has read since its last Changes API token, and bins the imports of sessions deleted in Health Connect.

- **Auth:** Required (bearer token from the app; no CSRF token needed)
- **Rate limit:** `healthConnect` category, 30/min
- **Body:** `{ sessions: Session[] (max 100), deletedIds?: string[] (max 500, each 1-255 characters; default []) }` (`healthConnectSyncSchema`). A session is `{ id: string (1-255), startTime: string, endTime: string, zoneOffsetMinutes?: integer (-1080 to 1080), sportType: string (1-64), title?: string (max 200), distanceMeters?: number (0 to 1,000,000), activeCalories?: number (0 to 20,000), avgHeartRate?: integer (20-250), maxHeartRate?: integer (20-250), dataOrigin?: string (max 255) }`. `startTime` and `endTime` are ISO 8601 datetimes with an offset, and `endTime` must be after `startTime` and at most 24 hours later. `sportType` is one of Strava's sport-type names, which the app maps Health Connect's exercise types onto. `dataOrigin` is the package of the app that wrote the session.
- **Behavior:** Handles `deletedIds` first: each matching import the athlete has not taken over (no plan day, no RPE) moves to the recycle bin. Then drops every posted session that is already imported (on a live workout, or on one still in the recycle bin, so a deleted import stays deleted), that the Strava or Garmin Connect app wrote while that provider is connected here, that repeats another session in the same batch, or that matches a stored Strava, Garmin or Health Connect recording. What is left is inserted into `workout_logs` with `source: "health_connect"`, each row with its synthesised exercise set in the same transaction; the partial unique index `(user_id, health_connect_id) WHERE health_connect_id IS NOT NULL` backs the dedupe under concurrent syncs. A session's calendar date comes from its own `zoneOffsetMinutes`, else from the athlete's time zone. The analytics caches are invalidated when anything was imported or binned.
- **Response:** `{ imported: number, skipped: number, deleted: number }` — `skipped` is every posted session that did not become a new workout; `deleted` is the number of imports moved to the recycle bin.
- **Errors:** `400 { code: "VALIDATION_ERROR" }` (`validateBody`)

---

## Timeline and Export Routes

**Files:** `server/routes/workouts/workoutsTimeline.routes.ts`, `server/routes/workouts/workoutsExport.routes.ts`, and the exercise-history route in `server/routes/workouts/workoutsCrud.routes.ts`.

### GET /api/v1/timeline

Get merged timeline of planned and logged workouts.

- **Auth:** Required
- **Rate limit:** `timeline` category, 60/min
- **Query:** `planId?` (filter by plan), `limit?` (past entries per page, default 200; a larger value is clamped to 500), `before?` (`YYYY-MM-DD`, exclusive: the previous page's cursor), `offset?` (legacy flat window; no cursor is returned when it is sent). A `limit` below 1 or not a number, a negative `offset`, or a malformed `before` is `400 BAD_REQUEST`
- **Response:** `TimelineEntry[]` — merged planned + logged workouts sorted by date, newest first
- **Headers:** `X-Next-Cursor: YYYY-MM-DD` when older entries exist; echo it back as `before` for the next page

The first page (no `before`) is anchored on the athlete's today: it holds every entry dated today or later plus up to the `limit` most recent past entries, so the upcoming schedule is always complete. Pages never split a calendar date. Every entry is paged by its own `date`, which for a logged plan day is the log's date rather than the day's scheduled slot, so a session logged or dragged off its slot appears on exactly one page (C43).

Plan-day entries also carry `priority` (the session's tier, absent on rest days), `recovery` and `missedOn` (what became of a missed session — see [missed-session recovery](#get-apiv1plansdaysdayidrecovery)), `recoverable` (`true` on a missed session the timeline should ask about: undecided, a real session, not a race-week day, before its plan was retired, and missed no more than seven days ago in the athlete's timezone), `recoveryUndoable` (`true` on a folded or shortened session whose move can still be taken back: upcoming, not yet done, and missed recently enough that the card would ask about it again) and `raceDerived` (`true` when the session shown is the race, the shakeout before it or recovery after it, set by the plan's race date). Each is omitted when it doesn't apply. `dayName` is the weekday the entry sits on, read from its `date` — not the plan day's stored `dayName`, which names the slot the session was written for — so a session moved from Tuesday to Thursday reads "Thursday".

A past or `missed` plan day inside one of the athlete's [timeline annotations](#timeline-annotation-routes) (any type) carries `excused: true` and is not counted as missed; a completed or skipped day keeps its own status. Every page is also enriched before it is sent: upcoming planned entries carry `sessionEstimate`, entries with notes `coachNotes`, and every entry its `dayKind`, with `avgCadenceUnit` and `mafCompliance` where they apply.

**Response example:**

```json
[
  {
    "id": "pd_101",
    "date": "2025-03-17",
    "type": "planned",
    "status": "planned",
    "focus": "Sled Push + SkiErg",
    "mainWorkout": "4x50m sled push at 100kg, 3x500m SkiErg",
    "accessory": "3x15 wall balls",
    "notes": null,
    "planDayId": "pd_101",
    "workoutLogId": null,
    "weekNumber": 3,
    "dayName": "Monday",
    "planName": "Hyrox 8-Week Prep",
    "planId": "plan_abc"
  },
  {
    "id": "wl_202",
    "date": "2025-03-16",
    "type": "logged",
    "status": "completed",
    "focus": "Easy Run",
    "mainWorkout": "5km easy run",
    "accessory": null,
    "notes": "Felt good, kept HR under 145",
    "duration": 30,
    "rpe": 4,
    "planDayId": null,
    "workoutLogId": "wl_202",
    "source": "strava",
    "exerciseSets": [
      {
        "id": "es_501",
        "workoutLogId": "wl_202",
        "exerciseName": "easy_run",
        "category": "running",
        "setNumber": 1,
        "distance": 5000,
        "time": 30,
        "reps": null,
        "weight": null
      }
    ],
    "calories": 320,
    "distanceMeters": 5000,
    "avgHeartrate": 142,
    "maxHeartrate": 155
  }
]
```

### GET /api/v1/exercises/:exerciseName/history

Get historical exercise sets for a specific exercise, newest session first.

The name is resolved through `normalizeExerciseName`, so `RDL` finds
`romanian_deadlift`; names it can't resolve fall back to an exact match.

- **Auth:** Required
- **Rate limit:** `exerciseHistory` category, 120/min — the client fires one
  request per distinct exercise when a session is opened, so this has its own
  bucket rather than sharing `workoutHistory`
- **Query:** `sessions` (1–20, optional) — bounds the number of distinct
  training **dates** returned, not the number of rows, so a session's sets are
  never returned in part
- **Response:** Exercise set history with dates

### GET /api/v1/export

Export all training data as CSV or JSON.

- **Auth:** Required
- **Rate limit:** `export` category, 5/min
- **Query:** `format` — `"csv"` (default) or `"json"`; any other value returns the CSV
- **Response:** File download with appropriate Content-Type and Content-Disposition headers. The CSV holds workout and exercise-set rows only, and leaves out records sitting in the [recycle bin](#recycle-bin-routes). The JSON is the full data-subject export (P7, CODEBASE_ANALYSIS_2026-10-03): plans with every day and its prescription, nutrition, reviews, consents, MAF data, analytics results and the recycle bin's contents among them. Secrets (OAuth tokens, Garmin credentials, push keys) and server-internal caches are left out.

---

## Nutrition Routes

**Base path:** `/api/v1/nutrition` (paths in the table are relative to it). **Files:** `server/routes/nutrition/*`.

The entire nutrition surface is gated by the `NUTRITION_ENABLED` server flag (default `"true"`) — when it is not `"true"`, every route below returns `404 NOT_FOUND`. The AI-backed routes (`/parse/*`, `POST /insights`) additionally require AI consent and budget. Their request and response schemas are in [`docs/openapi.json`](openapi.json) (registered in `shared/openapiRoutes/nutrition.ts`); [Nutrition & Fuelling § API surface](nutrition.md#5-api-surface) covers the behaviour behind them.

| Method | Path                                   | Purpose                                                                                                          | Rate limit (per min)                 |
| ------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| GET    | `/foods/search`                        | Search local cache + Edamam + USDA + Open Food Facts (fuzzy / synonym / optional semantic)                       | `nutritionSearch` (30)               |
| GET    | `/foods/recent`                        | Recently logged foods (`FoodWithPortionMemory[]` — each food plus its `lastQuantityG` / `lastMealType`)          | `nutritionRead` (60)                 |
| GET    | `/foods/custom`                        | The user's custom foods                                                                                          | `nutritionRead` (60)                 |
| POST   | `/foods/barcode`                       | Barcode → food (Open Food Facts)                                                                                 | `nutritionBarcode` (30)              |
| POST   | `/foods`                               | Create a custom food (+ servings)                                                                                | `nutritionWrite` (30)                |
| GET    | `/foods/:id`                           | Food + named servings                                                                                            | `nutritionRead` (60)                 |
| PATCH  | `/foods/:id`                           | Edit a custom food (`409` when another athlete logged it or uses it in a recipe and the name or macros change)   | `nutritionWrite` (30)                |
| DELETE | `/foods/:id`                           | Delete a custom food (`409` if a log or recipe uses it, or it is a recipe's own food)                            | `nutritionWrite` (30)                |
| POST   | `/foods/:id/servings`                  | Add a named serving                                                                                              | `nutritionWrite` (30)                |
| DELETE | `/foods/:id/servings/:servingId`       | Delete a serving                                                                                                 | `nutritionWrite` (30)                |
| GET    | `/favorites`                           | List favourites (`FoodWithPortionMemory[]` — each food plus its `lastQuantityG` / `lastMealType`)                | `nutritionRead` (60)                 |
| POST   | `/favorites`                           | Add a favourite                                                                                                  | `nutritionFav` (30)                  |
| DELETE | `/favorites/:foodId`                   | Remove a favourite                                                                                               | `nutritionFav` (30)                  |
| POST   | `/logs`                                | Log a food                                                                                                       | `nutritionLog` (60)                  |
| PATCH  | `/logs/:id`                            | Edit a log entry                                                                                                 | `nutritionLog` (60)                  |
| DELETE | `/logs/:id`                            | Delete a log entry                                                                                               | `nutritionLog` (60)                  |
| POST   | `/logs/repeat`                         | Repeat a day / meal                                                                                              | `nutritionLog` (20)                  |
| POST   | `/logs/batch`                          | Confirm reviewed parsed items                                                                                    | `nutritionLog` (60)                  |
| GET    | `/summary`                             | Daily totals + per-meal breakdown, incl. `mealTargets`                                                           | `nutritionRead` (60)                 |
| GET    | `/summary-range`                       | Batched daily totals for a date window (one read, no per-day fan-out)                                            | `nutritionRead` (60)                 |
| GET    | `/session-fuelling/:workoutId`         | Pre/post-session fuelling windows                                                                                | `nutritionRead` (60)                 |
| GET    | `/planned-session-estimate/:planDayId` | Fuelling estimate for a session that hasn't happened yet                                                         | `nutritionRead` (60)                 |
| GET    | `/block`                               | Daily intake macros vs. training UTSS                                                                            | `nutritionRead` (60)                 |
| GET    | `/targets`                             | Current target + history                                                                                         | `nutritionRead` (60)                 |
| POST   | `/targets`                             | Set / replace the target version                                                                                 | `nutritionWrite` (30)                |
| GET    | `/micros`                              | The day's micronutrients vs. RDI                                                                                 | `nutritionRead` (60)                 |
| POST   | `/meal-targets`                        | Set / replace a per-meal target                                                                                  | `nutritionWrite` (30)                |
| DELETE | `/meal-targets/:mealType`              | Clear a per-meal target                                                                                          | `nutritionWrite` (30)                |
| POST   | `/parse/text`                          | Natural-language meal → items **(AI)**                                                                           | `parse` (5) + consent + budget       |
| POST   | `/parse/photo`                         | Photo → items **(AI)**                                                                                           | `parse` (5) + consent + budget       |
| POST   | `/parse/label`                         | Nutrition-label photo → a single food, transcribed rather than estimated; `label: null` when unreadable **(AI)** | `parse` (5) + consent + budget       |
| GET    | `/insights`                            | Last stored AI nutrition analysis                                                                                | `nutritionRead` (60)                 |
| POST   | `/insights`                            | Regenerate the analysis **(AI)**                                                                                 | `suggestions` (3) + consent + budget |
| GET    | `/recipes`                             | List recipes                                                                                                     | `nutritionRead` (60)                 |
| POST   | `/recipes`                             | Create a recipe                                                                                                  | `nutritionWrite` (30)                |
| GET    | `/recipes/:id`                         | Recipe + ingredients + per-serving macros                                                                        | `nutritionRead` (60)                 |
| PATCH  | `/recipes/:id`                         | Edit a recipe (`409` when another athlete logged it or uses it in a recipe and the name or macros change)        | `nutritionWrite` (30)                |
| DELETE | `/recipes/:id`                         | Delete a recipe (`409` while another of your recipes uses it)                                                    | `nutritionWrite` (30)                |

`/planned-session-estimate/:planDayId` is intentionally **not** an AI route: its
deterministic and pace-personalized layers must work for every athlete, so it
carries no `aiConsentCheck` middleware. The optional AI refinement on top is
gated inline instead — it is skipped unless `users.aiCoachEnabled` is true and
the AI budget allows it, and the consent flag is part of the result's cache key so opting out immediately
stops a previously refined value being replayed. The same inline pattern is used
by nutrition semantic search.

Every nutrition date (`date`, `sourceDate`, `targetDate`, `effectiveFrom`, and the `/block` and `/summary-range` `from`/`to`) must be a real calendar day written `YYYY-MM-DD`, checked by the shared `isIsoCalendarDate()`. An impossible day such as `2026-02-30` returns `400` with one issue; the old check took it and the database answered `500` (C49, `docs/CODEBASE_ANALYSIS_2026-10-03.md`).

Every response that carries a whole food row (search, recent, food detail, favourites, and the matched `food` on `/parse/text` and `/parse/photo` items) has `createdByUserId` nulled unless the caller is that food's author, so a public custom food never reveals who made it.

See [Nutrition & Fuelling](nutrition.md) for request/response shapes, the per-100g scaling model, and AI safety details.

---

## See Also

- [AI and RAG](ai-and-rag.md) -- Architecture of the RAG pipeline, embedding strategy, and coaching material processing.
- [Authentication](authentication.md) -- Clerk JWT setup, middleware configuration, and session management.
- [Nutrition & Fuelling](nutrition.md) -- The full nutrition subsystem: data model, food search, fuelling, and AI usage.
