import { createRequire } from "node:module";

import type {
  GarminConnect as GarminConnectType,
  IOauth1Token,
  IOauth2Token,
} from "@flow-js/garmin-connect";
import type { InsertExerciseSet, WorkoutLog } from "@shared/schema";
import { type GarminConnectBody, garminConnectBodySchema } from "@shared/schema/types/analyticsRequests";
import { type DistanceUnit, type UnitPreferences } from "@shared/unitConversion";
import type { NextFunction, Request, Response, Router } from "express";

// @flow-js/garmin-connect ships as a CommonJS bundle that exposes its class
// via `Object.defineProperty(exports, "GarminConnect", { get: ... })`. Node's
// ESM-to-CJS static analyser (cjs-module-lexer) cannot detect that pattern, so
// `import { GarminConnect } from "@flow-js/garmin-connect"` blows up at
// runtime with "Named export 'GarminConnect' not found" once the bundled
// dist/index.js is executed under ESM. Loading the module through
// createRequire bypasses the lexer and gets us the real exports object.
const requireFromHere = createRequire(import.meta.url);
const garminConnectModule = requireFromHere("@flow-js/garmin-connect") as {
  GarminConnect: typeof GarminConnectType;
};
// Test seam: the constructor is swappable via __testing.setGarminConnectCtor so
// orchestration tests can inject a fake without fighting the createRequire load
// above (vi.mock cannot intercept it). Production always uses the real class.
let GarminConnectCtor: typeof GarminConnectType = garminConnectModule.GarminConnect;
type GarminConnect = GarminConnectType;

import { isAuthenticated } from "./clerkAuth";
import { MS_PER_DAY, RATE_LIMIT_WINDOW_1H_MS, RATE_LIMIT_WINDOW_15M_MS } from "./constants";
import { keyedDigest } from "./crypto";
import { db } from "./db";
import { env } from "./env";
import { logger, reqLogger } from "./logger";
import { protectedMutationGuards } from "./routeGuards";
import { asyncHandler, rateLimiter, validateBody } from "./routeUtils";
import { invalidateAnalyticsCachesForUser } from "./services/analyticsRouteCache";
import {
  dropCrossProviderDuplicates,
  dropRecordingsKeptFromHealthConnect,
  recordingTimingFromLog,
  supersedeHealthConnectRecordings,
} from "./services/crossProviderDuplicates";
import { recordingSetRow } from "./services/deviceActivitySets";
import {
  type GarminActivity,
  garminRecordingMeasurements,
  mapGarminActivityToWorkout,
  parseStartInstant,
} from "./services/garminMapper";
import { claimRuntimeCacheKey, deleteRuntimeCache, getRuntimeCache, setRuntimeCache } from "./sharedRuntimeState";
import { storage } from "./storage";
import { getUserId } from "./types";

// =============================================================================
// SAFETY LAYERS — read this before tweaking anything in this file
// =============================================================================
//
// Garmin actively bans IPs that hammer their SSO. Because every user on this
// server hits Garmin from the SAME outbound IP, a single misbehaving user (or
// a buggy code path) could earn an IP ban for everyone. The layers below are
// strict on purpose — prefer "annoy the user" over "earn an IP ban".
//
// Layer 1 — Express rate limiters
//   Per-user, per-route ceilings on /connect and /sync. First line of defence
//   against accidental click spam. /connect also has a ceiling per Garmin email
//   and one for the whole app, counted across users, because someone with
//   several accounts gets a new per-user ceiling with each.
//
// Layer 2 — Per-user in-flight mutex (inFlightUsers)
//   Refuses overlapping /connect or /sync requests for the same user. The
//   express limiter doesn't help here because two near-simultaneous clicks
//   both pass the limit before either completes.
//
// Layer 3 — Per-user minimum sync interval (MIN_SYNC_INTERVAL_MS)
//   Refuses /sync if lastSyncedAt is too recent. The user-facing sync button
//   has nothing to gain from being clicked more often than this.
//
// Layer 4 — Fail-fast when lastError is set
//   If a previous sync failed (auth error, 429, anything), refuse to retry
//   automatically. Force the user to disconnect+reconnect explicitly. This
//   means each broken connection costs at most ONE failed login attempt.
//
// Layer 5 — 429 circuit breakers (garminCircuitBreaker, garminLoginBreaker)
//   If a Garmin API call returns 429, freeze ALL Garmin operations across all
//   users for GLOBAL_429_COOLDOWN_MS. If a login returns 429, freeze only
//   logins, for as long: Garmin may be refusing one account, and a sync with
//   working tokens never logs in, so one athlete's login mustn't stop everyone
//   else's sync. If Garmin is refusing the whole server, the first API call it
//   answers with a 429 freezes the rest. A trip is shared through
//   server_runtime_cache, so every instance freezes, not just the one that
//   saw the 429 (W14, below). The official advice
//   from python-garminconnect is "wait 60 seconds" — we wait much longer
//   because we don't know how widely the ban will propagate.
//
// Layer 6 — Re-mint before re-login
//   The OAuth1 token lasts ~1 year; the OAuth2 token the API takes is
//   short-lived. An expired OAuth2 is re-minted from the stored OAuth1 (no
//   SSO); only an OAuth1 Garmin rejects falls back to an email/password login
//   (D6, CODEBASE_ANALYSIS_2026-10-03). If a fresh-looking cached token
//   unexpectedly 401s, we surface the error and require manual reconnect
//   rather than silently re-logging in. This caps the cost of a "weird"
//   failure mode.
//
// Layer 7 — Audit logging
//   Every Garmin API call and login is logged at info level with the userId
//   so we can trace exactly what triggered a ban if one happens.
//
// =============================================================================

// How many activities to pull per getActivities() page — kept small to limit
// bytes-on-wire and reduce the chance of a 429 retry storm.
const GARMIN_ACTIVITIES_PER_SYNC = 20;

// C26 (CODEBASE_ANALYSIS_2026-10-03): one page used to be the whole sync, so
// an athlete with more than 20 activities since the last sync never got the
// rest. A sync now pages back to its cutoff, but never past this many pages
// (100 activities, five getActivities calls) so one click stays a bounded
// number of Garmin calls; anything older stays unimported.
const GARMIN_MAX_SYNC_PAGES = 5;
// The cutoff, as the Strava sync draws it: the last sync less a week (a
// watch can upload days late), or 90 days back on a first sync.
const GARMIN_SYNC_OVERLAP_MS = 7 * 24 * 60 * 60 * 1000;
const GARMIN_FIRST_SYNC_BACKFILL_MS = 90 * 24 * 60 * 60 * 1000;

