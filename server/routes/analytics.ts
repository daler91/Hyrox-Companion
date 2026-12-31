import { dateStringSchema, type RacePredictionResponse, type User, weeklyReviewIntentSchema, type WorkoutLog } from "@shared/schema";
import { sql } from "drizzle-orm";
import { type NextFunction, type Request as ExpressRequest, type Request, type Response,Router } from "express";
import { z } from "zod";

import { isAuthenticated } from "../clerkAuth";
import { db } from "../db";
import { env } from "../env";
import { reqLogger } from "../logger";
import { asyncHandler, rateLimiter, validateBody } from "../routeUtils";
import { getTrainingAnchor, regenerateAndStoreRacePrediction } from "../services/analyticsPersistence";
import { type CacheEntry, createCoalescedCache } from "../services/analyticsRouteCache";
import { calculateExerciseAnalytics, type ExerciseSetWithDate, personalRecordsForPeriod } from "../services/analyticsService";
import { assembleTrainingOverview } from "../services/trainingOverviewLoader";
import { assembleTrainingSummary } from "../services/trainingSummaryService";
import { getWeekRangeForDate } from "../services/weeklyProgress";
import { buildWeeklyReview, isWeekParamValid } from "../services/weeklyReviewService";
import { storage } from "../storage";
import type { SlimLoggedExerciseSet } from "../storage/shared";
import { getLocalDateStrSafe } from "../timezone";
import { getUserId } from "../types";
import { safeEqualDigest } from "../utils/safeEqualDigest";
import { protectedPost } from "./_helpers/protectedRouteBuilder";
import { readStoredAnalysis } from "./_helpers/storedAnalysis";

const router = Router();


// Exercise-sets cache. Exported for testing only so tests can clear it.
export const _cacheForTesting = new Map<string, CacheEntry<ExerciseSetWithDate[]>>();
const getExerciseSetsCoalesced = createCoalescedCache(
  _cacheForTesting,
  "",
  // `onlyTraining` here, not just in the loader's defaults: this route INJECTS
  // its caches, so a filter applied only there never reaches the live path.
  (userId, from, to) =>
    storage.analytics.getAllExerciseSetsWithDates(userId, from, to, { onlyTraining: true }),
);

// Personal Records use a column-slim fetch (only the fields calculatePersonalRecords
// reads), so they get their own coalesced cache namespaced with `pr-`.
export const _prCacheForTesting = new Map<string, CacheEntry<SlimLoggedExerciseSet[]>>();
const getPersonalRecordSetsCoalesced = createCoalescedCache(
  _prCacheForTesting,
  "pr-",
  // Serves /personal-records, /exercise-analytics and the training-overview
  // mileage delta — all training surfaces, so all filtered.
  (userId, from, to) =>
    storage.analytics.getExerciseSetsForPersonalRecords(userId, from, to, { onlyTraining: true }),
);

export function validDate(val: unknown): string | undefined {
  if (!val) return undefined;
  const parsed = dateStringSchema.safeParse(val);
  return parsed.success ? parsed.data : undefined;
}

type DateQuery = { from?: string; to?: string };
type DateReq = ExpressRequest<Record<string, never>, unknown, unknown, DateQuery>;

// UTC calendar-day helpers now live in services/trainingOverviewLoader (shared
// with the Overview AI analysis path so both compute the same windows).
// Re-exported here so the existing analytics route tests keep importing them
// from this module.
export { addCalendarDays } from "../services/trainingOverviewLoader";

async function parseDateParams(
  req: DateReq,
  res: Response,
): Promise<{ from?: string; to?: string; user: User | undefined } | null> {
  const from = validDate(req.query.from);
  const rawTo = validDate(req.query.to);

  if (req.query.from && !from) {
    res.status(400).json({ error: "Invalid 'from' date format", code: "BAD_REQUEST" });
    return null;
  }
  if (req.query.to && !rawTo) {
    res.status(400).json({ error: "Invalid 'to' date format", code: "BAD_REQUEST" });
    return null;
  }
  // Clamp a future `to` to today so `?to=2099-01-01` can't silently
  // return an empty window. The cost of a silent empty-result reply is
  // worse than a visible off-by-one on the upper bound.
  //
  // The ATHLETE's today: the client sends its local date, and workout dates
  // are athlete-local. Against the UTC date, an athlete east of UTC lost
  // today's sessions from PRs, progression and the overview every local
  // morning (until 10:00 in Sydney) — C4 (CODEBASE_ANALYSIS_2026-10-03). The
  // user row is returned so handlers that need it don't fetch it twice.
  const user = await storage.users.getUser(getUserId(req));
  const today = getLocalDateStrSafe(new Date(), user?.userTimezone);
  const to = rawTo && rawTo > today ? today : rawTo;
  return { from, to, user };
}

