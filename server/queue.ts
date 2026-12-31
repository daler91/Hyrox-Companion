import { randomUUID } from "node:crypto";

import { ANALYTICS_FEATURES, type AnalyticsFeature, type GeneratePlanInput } from "@shared/schema";
import pLimit from "p-limit";
import { type Job,PgBoss, type SendOptions } from "pg-boss";

import { PGBOSS_STATEMENT_TIMEOUT_MS } from "./constants";
import { pool } from "./db";
import {
  type EmailJobName,
  processAnalysisDigest,
  processMafTestReminder,
  processMissedWorkoutReminder,
  processTodaySessionBrief,
  processWeeklyReviewReminder,
  processWeeklySummary,
} from "./emailScheduler";
import { env } from "./env";
import { logger } from "./logger";
import { getEmbedJobIdentifiers, getUserIdFromJob } from "./queue.utils";
import { getRequestContext, runWithRequestContext } from "./requestContext";
import { checkAiBudget } from "./services/aiUsageService";
import { triggerAutoCoach } from "./services/coachService";
import { executePlanGeneration } from "./services/planGenerationService";
import { embedCoachingMaterial } from "./services/ragService";
import { dispatchRecomputeAnalytics } from "./services/recomputeAnalyticsDispatch";
import { invalidateTrainingContext } from "./services/trainingContextCache";
import { storage } from "./storage";

if (!env.DATABASE_URL) {
  throw new Error("DATABASE_URL must be set. Did you forget to provision a database?");
}

/**
 * Build the pg-boss connection URL with a PG-side `statement_timeout` set on
 * every session pg-boss opens (W12). pg-boss owns its own pool internally
 * (separate from server/db.ts's request pool), so the
 * `DB_STATEMENT_TIMEOUT_MS = 30s` configured there does NOT apply to job
 * handlers — a hung DB query inside a job would otherwise wedge the
 * connection until pg-boss's 60-min job expiry (`expireInSeconds`) noticed.
 *
 * Done via the libpq `options` URL parameter (`-c statement_timeout=...`)
 * because pg-boss's DatabaseOptions interface doesn't expose
 * `statement_timeout` directly and the URL approach works without a
 * custom IDatabase adapter.
 */
export function buildQueueConnectionString(baseUrl: string): string {
  const url = new URL(baseUrl);
  // Preserve any existing `options` the operator may have set, prepended.
  const existing = url.searchParams.get("options");
  const ourOption = `-c statement_timeout=${PGBOSS_STATEMENT_TIMEOUT_MS}`;
  url.searchParams.set("options", existing ? `${existing} ${ourOption}` : ourOption);
  return url.toString();
}

export const queue = new PgBoss(buildQueueConnectionString(env.DATABASE_URL));

/**
 * How long a job may stay active before pg-boss fails it (and, with retries
 * left, re-dispatches it). pg-boss 12 reads `expireInSeconds` only: these
 * options once said `expireInMinutes: 60`, which it silently ignored, so every
 * job got the 15-minute queue default (D9, CODEBASE_ANALYSIS_2026-10-03). The
 * `satisfies SendOptions` below makes a misspelt option a compile error.
 */
const JOB_EXPIRE_SECONDS = 60 * 60;

/**
 * Default job options for idempotent handlers: retry up to 3 times with
 * exponential backoff, expire after 60 min. Handlers must tolerate being
 * invoked multiple times for the same job (e.g. pure DB reads/writes by
 * materialId, or operations protected by DB-level uniqueness).
 */
export const DEFAULT_JOB_OPTIONS = {
  retryLimit: 3,
  retryBackoff: true,
  expireInSeconds: JOB_EXPIRE_SECONDS,
} as const satisfies SendOptions;