// How long a circuit breaker stays tripped after a 429. Generous
// because we don't know how widely the ban applies — better to wait too long
// than to keep poking and extend the ban.
const GLOBAL_429_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes

// C4 — the @flow-js/garmin-connect SDK exposes no AbortSignal, so we can't
// abort a hung socket. We race every Garmin call against this wall-clock budget
// instead: generous enough for a healthy multi-step SSO login, but far below
// the 50-min pg-boss job timeout, so a network stall can't pin a worker (and
// the per-user mutex it holds) for the full job window.
const GARMIN_CALL_TIMEOUT_MS = 60 * 1000; // 60 seconds

// Minimum gap between successful /sync calls for one user. The Sync button
// has no value in being clicked faster than this.
const MIN_SYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

// Margin we keep against the cached OAuth2 expiry timestamp. Tokens within
// this window of expiring are treated as already expired so we don't race
// the boundary mid-call.
const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000; // 5 minutes

// Logger context tag — keep all Garmin log lines under one searchable bucket.
const LOG_CTX = "garmin" as const;

// Layer 1 — Stricter than the Strava limiter because every login is a real
// Garmin SSO call: a few too many of these from our shared server IP can
// earn us a 429 ban for ALL users. We use the project's `rateLimiter` helper
// (not bare express-rate-limit) so the bucket key is namespaced by
// authenticated userId — otherwise users on the same NAT/VPN would throttle
// each other.
const garminConnectLimiter = rateLimiter("garmin-connect", 5, RATE_LIMIT_WINDOW_15M_MS);

// The rest of Layer 1 for /connect, where the caller types the password. With
// only the limit above, several accounts could together test any number of
// passwords on somebody else's Garmin account, all from our IP. So attempts on
// one Garmin email, and attempts in the whole app, are also counted whoever
// makes them. The daily limit per athlete is for the app-wide one: without it,
// three accounts could use up every hour and shut everyone else out.
const GARMIN_CONNECTS_PER_DAY = 10;
const garminConnectDayLimiter = rateLimiter("garmin-connect-day", GARMIN_CONNECTS_PER_DAY, MS_PER_DAY, {
  message: `You've tried to connect Garmin ${GARMIN_CONNECTS_PER_DAY} times today. Please try again tomorrow.`,
});
const garminAccountLimiter = rateLimiter("garmin-account", GARMIN_CONNECTS_PER_DAY, MS_PER_DAY, {
  // Lower-cased, so that changing the case doesn't start a new count.
  sharedBucket: (req) => keyedDigest("garmin-account-limit-v1", (req.body as GarminConnectBody).email.toLowerCase()),
  message: "There have been too many sign-in attempts for this Garmin account today. Please try again tomorrow.",
});
const garminAppLimiter = rateLimiter("garmin-connect-app", 60, RATE_LIMIT_WINDOW_1H_MS, {
  sharedBucket: () => "app",
  message: "Too many people are connecting Garmin right now. Please try again in an hour.",
});

const garminSyncLimiter = rateLimiter("garmin-sync", 5, RATE_LIMIT_WINDOW_15M_MS);
// Status reads and disconnects were the only Garmin routes with no limiter;
// disconnect also clears stored credentials, so it is worth bounding.
const garminStatusLimiter = rateLimiter("garmin-status", 60, RATE_LIMIT_WINDOW_15M_MS);
const garminDisconnectLimiter = rateLimiter("garmin-disconnect", 10, RATE_LIMIT_WINDOW_15M_MS);

// =============================================================================
// Layer 5 — 429 circuit breakers
// =============================================================================

class GarminBreaker {
  /** Unix-ms timestamp until which this breaker's own freeze lasts. */
  blockedUntil = 0;

  constructor(
    readonly cacheKey: string,
    private readonly frozen: string,
    /** A breaker that covers these operations too: while it is open, so is this one. */
    readonly wider?: GarminBreaker,
  ) {}

  trip(reason: string): void {
    this.blockedUntil = Date.now() + GLOBAL_429_COOLDOWN_MS;
    // reason is the fixed "<label> returned 429" string; until is a timestamp.
    // bearer:disable javascript_lang_logger_leak
    logger.error(
      { context: LOG_CTX, reason, until: new Date(this.blockedUntil).toISOString() },
      `Garmin circuit breaker tripped — freezing ${this.frozen}`,
    );
    // W14: share the trip so sibling instances freeze too.
    persistBreakerBlock(this);
  }

  isOpen(): boolean {
    return this.remainingMs() > 0;
  }

  remainingMs(): number {
    return Math.max(0, this.blockedUntil - Date.now(), this.wider?.remainingMs() ?? 0);
  }

  // Exposed only for tests; never call from request handlers.
  _resetForTests(): void {
    this.blockedUntil = 0;
  }
}

const garminCircuitBreaker = new GarminBreaker("garmin:breaker", "all Garmin operations");
const garminLoginBreaker = new GarminBreaker(
  "garmin:login-breaker",
  "Garmin logins",
  garminCircuitBreaker,
);

// =============================================================================
// W14 — cross-instance breaker state
// =============================================================================
// The breakers above are per-process. Persisting each trip to
// server_runtime_cache and refreshing from it before every gated call means a
// 429 seen by ANY instance freezes them all — so a partial ban can't be
// amplified into a wider one by siblings that never saw the 429. Best-effort:
// the in-process timestamp stays authoritative if the shared store is down, and
// the whole path is skipped under test to keep unit tests DB-free.

function persistBreakerBlock({ cacheKey, blockedUntil }: GarminBreaker): void {
  if (env.NODE_ENV === "test") return;
  // Deliberately unawaited (best-effort), in the repo's `void promise.catch()`
  // idiom for no-floating-promises; DeepSource's no-void check is silenced here.
  void setRuntimeCache(cacheKey, { blockedUntil }, GLOBAL_429_COOLDOWN_MS).catch( // skipcq
    (err: unknown) => {
      // err is a runtime-cache write error; the row holds only a timestamp.
      // bearer:disable javascript_lang_logger_leak
      logger.debug({ context: LOG_CTX, err }, "Failed to persist Garmin breaker state");
    },
  );
}