function secretsMatch(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  return safeEqualDigest(provided, expected);
}

function requireInternalAnalyticsSecret(req: ExpressRequest, res: Response, next: NextFunction): void {
  const header = req.headers["x-internal-analytics-secret"];
  const provided = Array.isArray(header) ? undefined : header;
  if (!secretsMatch(provided, env.INTERNAL_ANALYTICS_SECRET)) {
    res.status(401).json({ error: "Unauthorized", code: "UNAUTHORIZED" });
    return;
  }
  next();
}

type WeekQuery = { week?: string };
type WeekReq = ExpressRequest<Record<string, never>, unknown, unknown, WeekQuery>;

// The athlete's own Monday→Sunday week. `?week=` accepts any date inside the
// wanted week (see resolveReviewWeek) and defaults to the last completed one.
// Not persisted and not AI-gated: it is four bounded queries over data the
// weekly summary email already reads once a week.
router.get("/api/v1/weekly-review", isAuthenticated, rateLimiter("analytics", 20), asyncHandler(async (req: WeekReq, res: Response) => {
    const userId = getUserId(req);
    const { week } = req.query;

    if (week !== undefined && !isWeekParamValid(week)) {
      res.status(400).json({ error: "Invalid 'week' date format", code: "BAD_REQUEST" });
      return;
    }

    res.json(await buildWeeklyReview(storage, userId, { week, includeSessionGrades: true }));
  }));

// Write (or clear) the athlete's intent for a week. Keyed on the same week the
// review is keyed on, so the row the GET reads back is the row this wrote.
// POST rather than PUT despite being an idempotent upsert: the repo has no PUT
// routes and the route-builder/compliance test only knows post/patch/delete.
protectedPost(
  router,
  "/api/v1/weekly-review/intent",
  { limiter: rateLimiter("analytics", 20), middleware: [validateBody(weeklyReviewIntentSchema)] },
  async (req: Request<Record<string, never>, unknown, z.infer<typeof weeklyReviewIntentSchema>>, res: Response) => {
    const userId = getUserId(req);
    const { week, intent } = req.body;

    // Anchor to the Monday rather than trusting the client to send one: the
    // unique index is on (user_id, week_start), so a mid-week date would open
    // a second row for a week that must only ever hold one intent.
    const { weekStart } = getWeekRangeForDate(week);
    const trimmed = intent?.trim() ?? "";
    const row = await storage.weeklyReviews.setIntent(userId, weekStart, trimmed === "" ? null : trimmed);

    res.json({ weekStart: row.weekStart, intent: row.intent });
  },
);

router.get("/api/v1/personal-records", isAuthenticated, rateLimiter("analytics", 20), asyncHandler(async (req: DateReq, res: Response) => {
    const userId = getUserId(req);
    const dates = await parseDateParams(req, res);
    if (!dates) return;

    // Preferences are read per request, not cached with the sets: the caches
    // hold raw stamped rows and conversion happens here, so a unit switch is
    // reflected on the next request instead of after the cache TTL.
    const { user } = dates;
    // The whole history whatever the window: a record is a record against all of
    // it. The Timeline's undated request reads the same cache entry.
    const prSets = await getPersonalRecordSetsCoalesced(userId);
    res.json(
      personalRecordsForPeriod(prSets, dates, {
        weightUnit: user?.weightUnit,
        distanceUnit: user?.distanceUnit,
      }),
    );
  }));

// ⚡ Bolt Optimization: calculateExerciseAnalytics only reads the same scalar
// fields as calculatePersonalRecords (see the SlimLoggedExerciseSet narrowing
// in analyticsService.ts), so this route shares the column-slim
// getPersonalRecordSetsCoalesced cache instead of the fat getExerciseSetsCoalesced
// one below (which stays fat only for /training-overview, whose trainingLoad
// calc needs the planned*/setNumber columns Slim doesn't carry). For "all time"
// it shares the entry /personal-records reads; for a shorter window the two
// differ, because records are always judged on the whole history.
router.get("/api/v1/exercise-analytics", isAuthenticated, rateLimiter("analytics", 20), asyncHandler(async (req: DateReq, res: Response) => {
    const userId = getUserId(req);
    const dates = await parseDateParams(req, res);
    if (!dates) return;

    const { user } = dates;
    const allSets = await getPersonalRecordSetsCoalesced(userId, dates.from, dates.to);
    res.json(calculateExerciseAnalytics(allSets, { weightUnit: user?.weightUnit, distanceUnit: user?.distanceUnit }));
  }));

