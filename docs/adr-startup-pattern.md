# ADR: Canonical Server Startup Pattern

- **Status:** Accepted
- **Date:** 2026-05-03
- **Decision owners:** Backend maintainers

## Context

The server currently initializes in `server/index.ts` with route composition delegated to `server/routes.ts`. We need one canonical startup pattern so future refactors do not split initialization responsibilities unpredictably.

## Decision

Adopt **single startup module** as the canonical pattern.

- `server/index.ts` is the single orchestration entrypoint for process boot.
- Supporting modules remain focused and injectable (`routes`, `static`, auth mounting helpers, and middleware utilities).
- No second bootstrap path (e.g., parallel `bootstrap.ts` stack) is allowed.

> The `server/bootstrap/` directory (`appConfig.ts`, `health.ts`, `wellKnown.ts`,
> `observability.ts`, `lifecycle.ts`) is **not** a second boot path. Each module exports a helper that
> `server/index.ts` calls in sequence; none of them boots the process. That is exactly
> the "extract as helpers" shape the migration constraints below require.

## Canonical middleware order

Startup must preserve this order. Reconciled against `server/index.ts` and `server/routes.ts`
on 2026-11-16; [Server § Middleware Stack](server.md#middleware-stack) carries the same list with
the per-entry rationale. `server/__tests__/middlewareOrder.test.ts` pins it: it boots the real
`server/index.ts` with its I/O mocked, in development and in production mode, and fails unless
every step below that `server/index.ts` mounts is in the app's stack in this order (`registerRoutes()`
stands in for items 13–16 as one step). Change the list and the test together.

1. App settings — `trust proxy`, `x-powered-by` (`configureApp`, `server/bootstrap/appConfig.ts`)
2. `compression`, with `text/event-stream` exempted so SSE is not held in the gzip buffer
3. Health endpoint — registered **before CORS** so platform probes, which send no `Origin`, always reach it
4. Digital Asset Links route (`/.well-known/assetlinks.json`) — also ahead of CORS, auth and the static fallback, which would otherwise answer it with `index.html`
5. CORS
6. CSP nonce middleware (production only; development uses `'unsafe-inline'`) — **must** precede helmet, which reads the nonce for `script-src`
7. `helmet` (CSP, HSTS, referrer policy)
8. `Permissions-Policy`
9. Body parsers — the default 100 kb `express.json`, which skips the few large-body paths (their parsers run inside the protected route stack, after auth and the rate limiter), then `urlencoded`
10. `cookie-parser`
11. HTTP request logger (`pino-http`)
12. Request context enrichment (request id only; Clerk has not run yet at this point, so no user id is bound)
13. `Cache-Control: no-store` on `/api/v1`, ahead of anything that can answer, then auth middleware mounting (Clerk) — inside `registerRoutes()`
14. Native app version gate — inside `registerRoutes()`, ahead of CSRF so an outdated build gets its update prompt rather than an auth or CSRF error
15. CSRF token issuance, then the CSRF protection mount — inside `registerRoutes()`. The Strava webhook and email-unsubscribe routes mount between the two, because their callers carry no token
16. API route registration — inside `registerRoutes()`, behind the write hook that drops the cached coach-chat training context
17. Swagger UI (development only)
18. Central error handler, then the Sentry Express error handler
19. Static/Vite fallback mounts (environment-dependent). Their catch-all is also the 404, which is why it mounts last — ahead of it, it would swallow every route above

Items 1–12 are wired directly in `server/index.ts`; 13–16 inside `registerRoutes()`
(`server/routes.ts`); 17–19 after it returns.

Before item 1, `server/index.ts` runs the dev-auth-bypass guard (exits in production),
`configureObservability()` and the startup config warnings; importing `server/env.ts` has
already validated the environment and thrown on any failure. After item 12 the HTTP server
starts listening, then the startup tasks run in named phases (`ssrf_guard` when
`AI_TEXT_BASE_URL` is set, `db_maintenance`, `queue`, `cron`, `routes`, `ready`); items
13–19 are mounted during the `routes` phase. A failure in any phase is logged as fatal and
sent to Sentry, but the process keeps running: the health endpoints answer `503` with the
failed phase instead of becoming ready. Shutdown (`registerShutdownHandlers()`,
`server/bootstrap/lifecycle.ts`) runs on `SIGTERM`/`SIGINT`: stop cron, drain SSE streams,
close the HTTP server, stop the queue, end both database pools, flush Sentry, with a 60 s
forced exit. `registerProcessErrorHandlers()` (`server/bootstrap/observability.ts`) exits
with code 1 after an uncaught exception or unhandled rejection, once Sentry has flushed
(bounded at 2 s).

## Migration constraints

- Keep `server/index.ts` as the only startup entrypoint exported for runtime boot.
- New startup concerns must be extracted as helpers and called from `server/index.ts`, not from an alternative boot file.
- Middleware reordering is a breaking change unless justified in a follow-up ADR.
- Any migration to a modular bootstrap architecture requires:
  - a superseding ADR,
  - equivalence tests for middleware ordering (`server/__tests__/middlewareOrder.test.ts` is the
    one to keep passing),
  - a phased rollout that keeps one canonical runtime entrypoint at each phase.