async function refreshBreakerFromShared(breaker: GarminBreaker): Promise<void> {
  if (env.NODE_ENV === "test") return;
  if (breaker.wider) await refreshBreakerFromShared(breaker.wider);
  try {
    const shared = await getRuntimeCache<{ blockedUntil: number }>(breaker.cacheKey);
    if (shared && shared.blockedUntil > breaker.blockedUntil) {
      breaker.blockedUntil = shared.blockedUntil;
    }
  } catch (err) {
    // err is a runtime-cache read error; the row holds only a timestamp.
    // bearer:disable javascript_lang_logger_leak
    logger.debug({ context: LOG_CTX, err }, "Failed to read shared Garmin breaker state");
  }
}

/**
 * Race a promise against a wall-clock timeout. The timer is cleared once the
 * promise settles and unref'd so a pending timer can't keep the event loop (or
 * the shutdown window) alive.
 */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Garmin ${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** HTTP status carried by an axios-style error (`err.response.status`) or a fetch-style one (`err.status`). */
function errorHttpStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const direct = (err as { status?: unknown }).status;
  if (typeof direct === "number") return direct;
  const response = (err as { response?: { status?: unknown } }).response;
  return typeof response?.status === "number" ? response.status : undefined;
}

/**
 * The 401 counterpart of looksLike429, and word-bounded for the same reason: a
 * loose `includes("401")` matched any error whose text merely contained those
 * digits — an activity id, a distance, a timestamp — and told the athlete their
 * Garmin credentials were rejected, sending them to re-enter a password that
 * was never the problem.
 */
function looksLikeUnauthorized(err: unknown): boolean {
  const status = errorHttpStatus(err);
  if (status !== undefined) return status === 401 || status === 403;
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:^|\D)40[13](?:\D|$)/.test(msg) || /unauthor|forbidden/i.test(msg);
}

/**
 * Sniffs an unknown error to decide if it's a Garmin 429. A structured status
 * wins; the message is only consulted when there is none. The message check is
 * word-bounded: a loose `includes("429")` used to trip the GLOBAL breaker — a
 * 30-minute freeze for every athlete on every instance — on any error whose
 * text merely contained those digits (an activity id, a byte count, a port).
 */
function looksLike429(err: unknown): boolean {
  const status = errorHttpStatus(err);
  if (status !== undefined) return status === 429;
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:^|\D)429(?:\D|$)/.test(msg) || /too many requests|rate limit/i.test(msg);
}

/** The athlete-facing text for an open breaker, with the wait rounded up to minutes. */
function circuitOpenMessage(breaker: GarminBreaker): string {
  return `Garmin temporarily blocked us due to rate limits. Please try again in about ${Math.ceil(breaker.remainingMs() / 60_000)} minutes.`;
}

/**
 * Thrown by withCircuitBreaker when an open breaker stops a call before it
 * reaches Garmin. Garmin never saw the request, so this says nothing about the
 * athlete's connection: callers answer 503 instead of recording lastError,
 * which would also wipe the stored credentials (setGarminError).
 */
class GarminCircuitOpenError extends Error {
  constructor(breaker: GarminBreaker) {
    super(circuitOpenMessage(breaker));
    this.name = "GarminCircuitOpenError";
  }
}

/**
 * Wraps any Garmin API call with circuit-breaker tripping. If the call throws
 * something that looks like a 429, we trip the breaker BEFORE re-throwing so
 * the error reaches the route handler with the breaker already armed. A login
 * passes garminLoginBreaker; any other call trips the global one.
 */
// C4 + S6: the @flow-js/garmin-connect SDK exposes no AbortSignal on its
// high-level methods, so we can't abort the underlying socket on a hung call.
// Instead we race each call against GARMIN_CALL_TIMEOUT_MS: the socket may
// linger, but the app-level promise — and the per-user mutex it's holding — is
// freed within the budget instead of pinning a worker for the full job timeout.
// A timeout is not a 429, so it never trips the breaker.
async function withCircuitBreaker<T>(
  label: string,
  fn: () => Promise<T>,
  breaker: GarminBreaker = garminCircuitBreaker,
): Promise<T> {
  // W14: adopt any block a sibling instance recorded before gating this call.
  // The route-level check (rejectIfCircuitOpen) reads only this instance's
  // copy, so this is where a sibling's trip is first seen.
  await refreshBreakerFromShared(breaker);
  if (breaker.isOpen()) throw new GarminCircuitOpenError(breaker);
  try {
    return await withTimeout(fn(), GARMIN_CALL_TIMEOUT_MS, label);
  } catch (err) {
    if (looksLike429(err)) {
      breaker.trip(`${label} returned 429`);
    }
    throw err;
  }
}

// =============================================================================
// Layer 2 — Per-user in-flight mutex
// =============================================================================

const inFlightUsers = new Set<string>();

// The in-process Set only serialises one instance. With several replicas
// behind the load balancer a double-tap could land on two of them and log the
// same athlete in twice — exactly the burst the breaker exists to prevent —
// so the claim is ALSO taken in server_runtime_cache, where it is atomic
// across instances. TTL bounds the claim if the process dies mid-call; it is
// longer than the worst case of the timed calls (OAuth2 refresh, then a login
// when Garmin rejects the OAuth1, then up to GARMIN_MAX_SYNC_PAGES activity
// pages, C26 in CODEBASE_ANALYSIS_2026-10-03) so a live operation never loses
// its lock. Best-effort like the breaker: if the shared store is unreachable
// the local Set is still authoritative.
const USER_LOCK_TTL_MS = (2 + GARMIN_MAX_SYNC_PAGES) * GARMIN_CALL_TIMEOUT_MS + 30_000;

function userLockKey(userId: string): string {
  return `garmin:inflight:${userId}`;
}

async function claimSharedUserLock(userId: string): Promise<boolean> {
  if (env.NODE_ENV === "test") return true;
  try {
    return await claimRuntimeCacheKey(userLockKey(userId), USER_LOCK_TTL_MS);
  } catch (err) {
    // err is a runtime-cache error; the key holds only the opaque userId.
    // bearer:disable javascript_lang_logger_leak
    logger.debug({ context: LOG_CTX, err }, "Failed to claim shared Garmin user lock");
    return true;
  }
}

async function releaseSharedUserLock(userId: string): Promise<void> {
  if (env.NODE_ENV === "test") return;
  try {
    await deleteRuntimeCache(userLockKey(userId));
  } catch (err) {
    // err is a runtime-cache error; the key holds only the opaque userId.
    // bearer:disable javascript_lang_logger_leak
    logger.debug({ context: LOG_CTX, err }, "Failed to release shared Garmin user lock");
  }
}

