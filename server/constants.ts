/** Milliseconds in one day (24 * 60 * 60 * 1000) */
export const MS_PER_DAY = 86_400_000;

/** Default rate-limit window for per-endpoint limiters (1 minute) */
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;

/** Rate-limit window for static/proxy routes (15 minutes) */
export const RATE_LIMIT_WINDOW_15M_MS = 15 * 60 * 1000;

/** Rate-limit window for a cap the whole app shares (1 hour) */
export const RATE_LIMIT_WINDOW_1H_MS = 60 * 60 * 1000;

/** Analytics cache time-to-live (5 minutes) */
export const ANALYTICS_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * How long the coach chat reuses an athlete's training context (5 minutes).
 * Writes drop it sooner (server/services/trainingContextCache.ts); this is the
 * backstop for a write on another instance.
 */
export const TRAINING_CONTEXT_CACHE_TTL_MS = 5 * 60 * 1000;

/** Maximum age for Strava OAuth state tokens (10 minutes) */
export const STRAVA_STATE_MAX_AGE_MS = 10 * 60 * 1000;

/** Timeout for external HTTP requests (e.g. Strava API) */
export const EXTERNAL_API_TIMEOUT_MS = 15_000;

/**
 * Socket timeout for one web-push delivery. web-push sets none unless it is
 * passed, so an endpoint that accepts the connection and never answers would
 * hang the send, and the nutrition-reminder cron awaiting it under its
 * advisory lock, forever. S2 (CODEBASE_ANALYSIS_2026-10-03)
 */
export const PUSH_SEND_TIMEOUT_MS = 10_000;

/**
 * Hard timeout budget for a single AI request (including all retries).
 * Reasoning-model calls on complex prompts routinely take
 * 30-60 seconds. The coach runs in a background pg-boss job so there is
 * no user-facing response waiting on it — prefer giving the model
 * enough time to finish over failing fast. Previous 30s budget was
 * consistently timing out and tripping the circuit breaker before any
 * suggestion or review note could be written.
 */
export const AI_REQUEST_TIMEOUT_MS = 120_000;

/**
 * Timeout for a single AI API call attempt. Matched to the upper end of
 * observed reasoning-model latency on coaching prompts.
 */
export const AI_CALL_TIMEOUT_MS = 90_000;

/**
 * Per-attempt timeout for plan-generation reasoning chunks. These run off the
 * HTTP path inside a pg-boss job (JOB_TIMEOUT_MS = 50min), so they can afford
 * far more than the default 90s AI_CALL_TIMEOUT_MS. The reasoning model takes
 * 60-120+ s per dense 2-week chunk; 90s was killing every call.
 */
export const PLAN_GENERATION_AI_TIMEOUT_MS = 300_000; // 5 minutes

/**
 * Age past which a plan still `pending`/`generating` is treated as stranded
 * and failed (`failStalePlanGenerations`), at boot and by the
 * stalePlanGenerations cron. It must exceed a real generation, which the
 * pg-boss job bounds at 50 min (JOB_TIMEOUT_MS) inside a 60-min expiry. The
 * age runs from the stub's INSERT (`generationStartedAt`), not from when a
 * worker picks the job up, so it is not a hard guarantee: a job that sat in
 * the queue behind slow generations (one at a time per instance) can be
 * failed before or while it runs, and executePlanGeneration then writes
 * `generating`/`ready` over the `failed`. Rare, and nothing is lost.
 */
export const STALE_PLAN_GENERATION_THRESHOLD_MS = 60 * 60 * 1000;

/** Hard maximum for one timeline response (also the legacy offset default). */
export const DEFAULT_TIMELINE_LIMIT = 500;

/**
 * Past entries on the first timeline page. The cursor contract (P3) always
 * returns everything from the athlete's today forward, so the schedule is
 * complete, plus this many past entries; older pages are fetched on demand
 * with `?before=<date>` instead of shipping the whole history at once.
 */
export const DEFAULT_TIMELINE_PAGE_SIZE = 200;

/**
 * Upper bound on timeline entries loaded when building AI coaching context
 * (`buildTrainingContext`). Unlike the HTTP timeline route, that path has no
 * caller-supplied limit, so without this it loads the user's ENTIRE history
 * (every scheduled day + workout + hydrated exercise set) on every auto-coach
 * run and chat turn — the heaviest read in the app, scaling with tenure.
 * The coaching context only needs recent training (its sibling load/exercise
 * reads use a 70-day window; the decision engine looks at the last 7 days and
 * last 3 RPEs), so a generous recent-history window both fixes the unbounded
 * read and keeps the derived stats focused on current form. 400 comfortably
 * exceeds 70 days even for twice-daily athletes.
 */
export const AI_CONTEXT_TIMELINE_LIMIT = 400;

/** Default pagination limit for list endpoints */
export const DEFAULT_PAGE_LIMIT = 50;

/** Hard maximum for pagination limit to prevent unbounded reads */
export const MAX_PAGE_LIMIT = 200;

/** Main DB connection timeout (10s to handle cold-start and cross-region latency) */
export const DB_CONNECTION_TIMEOUT_MS = 10_000;

/** Vector/RAG DB connection timeout */
export const VECTOR_DB_CONNECTION_TIMEOUT_MS = 10_000;

/** DB idle timeout */
export const DB_IDLE_TIMEOUT_MS = 30_000;

/** DB statement timeout */
export const DB_STATEMENT_TIMEOUT_MS = 30_000;

/**
 * PG `statement_timeout` for pg-boss's internal pool (W12). Has to sit
 * between the longest legitimate job query (plan-gen retries can take
 * several minutes) and `JOB_TIMEOUT_MS = 50min` in server/queue.ts —
 * 45min gives PG time to kill a hung query so the connection returns to
 * pg-boss's pool before the JS-side timeout fires, instead of staying
 * pinned to a wedged session until pg-boss's 60-minute job expiry
 * (`expireInSeconds` in server/queue.ts) notices. Applied via the PG
 * `options` URL parameter when constructing the queue.
 */
export const PGBOSS_STATEMENT_TIMEOUT_MS = 45 * 60 * 1000;

/**
 * Dimension count of the embedding model (gemini-embedding-001, in
 * server/gemini/client.ts), and so of the pgvector columns it fills. It lives
 * here rather than beside the model so the storage layer can size its vector
 * queries without importing the Gemini client, which imported back into
 * storage through aiUsageService (S-importCycle, REFACTORING_REVIEW 2026-09-23).
 */
export const EMBEDDING_DIMENSIONS = 3072;

// The station list lives in shared/raceConstants.ts (HYROX_STATION_ORDER), and
// coverage over it in shared/stationCoverage.ts. The duplicates that used to
// sit here were one of three copies that had drifted apart.