/**
 * Options for non-idempotent jobs: no retries. Use this for handlers
 * with side effects that cannot be safely replayed (e.g. sending email).
 * The email handlers claim the send (a conditional UPDATE stamping the
 * "sent" marker) before sending, so a rerun would find the claim taken and
 * send nothing, and they send a push alongside, which a rerun must not
 * repeat. The email itself is retried inside sendEmail (server/email.ts),
 * under an idempotency key, so a short Resend failure no longer costs it.
 */
export const NO_RETRY_JOB_OPTIONS = {
  retryLimit: 0,
  expireInSeconds: JOB_EXPIRE_SECONDS,
} as const satisfies SendOptions;

// Midnight analytics recompute contract — the queue name and payload shape
// shared between the producer (analyticsRecomputeScheduler) and the worker
// below. Defined here (the queue registry) so the scheduler depends on the
// queue module and not vice-versa.
export const RECOMPUTE_ANALYTICS_QUEUE = "recompute-analytics";

export interface RecomputeAnalyticsJobData {
  userId: string;
  feature: AnalyticsFeature;
  localDate: string;
  /**
   * Set for an out-of-schedule refresh after the athlete switched training
   * style (enqueueTrainingStyleRecompute). Such a job skips the once-per-day
   * claim and leaves `recomputedOn` alone, so neither it nor the midnight run
   * blocks the other. A1 (CODEBASE_ANALYSIS_2026-10-03)
   */
  trigger?: "training_style_change";
}

// Reserved job-payload key carrying the originating request's correlation id
// across the pg-boss boundary (S19) so async-job logs trace back to the request
// that enqueued them.
const TRACE_REQUEST_ID_KEY = "__requestId";

/**
 * Stamp the originating request's correlation id onto a job payload. Exported
 * for producers that call `queue.send` with bespoke options (debounce keys,
 * custom retry policies) instead of going through sendJob/sendJobNoRetry.
 */
export function withTrace(data: Record<string, unknown>): Record<string, unknown> {
  const requestId = getRequestContext()?.requestId;
  return requestId ? { ...data, [TRACE_REQUEST_ID_KEY]: requestId } : data;
}

/** Send a job with default retry/expiry options (idempotent handlers). */
export function sendJob(name: string, data: Record<string, unknown>) {
  return queue.send(name, withTrace(data), DEFAULT_JOB_OPTIONS);
}

/** Send a non-idempotent job (no retries). Use for email-send-like jobs. */
export function sendJobNoRetry(name: string, data: Record<string, unknown>) {
  return queue.send(name, withTrace(data), NO_RETRY_JOB_OPTIONS);
}

/**
 * Best-effort deletion of a user's pending/active pg-boss jobs, used on account
 * deletion so transient job payloads (userId, and plan-generation input) do not
 * linger at rest after erasure. pg-boss exposes no "delete by data filter", so
 * this deletes from its job table directly via the app pool (same database).
 * `userId` is stored at the job-data top level for every queue (getUserIdFromJob).
 * Every handler already no-ops for a deleted user, so callers may treat a
 * failure here as non-fatal (W17) — but not as unremarkable: the rows hold the
 * athlete's id and job inputs, so a failed purge leaves personal data at rest
 * after an erasure that reported success. Callers surface that at error level.
 *
 * Returns the number of rows removed so the caller can record it.
 *
 * Note: pg-boss v12 keeps completed/failed jobs in per-queue partitions of
 * `pgboss.job` until its retention maintenance deletes them — there is no
 * separate `pgboss.archive` table in this schema version. Deleting from the
 * partitioned parent propagates to all partitions, so this purge reaches
 * completed jobs too.
 */
export async function purgeUserJobs(userId: string): Promise<number> {
  const result = await pool.query(`DELETE FROM pgboss.job WHERE data->>'userId' = $1`, [userId]);
  return result.rowCount ?? 0;
}

queue.on("error", (error: Error) => {
  logger.error(error, "[pg-boss] error");
});