const USER_LOCK_BUSY_MESSAGE =
  "A Garmin operation is already in progress for your account. Please wait for it to finish.";

async function withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  if (inFlightUsers.has(userId)) {
    throw new Error(USER_LOCK_BUSY_MESSAGE);
  }
  inFlightUsers.add(userId);
  try {
    if (!(await claimSharedUserLock(userId))) {
      throw new Error(USER_LOCK_BUSY_MESSAGE);
    }
    try {
      return await fn();
    } finally {
      await releaseSharedUserLock(userId);
    }
  } finally {
    inFlightUsers.delete(userId);
  }
}

// =============================================================================
// Error translation
// =============================================================================

// Translate the various errors @flow-js/garmin-connect throws into messages
// the UI can show as-is. The lib has no error class hierarchy, so we sniff
// on the message text.
function translateGarminError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  if (looksLike429(err)) {
    return "Garmin temporarily blocked us due to rate limits. Please try again in about 30 minutes.";
  }
  if (looksLikeUnauthorized(err)) {
    return "Garmin rejected the credentials. Double-check your email and password, then disconnect and reconnect.";
  }
  if (
    lower.includes("ticket") ||
    lower.includes("csrf") ||
    lower.includes("mfa") ||
    lower.includes("2fa") ||
    lower.includes("verification")
  ) {
    // The library can't pass the SSO challenge when 2-step verification is
    // on. Be explicit so users know what to do.
    return "Garmin login failed. If you have 2-step verification enabled on your Garmin account, you must disable it temporarily — the sync library does not support MFA yet.";
  }
  return "Garmin login failed. Please disconnect and reconnect; if this persists, your Garmin account may require disabling 2-step verification.";
}

/**
 * Returns true when the cached OAuth2 token is present and not within the
 * expiry buffer. We deliberately leave a wide buffer to avoid races where
 * the token expires mid-call and the lib refuses to refresh.
 */
function tokensStillFresh(tokenExpiresAt: Date | null): boolean {
  if (!tokenExpiresAt) return false;
  return tokenExpiresAt.getTime() > Date.now() + TOKEN_EXPIRY_BUFFER_MS;
}

// =============================================================================
// Client construction
// =============================================================================

/**
 * An error whose message was written for the athlete and is safe to return in
 * a response. Anything else thrown while building the client (a DB or
 * decryption failure, an SDK bug) may carry internal detail, so the sync
 * route only echoes the message of this class and answers generically otherwise.
 */
class GarminClientError extends Error {
  constructor(message: string, options?: { cause: unknown }) {
    super(message, options);
    this.name = "GarminClientError";
  }
}

/**
 * Thrown while building the client for a reason that says nothing about the
 * athlete's credentials: the OAuth2 refresh failed (a timeout, a 5xx, a 429),
 * or the full SSO login was rate limited. The sync answers 502 and records no
 * lastError: setGarminError would also wipe the stored credentials and force a
 * reconnect over a Garmin-side hiccup.
 */
class GarminTransientError extends Error {
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    this.name = "GarminTransientError";
  }
}

/**
 * Whether a failed OAuth2 refresh means Garmin no longer accepts the stored
 * OAuth1 token, so only a fresh login can help. A structured or textual
 * 401/403 says so; so does a TypeError, because the SDK's 401 interceptor bails
 * out when no OAuth2 token is set — and the exchange clears it before posting
 * — so a rejected exchange resolves with no response and the SDK then throws
 * reading the token off it.
 */
function oauth1Rejected(err: unknown): boolean {
  return looksLikeUnauthorized(err) || err instanceof TypeError;
}

/** Persist the client's current tokens so the next sync can skip both login and refresh. */
async function persistGarminTokens(
  client: GarminConnect,
  userId: string,
  reqLog: typeof logger,
): Promise<void> {
  try {
    const tokens = client.exportToken();
    // UNIX seconds; a token row without one is stored as "expiry unknown".
    const expiresAtSec = tokens.oauth2.expires_at;
    const tokenExpiresAt =
      Number.isFinite(expiresAtSec) && expiresAtSec > 0 ? new Date(expiresAtSec * 1000) : null;
    await storage.users.updateGarminTokens(
      userId,
      JSON.stringify(tokens.oauth1),
      JSON.stringify(tokens.oauth2),
      tokenExpiresAt,
    );
    reqLog.info(
      { userId, context: LOG_CTX, expiresAt: tokenExpiresAt?.toISOString() ?? null },
      "Persisted fresh Garmin tokens",
    );
  } catch (err) {
    // Non-fatal — the next sync just refreshes (or logs in) again.
    reqLog.warn({ err, userId, context: LOG_CTX }, "Failed to persist Garmin tokens");
  }
}

/**
 * Re-mint an expired OAuth2 token from the cached OAuth1 one: one call to
 * Garmin's token exchange, no SSO. Resolves true when the client is ready,
 * false when Garmin rejected the OAuth1 token and only a fresh login can help.
 * Any other failure throws without touching the stored connection.
 */
async function refreshOauth2FromOauth1(
  client: GarminConnect,
  userId: string,
  reqLog: typeof logger,
): Promise<boolean> {
  reqLog.info({ userId, context: LOG_CTX }, "Refreshing Garmin OAuth2 from the cached OAuth1 token");
  try {
    await withCircuitBreaker("refreshOauth2", () => client.client.refreshOauth2Token());
  } catch (err) {
    if (err instanceof GarminCircuitOpenError) throw err;
    // Status and message only, not `err`: an axios error carries the signed
    // exchange URL — the OAuth1 token among its query parameters — on its config.
    const failure = {
      status: errorHttpStatus(err),
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    };
    if (!looksLike429(err) && oauth1Rejected(err)) {
      reqLog.warn({ ...failure, userId, context: LOG_CTX }, "Garmin rejected the cached OAuth1 token; logging in again");
      return false;
    }
    reqLog.warn({ ...failure, userId, context: LOG_CTX }, "Garmin OAuth2 refresh failed");
    const message = looksLike429(err)
      ? translateGarminError(err)
      : "Garmin did not respond. Please try again in a few minutes.";
    throw new GarminTransientError(message, { cause: err });
  }
  await persistGarminTokens(client, userId, reqLog);
  return true;
}

/**
 * Load the cached tokens into the client. False when there are none or they
 * are corrupted, in which case only a fresh login can help.
 */
