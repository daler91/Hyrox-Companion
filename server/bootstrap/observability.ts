import * as Sentry from "@sentry/node";

import { env } from "../env";
import { logger, SENSITIVE_REQUEST_HEADERS } from "../logger";

function resolveSentryRelease(): string | undefined {
  // The Sentry esbuild plugin injects a release identifier into the bundle at
  // build time when SENTRY_AUTH_TOKEN is configured. If absent (local dev,
  // contributor builds), fall back to the package version so events still
  // group sensibly by deployment.
  if (env.SENTRY_RELEASE) return env.SENTRY_RELEASE;
  const version = env.npm_package_version;
  return version ? `fitai-coach@${version}` : undefined;
}

// Breadcrumb data keys that can carry full HTTP payloads — Sentry's http,
// fetch, and xhr integrations all attach the originating request/response
// body to the breadcrumb under one of these names. We drop them blindly so a
// thrown error doesn't bring a workout/chat payload along for the ride.
const BREADCRUMB_PAYLOAD_KEYS = ["body", "payload", "request_body", "response_body"] as const;

function withoutQuery(url: string): string {
  const queryStart = url.indexOf("?");
  if (queryStart === -1) return url;
  return `${url.slice(0, queryStart)}?[redacted]`;
}

function stripUrlQuery(url: unknown): unknown {
  return typeof url === "string" ? withoutQuery(url) : url;
}

// Span/breadcrumb attributes that hold a full URL or request target, query
// string included: OpenTelemetry's http conventions (old and new) plus
// Sentry's `url`.
const URL_ATTRIBUTE_KEYS = ["url", "http.url", "url.full", "http.target"] as const;
// Attributes that ARE the query string (or the fragment). Sentry's outgoing
// http/fetch breadcrumbs sanitize `url` but carry the raw query separately in
// `http.query`, so a provider search term survives a url-only scrub (P11).
const QUERY_ATTRIBUTE_KEYS = ["http.query", "url.query", "http.fragment"] as const;

function scrubUrlAttributes(data: Record<string, unknown>): void {
  for (const key of QUERY_ATTRIBUTE_KEYS) Reflect.deleteProperty(data, key);
  for (const key of URL_ATTRIBUTE_KEYS) {
    if (key in data) Reflect.set(data, key, stripUrlQuery(Reflect.get(data, key)));
  }
}

type SentryRequest = NonNullable<Sentry.Event["request"]>;
type SentryUser = NonNullable<Sentry.Event["user"]>;
type SentryBreadcrumbs = NonNullable<Sentry.Event["breadcrumbs"]>;
type SentryContexts = NonNullable<Sentry.Event["contexts"]>;

function scrubRequest(request: SentryRequest): void {
  delete request.data;
  delete request.query_string;
  delete request.cookies;
  // The query string also rides on the URL itself (P11).
  if (typeof request.url === "string") request.url = withoutQuery(request.url);
  const headers = request.headers;
  if (headers) {
    // Scrub the same sensitive headers the pino logger redacts.
    for (const header of SENSITIVE_REQUEST_HEADERS) {
      Reflect.deleteProperty(headers, header);
    }
  }
}

function scrubUser(user: SentryUser): void {
  delete user.email;
  delete user.username;
  delete user.ip_address;
}

function scrubBreadcrumbs(breadcrumbs: SentryBreadcrumbs): void {
  for (const crumb of breadcrumbs) {
    if (!crumb || typeof crumb !== "object" || !crumb.data) continue;
    const data = crumb.data as Record<string, unknown>;
    for (const key of BREADCRUMB_PAYLOAD_KEYS) {
      if (key in data) delete data[key];
    }
    scrubUrlAttributes(data);
  }
}

function scrubContexts(contexts: SentryContexts): void {
  delete contexts.request;
  delete contexts.response;
}

/**
 * Pure scrubber used by Sentry's `beforeSend` hook. Removes PII and
 * request/response bodies from every part of the event the SDK assembles —
 * `request`, `user`, `breadcrumbs`, and the `request`/`response` keys on
 * `contexts`. Exported so the regression suite in observability.test.ts can
 * exercise it without booting the SDK.
 */
export function scrubSentryEvent<T extends Sentry.Event>(event: T): T {
  // Request: drop the body, query string, cookies, and sensitive headers.
  if (event.request) scrubRequest(event.request);
  // User: strip directly identifying fields.
  if (event.user) scrubUser(event.user);
  // Breadcrumbs are the primary leak channel post-C3: Sentry's http/fetch/xhr
  // integrations attach request and response bodies, and URL query strings can
  // carry user identifiers or tokens.
  if (event.breadcrumbs) scrubBreadcrumbs(event.breadcrumbs);
  // Contexts are the secondary leak channel — Sentry's express integration
  // mirrors request/response objects here when `dataCollection` allows it, and
  // misconfigured user code can set anything. Drop the well-known body-bearing
  // keys; leave the rest (runtime, os, device, etc.) so we keep the diagnostic
  // value.
  if (event.contexts) scrubContexts(event.contexts);
  return event;
}