// Race Predictor — predicted HYROX finish time from the athlete's logged
// history. No aiConsentCheck: the endpoint degrades gracefully to a
// deterministic estimate when AI is disabled/unconsented/over budget, and only
// calls the model when consent + budget allow (handled inside the service).
//
// Stored-first: returns the LAST persisted prediction instantly (no AI spend)
// so the tab paints on open without a spinner, flagging `stale` when a workout
// was logged after it was generated. Only an athlete who has none yet gets one
// generated here.
router.get("/api/v1/race-prediction", isAuthenticated, rateLimiter("race-prediction", 12), asyncHandler(async (req: ExpressRequest, res: Response) => {
    // Training logs only for the anchor, as the prediction reads (PF10).
    const stored = await readStoredAnalysis<RacePredictionResponse>(getUserId(req), "race_prediction", getTrainingAnchor);
    if (stored) {
      res.json(stored);
      return;
    }
    await sendFreshRacePrediction(req, res);
  }));

// The manual refresh. A POST, not a query flag on the GET: a GET carries no
// CSRF check and is fired by anything that loads a URL, an image in the
// coach's own reply included, and this spends AI budget and replaces the
// stored prediction. Shares the GET's rate-limit bucket.
protectedPost(router, "/api/v1/race-prediction", { limiter: rateLimiter("race-prediction", 12) }, sendFreshRacePrediction);

async function sendFreshRacePrediction(req: ExpressRequest, res: Response): Promise<void> {
  const prediction = await regenerateAndStoreRacePrediction(getUserId(req), reqLogger(req));
  // Generated against the current latest workout, so never stale.
  res.json({ ...prediction, stale: false });
}

// Workout-logs cache — same coalescing pattern as above, namespaced with a
// `wl-` prefix so the shared `createCoalescedCache` helper can stay generic.
export const _workoutLogCacheForTesting = new Map<string, CacheEntry<WorkoutLog[]>>();
const getWorkoutLogsCoalesced = createCoalescedCache(
  _workoutLogCacheForTesting,
  "wl-",
  (userId, from, to) =>
    storage.analytics.getWorkoutLogsByDateRange(userId, from, to, { onlyTraining: true }),
);

// The home summary card's bounded payload (P4). Registered under the
// training-overview path on purpose: the client keys it as a child of
// QUERY_KEYS.trainingOverview, so every existing overview invalidation refreshes
// it without a second list of call sites.
router.get("/api/v1/training-overview/summary", isAuthenticated, rateLimiter("analytics", 20), asyncHandler(async (req: Request, res: Response) => {
    res.json(await assembleTrainingSummary(getUserId(req)));
  }));

router.get("/api/v1/training-overview", isAuthenticated, rateLimiter("analytics", 20), asyncHandler(async (req: DateReq, res: Response) => {
    const userId = getUserId(req);
    const dates = await parseDateParams(req, res);
    if (!dates) return;

    // Delegate to the shared assembly, injecting the route's request-coalescing
    // caches so rapid tab refetches still collapse to a single storage call.
    res.json(
      await assembleTrainingOverview(userId, dates.from, dates.to, {
        workoutLogs: getWorkoutLogsCoalesced,
        exerciseSets: getExerciseSetsCoalesced,
        // Shares the slim cache with /personal-records: when both fire for the
        // same window they collapse to one fetch instead of two.
        slimExerciseSets: getPersonalRecordSetsCoalesced,
      }),
    );
  }));


router.get("/api/v1/analytics/internal/structured-exercise-health", isAuthenticated, rateLimiter("internalAnalytics", 5), requireInternalAnalyticsSecret, asyncHandler(async (_req, res) => {
  const rollups = await db.execute<{ day: string; total_rows: number; structured_rows: number; legacy_only_rows: number; failed_hydration_backlog: number; legacy_only_pct: number }>(sql`
    select day, total_rows, structured_rows, legacy_only_rows, failed_hydration_backlog, legacy_only_pct
    from structured_exercise_health_daily_rollups
    where day >= (current_date - interval '30 days')
    order by day desc
  `);
  const counters = await db.execute<{ day: string; owner_type: string; source: string; counter_name: string; value: number }>(sql`
    select day, owner_type, source, counter_name, value
    from structured_exercise_health_counters
    where day = current_date
    order by owner_type, source, counter_name
  `);
  res.json({ rollups: rollups.rows, counters: counters.rows });
}));

export default router;