function loadCachedTokens(
  client: GarminConnect,
  conn: { encryptedOauth1Token: string | null; encryptedOauth2Token: string | null },
  userId: string,
  reqLog: typeof logger,
): boolean {
  if (!conn.encryptedOauth1Token || !conn.encryptedOauth2Token) return false;
  try {
    const oauth1 = JSON.parse(conn.encryptedOauth1Token) as IOauth1Token;
    const oauth2 = JSON.parse(conn.encryptedOauth2Token) as IOauth2Token;
    client.loadToken(oauth1, oauth2);
    return true;
  } catch (err) {
    // Corrupted JSON in DB — fall through to fresh login.
    reqLog.warn({ err, userId, context: LOG_CTX }, "Failed to parse cached Garmin tokens, will re-login");
    return false;
  }
}

/**
 * Resolves to a logged-in GarminConnect client for the user.
 *
 * Strategy: heavy preference for cached tokens. A fresh OAuth2 token is used
 * as-is. An expired one is re-minted from the long-lived OAuth1 token, which
 * costs one token exchange and no SSO. D6 (CODEBASE_ANALYSIS_2026-10-03): this
 * used to go straight to a full email/password SSO login whenever the
 * short-lived OAuth2 had lapsed — most syncs — from the shared server IP,
 * where a captcha or MFA prompt wipes the stored credentials and forces a
 * reconnect (a 429 keeps them; see the login catch below). A full login now
 * happens only with no usable cached tokens or
 * when Garmin rejects the OAuth1 one. Notably we do NOT auto-relogin if a
 * "fresh-looking" token unexpectedly fails — that goes through the lastError
 * path so the user has to disconnect+reconnect manually. This caps the
 * worst-case cost of any Garmin-side weirdness to one wasted API call per
 * Sync click.
 */
async function getGarminClient(userId: string, reqLog: typeof logger): Promise<GarminConnect> {
  const conn = await storage.users.getGarminConnection(userId);
  if (!conn) {
    throw new GarminClientError("Garmin not connected");
  }

  // Layer 4 — fail fast on broken connections.
  if (conn.lastError) {
    throw new GarminClientError(`${conn.lastError} (Disconnect and reconnect to retry.)`);
  }

  // Storage layer decrypts these in place — they hold plaintext after the
  // getGarminConnection() call. Naming the columns "encrypted*" is a
  // historical artifact of the Strava-style row shape.
  const email = conn.encryptedEmail;
  const password = conn.encryptedPassword;
  if (!email || !password) {
    // Credentials are cleared when a connection fails (setGarminError), which
    // also sets lastError — so a broken connection would have thrown above.
    // Belt-and-suspenders so we never call login() with blank credentials.
    throw new GarminClientError("Garmin credentials are no longer stored — disconnect and reconnect.");
  }

  const client = new GarminConnectCtor({ username: email, password });

  // Fast path: load cached tokens. If they fail at the next API call we
  // surface the error and require manual reconnect — we do NOT auto-relogin.
  if (loadCachedTokens(client, conn, userId, reqLog)) {
    if (tokensStillFresh(conn.tokenExpiresAt)) {
      reqLog.info({ userId, context: LOG_CTX }, "Using cached Garmin tokens");
      return client;
    }
    if (await refreshOauth2FromOauth1(client, userId, reqLog)) return client;
  }

  // Slow path: full SSO login. This is the expensive call we want to avoid
  // at all costs. Wrapped in the circuit breaker because login failures are
  // the most common path to a 429.
  reqLog.info({ userId, context: LOG_CTX }, "Performing fresh Garmin login");
  try {
    await withCircuitBreaker("login", () => client.login(email, password), garminLoginBreaker);
  } catch (err) {
    // An open breaker never reached Garmin; leave the connection intact.
    if (err instanceof GarminCircuitOpenError) throw err;
    const friendly = translateGarminError(err);
    // A rate limit says nothing about the credentials (D11, REFACTORING_REVIEW
    // 2026-09-23). Recording it would wipe them while the message promises a
    // retry in 30 minutes, and the retry would then demand a full reconnect.
    // withCircuitBreaker has already tripped the login breaker, so the next
    // sync that has to log in is held off until the cooldown ends.
    if (looksLike429(err)) {
      // bearer:disable javascript_lang_logger_leak
      reqLog.warn({ userId, context: LOG_CTX }, "Garmin login rate limited; connection kept");
      throw new GarminTransientError(friendly, { cause: err });
    }
    await storage.users.setGarminError(userId, friendly);
    reqLog.error({ err, userId, context: LOG_CTX }, "Garmin login failed");
    throw new GarminClientError(friendly, { cause: err });
  }

  // Persist the freshly-minted tokens so subsequent /sync calls can skip
  // login entirely. exportToken() throws if tokens aren't set yet — but
  // we just successfully logged in, so this is safe.
  await persistGarminTokens(client, userId, reqLog);

  return client;
}

// =============================================================================
// Route handlers
// =============================================================================

async function handleGarminStatus(req: Request, res: Response) {
  try {
    const userId = getUserId(req);
    const conn = await storage.users.getGarminConnection(userId);

    if (!conn) {
      res.json({ connected: false });
      return;
    }

    // Read the shared breaker first, so a trip seen by another instance shows
    // here too (W14).
    await refreshBreakerFromShared(garminCircuitBreaker);
    res.json({
      connected: true,
      garminDisplayName: conn.garminDisplayName,
      lastSyncedAt: conn.lastSyncedAt,
      lastError: conn.lastError,
      // While the breaker is open, sync answers 503 GARMIN_CIRCUIT_OPEN, so the
      // client disables Sync until this time (tech debt #55). The login breaker
      // isn't reported: it stops only a sync whose stored tokens are no good.
      syncPausedUntil: garminCircuitBreaker.isOpen()
        ? new Date(garminCircuitBreaker.blockedUntil).toISOString()
        : null,
    });
  } catch (error) {
    reqLogger(req).error({ err: error }, "Garmin status error:");
    res.status(500).json({ error: "Failed to get Garmin status", code: "INTERNAL_SERVER_ERROR" });
  }
}