/**
 * Pure scrubber used by Sentry's `beforeSendTransaction` hook. `beforeSend`
 * never sees performance transactions, so the sampled traces kept every query
 * string: food-search terms (on the request and on the outbound provider
 * calls) and the Strava OAuth `code`/`state`, whose state embeds the Clerk
 * userId (P11 (CODEBASE_ANALYSIS_2026-10-03)). Runs the error-event scrubber,
 * then strips the query from every URL-bearing field a transaction adds: its
 * name, the root span's attributes, and each child span's attributes and, for
 * http spans, the description ("GET https://host/path?query").
 */
export function scrubSentryTransaction<T extends Sentry.Event>(event: T): T {
  scrubSentryEvent(event);
  if (typeof event.transaction === "string") event.transaction = withoutQuery(event.transaction);
  const traceData = event.contexts?.trace?.data;
  if (traceData) scrubUrlAttributes(traceData);
  for (const span of event.spans ?? []) {
    if (span.data) scrubUrlAttributes(span.data);
    if (span.description && span.op?.startsWith("http")) {
      span.description = withoutQuery(span.description);
    }
  }
  return event;
}

export function configureObservability(deps: { init?: typeof Sentry.init; getClient?: typeof Sentry.getClient } = {}): void {
  const init = deps.init ?? Sentry.init;
  const getClient = deps.getClient ?? Sentry.getClient;

  if (!env.SENTRY_DSN) {
    // In production a missing DSN is a real observability blind spot — errors go
    // unreported — so surface it at warn; in dev/test it's expected (info). W18.
    const msg = "SENTRY_DSN not set — error reports disabled";
    if (env.NODE_ENV === "production") {
      logger.warn({ context: "sentry" }, msg);
    } else {
      logger.info({ context: "sentry" }, msg);
    }
    return;
  }

  init({
    dsn: env.SENTRY_DSN,
    environment: env.NODE_ENV || "development",
    release: resolveSentryRelease(),
    // Sentry v11 removed `sendDefaultPii` in favour of `dataCollection`, whose
    // defaults are permissive: user identity and IP, cookies, every header,
    // HTTP bodies, URL query strings, and gen-AI prompts and responses on the
    // Gemini spans. Leaving this block out is not a no-op: it turns all of that
    // on. Every PII-bearing category is off; request headers stay for
    // diagnostics minus the ones the logger redacts. scrubSentryEvent and
    // scrubSentryTransaction below remain the second layer.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: { deny: [...SENSITIVE_REQUEST_HEADERS] }, response: false },
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    tracesSampleRate: env.NODE_ENV === "production" ? 0.1 : 1,
    beforeSend: scrubSentryEvent,
    beforeSendTransaction: scrubSentryTransaction,
  });

  const client = getClient();
  logger.info({ context: "sentry", clientReady: Boolean(client) }, "Sentry error reporting initialised");
}

// After a fatal error the process is in an undefined state (Node's own
// guidance for uncaughtException), so we flush the pending Sentry event within
// a bounded window and then exit non-zero. Bounded so a hung transport can't
// keep a wedged process alive indefinitely.
const FATAL_FLUSH_TIMEOUT_MS = 2_000;

export function registerProcessErrorHandlers(deps: {
  onUncaught: (cb: (err: Error) => void) => void;
  onUnhandled: (cb: (reason: unknown) => void) => void;
  setStartupError: (message: string) => void;
  captureException?: (err: unknown) => void;
  flush?: (timeoutMs?: number) => Promise<boolean>;
  exit?: (code: number) => void;
}): void {
  const captureException = deps.captureException ?? Sentry.captureException;
  const flush = deps.flush ?? Sentry.flush;
  const exit = deps.exit ?? ((code: number) => process.exit(code));

  // C2: flush Sentry (best-effort, bounded) then exit(1) so the platform's
  // restart policy cycles the process instead of leaving it running in a
  // corrupted state holding DB/SSE handles. setStartupError above also flips
  // the liveness probe to 503, so the restart fires even before exit lands.
  const flushThenExit = () => {
    void Promise.resolve(flush(FATAL_FLUSH_TIMEOUT_MS))
      .catch(() => false)
      .finally(() => exit(1));
  };

  deps.onUncaught((err) => {
    logger.fatal({ err }, "Uncaught exception in server process");
    deps.setStartupError(`uncaught_exception: ${err.message}`);
    captureException(err);
    flushThenExit();
  });
  deps.onUnhandled((reason) => {
    logger.fatal({ err: reason }, "Unhandled rejection in server process");
    deps.setStartupError(`unhandled_rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
    captureException(reason);
    flushThenExit();
  });
}