// Bound in-batch parallelism across all workers. pg-boss may deliver a
// batch of jobs in one callback; processing them with unbounded Promise.all
// floods the DB and downstream APIs under backlog spikes
// (CODEBASE_AUDIT.md §3).
const IN_BATCH_CONCURRENCY = 2;

// Per-job wall-clock timeout. pg-boss's expiry (JOB_EXPIRE_SECONDS, 60 min)
// fails the job but does not stop the handler, so a hung AI / HTTP call would
// keep running after its slot was freed (W5). We reject the job promise well
// before the 60min expire so pg-boss sees it as failed and can retry.
//
// Kept deliberately 10 minutes BELOW expire (not 5) so that when the JS
// rejection fires, any orphaned upstream fetch/provider call still in Node's
// event loop has time to complete (or time out on its own AbortSignal)
// before pg-boss's expire treats the job as re-dispatchable
// (CODEBASE_AUDIT.md Warning-17).
const JOB_TIMEOUT_MS = 50 * 60 * 1000;

export async function runWithTimeout<T>(
  label: string,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  try {
    return await Promise.race<T>([
      fn(controller.signal),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          // Aborts the signal so downstream callers that accept it
          // (fetch, Gemini SDK, custom AbortSignal listeners) can tear
          // down promptly rather than running to completion after the
          // timeout reject propagates.
          controller.abort();
          reject(new Error(`[pg-boss] ${label} job exceeded ${JOB_TIMEOUT_MS / 60_000}min timeout`));
        }, JOB_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Resolve the correlation id for a job: the propagated request id if the job
// was enqueued within a request, else a fresh id so cron-originated jobs are
// still self-correlated (S19).
function jobRequestId(job: Job): string {
  const fromPayload = (job.data as Record<string, unknown> | undefined)?.[TRACE_REQUEST_ID_KEY];
  return typeof fromPayload === "string" && fromPayload.length > 0 ? fromPayload : randomUUID();
}

// Field names present on a job payload, for diagnostics — WITHOUT logging the
// values, which carry userId and (for plan-generation) user input (W17).
export function jobDataKeys(job: Job): string[] {
  return job.data && typeof job.data === "object" ? Object.keys(job.data) : [];
}

/**
 * Runs `processJob` against every job in the batch with bounded parallelism
 * and `Promise.allSettled` semantics so a single poison job does not stop the
 * others from running. Aggregates failures into a summary error so pg-boss
 * still sees the batch as failed when any job failed.
 *
 * pg-boss fails — and retries — the WHOLE batch when the handler throws,
 * including jobs that succeeded. That is harmless today only because every
 * `queue.work()` here uses the default batchSize of 1, so a batch is one job.
 * Raising batchSize would re-run successful jobs on retry (duplicate AI spend
 * for auto-coach and plan generation), so it needs per-job completion first.
 */
export async function runBatch<T>(
  queueName: string,
  jobs: Job[],
  processJob: (job: Job) => Promise<T>,
): Promise<void> {
  const limit = pLimit(IN_BATCH_CONCURRENCY);
  const results = await Promise.allSettled(
    jobs.map((job) =>
      limit(() =>
        runWithRequestContext({ requestId: jobRequestId(job) }, () => processJob(job)).finally(() => {
          // A job for an athlete may have written their training data (the
          // auto-coach, a device sync, a new plan), so the coach chat's cached
          // context for them is dropped, whether the job succeeded or not.
          const userId = getUserIdFromJob(job);
          if (userId) invalidateTrainingContext(userId);
        }),
      ),
    ),
  );
  const failed = results.filter((r) => r.status === "rejected");
  if (failed.length > 0) {
    logger.warn(
      { queue: queueName, failedCount: failed.length, batchSize: jobs.length },
      `[pg-boss] batch had failures`,
    );
    throw new Error(
      `Batch processing failed for ${failed.length}/${jobs.length} ${queueName} jobs`,
    );
  }
}

async function requireUserFromJob(job: Job, queueName: string) {
  const userId = getUserIdFromJob(job);
  if (!userId) {
    // jobId is a pg-boss UUID and
    // dataKeys are payload field NAMES (not values); no PII or secrets.
    // bearer:disable javascript_lang_logger_leak
    logger.warn({ jobId: job.id, dataKeys: jobDataKeys(job) }, `[pg-boss] Missing userId on ${queueName} job, skipping`);
    return null;
  }

  const user = await storage.users.getUser(userId);
  if (!user) {
    logger.warn({ jobId: job.id, userId }, `[pg-boss] User not found, skipping ${queueName} job`);
    return null;
  }

  return { userId, user };
}

async function registerUserEmailWorker({
  queueName,
  process,
}: {
  readonly queueName: EmailJobName | "send-maf-test-reminder";
  // Never called with a null context: jobs whose user can't be resolved are
  // skipped (and logged) before `process` runs.
  readonly process: (context: NonNullable<Awaited<ReturnType<typeof requireUserFromJob>>>) => Promise<boolean>;
}) {
  await queue.createQueue(queueName);
  await queue.work(queueName, async (jobs: Job[]) => {
    await runBatch(queueName, jobs, async (job) => {
      logger.info({ jobId: job.id }, `[pg-boss] Processing ${queueName} job`);
      try {
        const userContext = await requireUserFromJob(job, queueName);
        if (!userContext) return;

        const sent = await runWithTimeout(queueName, () => process(userContext));
        logger.info({ jobId: job.id, userId: userContext.userId, sent }, `[pg-boss] Completed ${queueName} job`);
      } catch (error) {
        logger.error({ err: error, jobId: job.id }, `[pg-boss] Failed ${queueName} job`);
        throw error;
      }
    });
  });
}

/** Run one feature's recompute under the queue timeout, with job-scoped logs. */
async function runRecomputeAnalytics(
  job: Job,
  feature: AnalyticsFeature,
  userId: string,
  recomputedOn?: string,
): Promise<void> {
  // jobId is a UUID and feature an enum value, no PII
  // bearer:disable javascript_lang_logger_leak
  logger.info({ jobId: job.id, feature }, "[pg-boss] Processing recompute-analytics job");
  // Per-feature routing lives in dispatchRecomputeAnalytics (exhaustive
  // switch, unit-tested) — nutrition_insights used to fall through to the
  // coach-insights branch here, running the wrong AI analysis nightly.
  // jobId is a UUID bound as log context, no PII
  // bearer:disable javascript_lang_logger_leak
  await runWithTimeout(RECOMPUTE_ANALYTICS_QUEUE, () =>
    dispatchRecomputeAnalytics(feature, userId, recomputedOn, logger.child({ jobId: job.id })),
  );
  // jobId is a UUID and feature an enum value, no PII
  // bearer:disable javascript_lang_logger_leak
  logger.info({ jobId: job.id, feature }, "[pg-boss] Completed recompute-analytics job");
}

/**
 * Analytics recompute — refreshes a user's stored Coach Insights / Race
 * Prediction / Overview / Nutrition analysis. Enqueued by the analyticsRecompute
 * cron at each user's local midnight when a log landed after the stored result,
 * and right after a training-style switch for the style-aware features
 * (`trigger: "training_style_change"`). Exported for unit tests.
 */
export async function processRecomputeAnalyticsJob(job: Job): Promise<void> {
  const { userId, feature, localDate, trigger } = job.data as RecomputeAnalyticsJobData;
  if (!userId || !feature || !localDate) {
    // jobId is a UUID and
    // dataKeys are field names (not values); no PII or secrets.
    // bearer:disable javascript_lang_logger_leak
    logger.warn({ jobId: job.id, dataKeys: jobDataKeys(job) }, "[pg-boss] Missing recompute-analytics fields, skipping");
    return;
  }
  // Job data is a cast, not validated: reject unknown features BEFORE the
  // once-per-day claim below so a bad payload can't burn today's recompute.
  if (!ANALYTICS_FEATURES.includes(feature)) {
    // jobId is a UUID, no PII
    // bearer:disable javascript_lang_logger_leak
    logger.warn({ jobId: job.id }, "[pg-boss] Unknown recompute-analytics feature, skipping");
    return;
  }
  const user = await storage.users.getUser(userId);
  if (!user) {
    // jobId is a UUID and userId an opaque internal id, no PII
    // bearer:disable javascript_lang_logger_leak
    logger.warn({ jobId: job.id, userId }, "[pg-boss] User not found, skipping recompute-analytics job");
    return;
  }
  // A style switch changes what the stored analysis should say even though no
  // log moved its anchor, so it refreshes now instead of waiting for midnight.
  // It takes no daily claim (passing no recomputedOn), so tonight's run still
  // happens if a log lands later. A1 (CODEBASE_ANALYSIS_2026-10-03)
  if (trigger === "training_style_change") {
    await runRecomputeAnalytics(job, feature, userId);
    return;
  }
  // Atomic once-per-day claim (W4): if another delivery already recomputed
  // this feature today, skip without spending AI. Also returns false if the
  // stored row was deleted between scan enqueue and now.
  const claimed = await storage.analyticsResults.markRecomputedOn(userId, feature, localDate);
  if (!claimed) {
    // jobId is a UUID, no PII
    // bearer:disable javascript_lang_logger_leak
    logger.info({ jobId: job.id }, "[pg-boss] recompute-analytics already claimed/absent, skipping");
    return;
  }
  try {
    await runRecomputeAnalytics(job, feature, userId, localDate);
  } catch (error) {
    // jobId is a UUID, no PII
    // bearer:disable javascript_lang_logger_leak
    logger.error({ err: error, jobId: job.id }, "[pg-boss] Failed recompute-analytics job");
    // Release today's claim so pg-boss's retry can take it again; otherwise
    // every retry exits at the claim above and a transient AI/DB failure
    // leaves the analysis stale until the next local midnight. Only failures
    // release, so a successful run still happens once a day.
    // D37 (CODEBASE_ANALYSIS_2026-10-03)
    try {
      await storage.analyticsResults.releaseRecomputedOn(userId, feature, localDate);
    } catch (releaseError) {
      // jobId is a UUID, no PII
      // bearer:disable javascript_lang_logger_leak
      logger.error({ err: releaseError, jobId: job.id }, "[pg-boss] Failed to release recompute-analytics claim");
    }
    throw error;
  }
}

/**
 * Whether the athlete still consents to AI processing. The routes that enqueue
 * AI jobs are consent-gated (aiConsentCheck), but a job runs later, and the
 * athlete may have switched AI off in between. A handler that sends their data
 * to a provider re-checks at run time and skips, rather than fails, when the
 * consent is gone. P14 (CODEBASE_ANALYSIS_2026-10-03)
 */
async function userHasAiConsent(userId: string): Promise<boolean> {
  const user = await storage.users.getUser(userId);
  return user?.aiCoachEnabled === true;
}

/** Shown on the plan when consent was withdrawn while its generation was queued. */
export const PLAN_GENERATION_CONSENT_OFF_MESSAGE =
  "AI coaching was turned off before this plan was generated. Turn it back on in Settings to generate a plan.";

/** Chunk and embed one coaching material. Exported for unit tests. */
export async function processEmbedCoachingMaterialJob(job: Job): Promise<void> {
  const identifiers = getEmbedJobIdentifiers(job);
  if (!identifiers) {
    // jobId is a UUID and
    // dataKeys are field names (not values); no PII or secrets.
    // bearer:disable javascript_lang_logger_leak
    logger.warn({ jobId: job.id, dataKeys: jobDataKeys(job) }, "[pg-boss] Missing embed-coaching-material identifiers, skipping");
    return;
  }
  const { materialId, userId } = identifiers;
  // jobId is a UUID and materialId an opaque id; no material content.
  // bearer:disable javascript_lang_logger_leak
  logger.info({ jobId: job.id, materialId }, "[pg-boss] Processing embed-coaching-material job");
  try {
    const material = await storage.coaching.getCoachingMaterial(materialId, userId);
    if (!material) {
      // jobId is a UUID and materialId an opaque id; no material content.
      // bearer:disable javascript_lang_logger_leak
      logger.warn({ jobId: job.id, materialId }, "[pg-boss] Material not found, skipping embed job");
      return;
    }
    if (!(await userHasAiConsent(userId))) {
      // jobId is a UUID and materialId an opaque id; no material content.
      // bearer:disable javascript_lang_logger_leak
      logger.info({ jobId: job.id, materialId }, "[pg-boss] AI processing is off for this athlete, skipping embed job");
      return;
    }
    // The route checked the budget too, but before any of the jobs queued since
    // had run and been billed, so a burst of uploads or edits all passed it.
    // One embedding job runs at a time for everyone; past the budget, an
    // athlete's give up their turn. Settings can embed the material later.
    if (!(await checkAiBudget(userId)).allowed) {
      // jobId is a UUID and materialId an opaque id; no material content.
      // bearer:disable javascript_lang_logger_leak
      logger.warn({ jobId: job.id, materialId }, "[pg-boss] AI budget reached, skipping embed job");
      return;
    }
    await runWithTimeout("embed-coaching-material", () => embedCoachingMaterial(material));
    // jobId is a UUID and materialId an opaque id; no material content.
    // bearer:disable javascript_lang_logger_leak
    logger.info({ jobId: job.id, materialId }, "[pg-boss] Completed embed-coaching-material job");
  } catch (error) {
    // jobId is a UUID and err the embedding/DB failure; no material content.
    // bearer:disable javascript_lang_logger_leak
    logger.error({ err: error, jobId: job.id }, "[pg-boss] Failed embed-coaching-material job");
    throw error; // Let pg-boss handle the retry
  }
}

/** Generate a queued training plan. Exported for unit tests. */
export async function processPlanGenerationJob(job: Job): Promise<void> {
  const { planId, userId, input } = job.data as { planId: string; userId: string; input: GeneratePlanInput };
  // jobId is a UUID and planId/userId opaque ids; the plan input is not logged.
  // bearer:disable javascript_lang_logger_leak
  logger.info({ jobId: job.id, planId, userId }, "[pg-boss] Processing plan-generation job");
  try {
    if (!(await userHasAiConsent(userId))) {
      // Not a job failure, but the plan must still leave `pending`: an
      // in-flight stub holds the athlete's one generation slot.
      await storage.plans.updateGenerationStatus(planId, "failed", PLAN_GENERATION_CONSENT_OFF_MESSAGE);
      // jobId is a UUID and planId an opaque id; no athlete input.
      // bearer:disable javascript_lang_logger_leak
      logger.info({ jobId: job.id, planId }, "[pg-boss] AI processing is off for this athlete, skipping plan-generation job");
      return;
    }
    await runWithTimeout("plan-generation", (signal) =>
      executePlanGeneration(planId, input, userId, signal),
    );
    // jobId is a UUID and planId an opaque id; no athlete input.
    // bearer:disable javascript_lang_logger_leak
    logger.info({ jobId: job.id, planId }, "[pg-boss] Completed plan-generation job");
  } catch (error) {
    // jobId is a UUID, planId an opaque id and err the generation failure.
    // bearer:disable javascript_lang_logger_leak
    logger.error({ err: error, jobId: job.id, planId }, "[pg-boss] Failed plan-generation job");
    throw error;
  }
}

const QUEUE_START_TIMEOUT_MS = 30_000;

export async function startQueue() {
  logger.info("Starting pg-boss queue...");
  // Clear the timeout timer when the race resolves so we don't leak a
  // pending setTimeout for the full 30s window when queue.start() wins.
  // On timeout or any other start failure, call queue.stop() to release
  // the partially-initialised connection pool — pg-boss opens its pool
  // before returning from start(), so leaving the failed instance alive
  // leaks a DB slot for the process lifetime (Warning-18).
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`pg-boss queue.start() timed out after ${QUEUE_START_TIMEOUT_MS / 1000}s — check DATABASE_URL connectivity`)),
      QUEUE_START_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([queue.start(), timeoutPromise]);
  } catch (err) {
    await queue.stop().catch((stopErr) => {
      logger.error({ err: stopErr }, "[pg-boss] queue.stop() after failed start also failed; proceeding with original error");
    });
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }

  await queue.createQueue("auto-coach");
  await queue.createQueue("embed-coaching-material");

  await queue.work("auto-coach", async (jobs: Job[]) => {
    await runBatch("auto-coach", jobs, async (job) => {
      // only the pg-boss jobId
      // (a UUID) is logged; no payload, PII, or secrets.
      // bearer:disable javascript_lang_logger_leak
      logger.info({ jobId: job.id }, "[pg-boss] Processing auto-coach job");
      try {
        const userId = getUserIdFromJob(job);
        if (!userId) {
          // jobId is a UUID and
          // dataKeys are field names (not values); no PII or secrets.
          // bearer:disable javascript_lang_logger_leak
          logger.warn({ jobId: job.id, dataKeys: jobDataKeys(job) }, "[pg-boss] Missing userId on auto-coach job, skipping");
          return;
        }
        const result = await runWithTimeout("auto-coach", () => triggerAutoCoach(userId));
        logger.info({ jobId: job.id, adjusted: result.adjusted }, "[pg-boss] Completed auto-coach job");
      } catch (error) {
        logger.error({ err: error, jobId: job.id }, "[pg-boss] Failed auto-coach job");
        throw error; // Let pg-boss handle the retry
      }
    });
  });


  // Register worker for embed-coaching-material
  await queue.work("embed-coaching-material", async (jobs: Job[]) => {
    await runBatch("embed-coaching-material", jobs, processEmbedCoachingMaterialJob);
  });

  await registerUserEmailWorker({
    queueName: "send-weekly-summary",
    process: ({ user }) => processWeeklySummary(storage, user, new Date()),
  });

  await registerUserEmailWorker({
    queueName: "send-missed-reminder",
    process: ({ user }) => processMissedWorkoutReminder(storage, user, new Date()),
  });

  await registerUserEmailWorker({
    queueName: "send-maf-test-reminder",
    process: ({ user }) => processMafTestReminder(storage, user, new Date()),
  });

  await registerUserEmailWorker({
    queueName: "send-weekly-review-reminder",
    process: ({ user }) => processWeeklyReviewReminder(storage, user, new Date()),
  });

  await registerUserEmailWorker({
    queueName: "send-today-session",
    process: ({ user }) => processTodaySessionBrief(storage, user, new Date()),
  });

  await registerUserEmailWorker({
    queueName: "send-analysis-digest",
    process: ({ user }) => processAnalysisDigest(storage, user, new Date()),
  });

  await queue.createQueue("plan-generation");
  await queue.work("plan-generation", async (jobs: Job[]) => {
    await runBatch("plan-generation", jobs, processPlanGenerationJob);
  });

  // Midnight analytics recompute; see processRecomputeAnalyticsJob.
  await queue.createQueue(RECOMPUTE_ANALYTICS_QUEUE);
  await queue.work(RECOMPUTE_ANALYTICS_QUEUE, async (jobs: Job[]) => {
    await runBatch(RECOMPUTE_ANALYTICS_QUEUE, jobs, processRecomputeAnalyticsJob);
  });

  logger.info("pg-boss queue started and workers registered");
}