async function handleGarminConnect(req: Request<Record<string, never>, unknown, GarminConnectBody>, res: Response) {
  // Already validated by the route's validateBody middleware.
  const { email, password } = req.body;

  const userId = getUserId(req);
  const reqLog = reqLogger(req);

  try {
    await withUserLock(userId, async () => {
      // Try to log in BEFORE persisting credentials so we don't store anything
      // for a failed connection attempt.
      const client = new GarminConnectCtor({ username: email, password });

      reqLog.info({ userId, context: LOG_CTX }, "Garmin /connect: starting fresh login");
      try {
        await withCircuitBreaker(
          "connect.login",
          () => client.login(email, password),
          garminLoginBreaker,
        );
      } catch (err) {
        if (err instanceof GarminCircuitOpenError) {
          sendCircuitOpen(res, err.message);
          return;
        }
        const friendly = translateGarminError(err);
        reqLog.warn({ err, userId, context: LOG_CTX }, "Initial Garmin connect failed");
        res.status(401).json({ error: friendly, code: "GARMIN_AUTH_FAILED" });
        return;
      }

      let displayName: string | null = null;
      try {
        const profile = await withCircuitBreaker("connect.getUserProfile", () => client.getUserProfile());
        displayName = profile?.displayName ?? null;
      } catch (err) {
        // Profile lookup is optional — if it fails the connection is still valid.
        reqLog.warn({ err, userId, context: LOG_CTX }, "Garmin getUserProfile failed");
      }

      let oauth1Json: string | null = null;
      let oauth2Json: string | null = null;
      let tokenExpiresAt: Date | null = null;
      try {
        const tokens = client.exportToken();
        oauth1Json = JSON.stringify(tokens.oauth1);
        oauth2Json = JSON.stringify(tokens.oauth2);
        const expiresAtMs = (tokens.oauth2?.expires_at ?? 0) * 1000;
        if (expiresAtMs > 0) tokenExpiresAt = new Date(expiresAtMs);
      } catch (err) {
        reqLog.warn({ err, userId, context: LOG_CTX }, "Garmin exportToken failed after login");
      }

      await storage.users.upsertGarminConnection({
        userId,
        garminDisplayName: displayName,
        // Storage layer encrypts these — we pass plaintext.
        encryptedEmail: email,
        encryptedPassword: password,
        encryptedOauth1Token: oauth1Json,
        encryptedOauth2Token: oauth2Json,
        tokenExpiresAt,
        lastSyncedAt: null,
        lastError: null,
      });

      reqLog.info(
        { userId, context: LOG_CTX, displayName, hasTokens: Boolean(oauth1Json) },
        "Garmin /connect succeeded",
      );

      res.json({ success: true, garminDisplayName: displayName });
    });
  } catch (err) {
    if (err instanceof Error && err.message.includes("already in progress")) {
      res.status(409).json({ error: err.message, code: "GARMIN_BUSY" });
      return;
    }
    throw err;
  }
}

async function handleGarminDisconnect(req: Request, res: Response) {
  try {
    const userId = getUserId(req);
    await storage.users.deleteGarminConnection(userId);
    res.json({ success: true });
  } catch (error) {
    reqLogger(req).error({ err: error }, "Garmin disconnect error:");
    res.status(500).json({ error: "Failed to disconnect Garmin", code: "INTERNAL_SERVER_ERROR" });
  }
}

interface SyncResult {
  imported: number;
  skipped: number;
  total: number;
}

/** How far back a sync pages (see GARMIN_MAX_SYNC_PAGES). */
function garminSyncCutoff(lastSyncedAt: Date | null | undefined, now: Date = new Date()): Date {
  return lastSyncedAt
    ? new Date(lastSyncedAt.getTime() - GARMIN_SYNC_OVERLAP_MS)
    : new Date(now.getTime() - GARMIN_FIRST_SYNC_BACKFILL_MS);
}

/**
 * Whether a page (newest first) already reaches back past the cutoff. A start
 * that cannot be read counts as reaching it: one more Garmin call is the
 * expensive mistake, not a page too few.
 */
function pageReachesCutoff(page: readonly GarminActivity[], cutoff: Date): boolean {
  return page.some((activity) => {
    const startedAt = parseStartInstant(activity);
    return startedAt == null || startedAt < cutoff;
  });
}

/**
 * The Garmin half of one /sync request: fetch the activities back to
 * `cutoff`, a page at a time. Split from the DB half (importGarminActivities)
 * so the route handler can tell a Garmin failure from a database one — D34
 * (CODEBASE_ANALYSIS_2026-10-03): a single catch around both used to treat a
 * transient statement timeout as a Garmin login failure and wipe the stored
 * credentials (setGarminError). A failed page fails the whole fetch, so
 * lastSyncedAt does not move past activities that were never read.
 */
async function fetchGarminActivities(
  client: GarminConnect,
  userId: string,
  reqLog: typeof logger,
  cutoff: Date,
): Promise<GarminActivity[]> {
  const activities: GarminActivity[] = [];
  // An upload landing between two page reads shifts the offsets by one, so
  // the next page can repeat the previous page's last activity.
  const seen = new Set<string>();
  for (let page = 0; page < GARMIN_MAX_SYNC_PAGES; page++) {
    const batch = await fetchGarminActivityPage(client, userId, reqLog, page * GARMIN_ACTIVITIES_PER_SYNC);
    for (const activity of batch) {
      if (seen.has(String(activity.activityId))) continue;
      seen.add(String(activity.activityId));
      activities.push(activity);
    }
    if (batch.length < GARMIN_ACTIVITIES_PER_SYNC || pageReachesCutoff(batch, cutoff)) break;
  }
  return activities;
}

/** One getActivities() page, newest first, starting `start` activities back. */
async function fetchGarminActivityPage(
  client: GarminConnect,
  userId: string,
  reqLog: typeof logger,
  start: number,
): Promise<GarminActivity[]> {
  // Layer 7 audit line: userId is an opaque Clerk id, the rest are page numbers.
  // bearer:disable javascript_lang_logger_leak
  reqLog.info({ userId, context: LOG_CTX, start, limit: GARMIN_ACTIVITIES_PER_SYNC }, "Garmin getActivities");

  // The library types getActivities() as Promise<IActivity[]>. GarminActivity
  // is a structurally compatible subset (all our required fields exist on
  // IActivity with compatible types), so the assignment is safe without a
  // cast.
  const rawActivities: GarminActivity[] = await withCircuitBreaker("getActivities", () =>
    client.getActivities(start, GARMIN_ACTIVITIES_PER_SYNC),
  );

  if (!Array.isArray(rawActivities)) {
    // TypeError (not Error) because the failure mode is "wrong shape", not
    // a Garmin-side failure. handleGarminSync answers it with a 502 and keeps
    // the stored connection, as for any non-auth Garmin failure.
    throw new TypeError("Garmin returned an unexpected response");
  }
  return rawActivities;
}

/**
 * The DB half of one /sync request: dedupe + insert the fetched activities.
 * Its failures are database failures and say nothing about the athlete's
 * Garmin connection.
 */
async function importGarminActivities(
  rawActivities: GarminActivity[],
  userId: string,
): Promise<SyncResult> {
  const user = await storage.users.getUser(userId);
  const distanceUnit = (user?.distanceUnit || "km") as DistanceUnit;
  const preferences: UnitPreferences = { weightUnit: user?.weightUnit, distanceUnit: user?.distanceUnit };

  const activityIds = rawActivities.map((a) => String(a.activityId));
  const existingIds = await storage.workouts.getExistingGarminActivityIds(userId, activityIds);
  const existingSet = new Set(existingIds);

  let skipped = 0;
  const unseen = [];

  for (const activity of rawActivities) {
    if (existingSet.has(String(activity.activityId))) {
      skipped++;
      continue;
    }
    unseen.push(mapGarminActivityToWorkout(activity, userId, distanceUnit));
  }

  // A session the athlete's Strava sync already brought in (the watch
  // auto-uploads there too) is the same recording under another id; importing
  // it again counted it twice everywhere (D16, CODEBASE_ANALYSIS_2026-10-03).
  const { kept: notOnStrava, duplicates } = await dropCrossProviderDuplicates(
    userId,
    unseen,
    "strava",
    (row) => ({ date: row.date, timing: recordingTimingFromLog(row) }),
  );
  skipped += duplicates;
  // The same for one they have from Health Connect and rated or put on a plan
  // day: theirs stays, so Garmin's copy is the one to leave out.
  const { kept: workoutsToImport, duplicates: keptFromHealthConnect } =
    await dropRecordingsKeptFromHealthConnect(userId, notOnStrava, (row) => ({
      date: row.date,
      timing: recordingTimingFromLog(row),
    }));
  skipped += keptFromHealthConnect;

  // Compute imported from the rows actually inserted, not the rows we tried
  // to insert. createGarminWorkoutLogs uses onConflictDoNothing against the
  // (user_id, garmin_activity_id) partial unique index, so a race with
  // another insert path could swallow some rows. The per-user mutex makes a
  // same-user race impossible in practice, but reporting the true insert
  // count keeps imported+skipped == attempted regardless.
  let inserted = 0;
  if (workoutsToImport.length > 0) {
    const created = await insertGarminLogsWithSets(workoutsToImport, rawActivities, preferences);
    inserted = created.length;
    // Garmin outranks Health Connect: an import of the same session from
    // there goes to the bin now that Garmin's recording is here.
    await supersedeHealthConnectRecordings(
      userId,
      created.map((row) => ({ date: row.date, timing: recordingTimingFromLog(row) })),
    );
  }
  const dedupedByConflict = workoutsToImport.length - inserted;

  return {
    imported: inserted,
    // Treat anything that fell through the unique-index dedupe as "skipped"
    // from the user's POV — it's still a duplicate, just caught at a
    // different layer.
    skipped: skipped + dedupedByConflict,
    total: rawActivities.length,
  };
}

type GarminWorkoutRow = ReturnType<typeof mapGarminActivityToWorkout>;

/**
 * Insert the new Garmin rows and give each its one synthesised exercise set,
 * in one transaction, as the Strava sync does for a standalone import (D47).
 * Without the set a Garmin-only athlete's runs counted on the overview cards
 * but never reached the set-derived panels: no running slice in the training
 * mix, no running PRs. C26 (CODEBASE_ANALYSIS_2026-10-03)
 *
 * Only rows the insert returned get a set, so a row the onConflictDoNothing
 * backstop swallowed cannot gain a second one. The set is built from the
 * activity rather than the row (garminRecordingMeasurements), and a sport
 * the recording cannot describe as a set gets none (deviceActivitySets.ts).
 */
async function insertGarminLogsWithSets(
  rows: GarminWorkoutRow[],
  activities: readonly GarminActivity[],
  preferences: UnitPreferences,
): Promise<WorkoutLog[]> {
  // ⚡ Bolt Optimization: Replace new Map(array.map(...)) with single for...of loop
  const activitiesById = new Map<string, GarminActivity>();
  for (const activity of activities) {
    activitiesById.set(String(activity.activityId), activity);
  }
  return await db.transaction(async (tx) => {
    const logs = await storage.workouts.createGarminWorkoutLogs(rows, tx);
    await storage.workouts.createDeviceActivitySets(garminSetRows(logs, activitiesById, preferences), tx);
    return logs;
  });
}

/** The synthesised set for each created Garmin log whose sport describes one. */
function garminSetRows(
  logs: readonly WorkoutLog[],
  activitiesById: ReadonlyMap<string, GarminActivity>,
  preferences: UnitPreferences,
): InsertExerciseSet[] {
  const rows: InsertExerciseSet[] = [];
  for (const log of logs) {
    const activity = activitiesById.get(log.garminActivityId ?? "");
    const row = activity ? recordingSetRow(log.id, garminRecordingMeasurements(activity), preferences) : null;
    if (row) rows.push(row);
  }
  return rows;
}

function sendCircuitOpen(res: Response, message: string): void {
  res.status(503).json({ error: message, code: "GARMIN_CIRCUIT_OPEN" });
}

/**
 * Sends a 503 and returns true when the circuit breaker is open; returns false
 * when the caller should proceed. Shared by /connect and /sync.
 */
function rejectIfCircuitOpen(res: Response, breaker: GarminBreaker): boolean {
  if (!breaker.isOpen()) return false;
  sendCircuitOpen(res, circuitOpenMessage(breaker));
  return true;
}

/**
 * Layer 5 for /connect: refuse before any login attempt if Garmin has us in
 * jail. It is middleware so that it runs ahead of the daily and shared limits.
 * Garmin never sees an attempt refused here, so it doesn't count against them.
 */
function refuseWhileCircuitOpen(_req: Request, res: Response, next: NextFunction): void {
  if (!rejectIfCircuitOpen(res, garminLoginBreaker)) next();
}

/**
 * Pre-flight checks for /sync. Returns true if the request was rejected
 * (response already sent), false if the caller should continue.
 */
function rejectSyncPreflight(
  res: Response,
  existing: Awaited<ReturnType<typeof storage.users.getGarminConnection>>,
): boolean {
  if (!existing) {
    res.status(404).json({ error: "Garmin not connected", code: "GARMIN_NOT_CONNECTED" });
    return true;
  }
  if (existing.lastSyncedAt) {
    const sinceLastMs = Date.now() - existing.lastSyncedAt.getTime();
    if (sinceLastMs < MIN_SYNC_INTERVAL_MS) {
      const waitMin = Math.ceil((MIN_SYNC_INTERVAL_MS - sinceLastMs) / 60_000);
      res.status(429).json({
        error: `Please wait ${waitMin} more minute${waitMin === 1 ? "" : "s"} before syncing again.`,
        code: "GARMIN_SYNC_TOO_SOON",
      });
      return true;
    }
  }
  if (existing.lastError) {
    res.status(401).json({
      error: `${existing.lastError} (Disconnect and reconnect to retry.)`,
      code: "GARMIN_RECONNECT_REQUIRED",
    });
    return true;
  }
  return false;
}

/**
 * Answer a failed activity fetch with a 502. Only a genuine auth rejection
 * (401/403, and not a 429) records lastError, which also wipes the stored
 * credentials; a timeout, 5xx, 429 or malformed response leaves the
 * connection usable for the next sync (D34, CODEBASE_ANALYSIS_2026-10-03).
 */
async function answerActivityFetchFailure(
  res: Response,
  err: unknown,
  userId: string,
  reqLog: typeof logger,
): Promise<void> {
  if (!looksLike429(err) && looksLikeUnauthorized(err)) {
    const friendly = translateGarminError(err);
    await storage.users.setGarminError(userId, friendly);
    reqLog.error({ err, userId, context: LOG_CTX }, "Garmin rejected the sync; connection needs a reconnect");
    res.status(502).json({ error: friendly, code: "GARMIN_API_ERROR" });
    return;
  }
  reqLog.error({ err, userId, context: LOG_CTX }, "Garmin activity fetch failed");
  const message = looksLike429(err)
    ? translateGarminError(err)
    : "Garmin did not return your activities. Please try again in a few minutes.";
  res.status(502).json({ error: message, code: "GARMIN_API_ERROR" });
}

async function handleGarminSync(req: Request, res: Response) {
  if (rejectIfCircuitOpen(res, garminCircuitBreaker)) return;

  const userId = getUserId(req);
  const reqLog = reqLogger(req);

  const existing = await storage.users.getGarminConnection(userId);
  if (rejectSyncPreflight(res, existing)) return;
  const syncCutoff = garminSyncCutoff(existing?.lastSyncedAt);

  try {
    await withUserLock(userId, async () => {
      let client: GarminConnect;
      try {
        client = await getGarminClient(userId, reqLog);
      } catch (err) {
        if (err instanceof GarminCircuitOpenError) {
          sendCircuitOpen(res, err.message);
          return;
        }
        if (err instanceof GarminTransientError) {
          res.status(502).json({ error: err.message, code: "GARMIN_API_ERROR" });
          return;
        }
        if (err instanceof GarminClientError) {
          res.status(401).json({ error: err.message, code: "GARMIN_AUTH_FAILED" });
          return;
        }
        // Unexpected (DB, decryption, SDK): log it, never echo its message.
        reqLog.error({ err, userId, context: LOG_CTX }, "Garmin client setup failed");
        res.status(401).json({ error: "Garmin sync failed. Disconnect and reconnect to retry.", code: "GARMIN_AUTH_FAILED" });
        return;
      }

      let rawActivities: GarminActivity[];
      try {
        rawActivities = await fetchGarminActivities(client, userId, reqLog, syncCutoff);
      } catch (err) {
        if (err instanceof GarminCircuitOpenError) {
          sendCircuitOpen(res, err.message);
          return;
        }
        await answerActivityFetchFailure(res, err, userId, reqLog);
        return;
      }

      // Outside the catch above on purpose (D34): a DB error here propagates
      // to asyncHandler as a 500 and leaves the Garmin connection intact.
      const result = await importGarminActivities(rawActivities, userId);

      await storage.users.updateGarminLastSync(userId);
      // D10 (CODEBASE_ANALYSIS_2026-10-03): new logs change what the analytics
      // caches hold, and the client refetches as soon as this answers.
      if (result.imported > 0) invalidateAnalyticsCachesForUser(userId);

      reqLog.info({ userId, context: LOG_CTX, ...result }, "Garmin /sync succeeded");

      res.json({ success: true, ...result });
    });
  } catch (err) {
    if (err instanceof Error && err.message.includes("already in progress")) {
      res.status(409).json({ error: err.message, code: "GARMIN_BUSY" });
      return;
    }
    throw err;
  }
}

export function registerGarminRoutes(router: Router): void {
  router.get("/api/v1/garmin/status", isAuthenticated, garminStatusLimiter, asyncHandler(handleGarminStatus));
  router.post(
    "/api/v1/garmin/connect",
    ...protectedMutationGuards,
    garminConnectLimiter,
    validateBody(garminConnectBodySchema),
    refuseWhileCircuitOpen,
    garminConnectDayLimiter,
    // Per email before app-wide, so that refused attempts on one Garmin account
    // don't use up everyone's hour.
    garminAccountLimiter,
    garminAppLimiter,
    asyncHandler(handleGarminConnect),
  );
  router.delete("/api/v1/garmin/disconnect", ...protectedMutationGuards, garminDisconnectLimiter, asyncHandler(handleGarminDisconnect));
  router.post("/api/v1/garmin/sync", ...protectedMutationGuards, garminSyncLimiter, asyncHandler(handleGarminSync));
}

// Exported for tests only.
export const __testing = {
  garminCircuitBreaker,
  garminLoginBreaker,
  inFlightUsers,
  withCircuitBreaker,
  withTimeout,
  getGarminClient,
  fetchGarminActivities,
  importGarminActivities,
  translateGarminError,
  rejectSyncPreflight,
  looksLike429,
  withUserLock,
  setGarminConnectCtor(ctor: typeof GarminConnectType): void {
    GarminConnectCtor = ctor;
  },
  resetGarminConnectCtor(): void {
    GarminConnectCtor = garminConnectModule.GarminConnect;
  },
  GLOBAL_429_COOLDOWN_MS,
  GARMIN_CALL_TIMEOUT_MS,
  MIN_SYNC_INTERVAL_MS,
  TOKEN_EXPIRY_BUFFER_MS,
  GARMIN_ACTIVITIES_PER_SYNC,
  GARMIN_MAX_SYNC_PAGES,
  USER_LOCK_TTL_MS,
  garminSyncCutoff,
};
