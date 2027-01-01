import type { IncomingMessage, ServerResponse } from "node:http";

import type { Response } from "express";
import type { HelmetOptions } from "helmet";

// Single source of truth for the Content-Security-Policy directives.
//
// These directives are handed to helmet() so the CSP header is owned by one
// well-tested layer — no hand-built override middleware that silently replaces
// helmet's header (the M1 footgun), and no `contentSecurityPolicy: false`
// (which static analysers read as "CSP disabled"). In production, script-src
// carries a per-request nonce seeded by cspNonceMiddleware (which must run
// before helmet); dev relaxes to 'unsafe-inline'/'unsafe-eval' for Vite HMR and
// adds the ws:/wss: HMR socket origins to connect-src.

const CLERK_DOMAINS = ["https://*.clerk.accounts.dev", "https://*.fitai.coach", "https://clerk.fitai.coach"];

// Clerk's bot sign-up protection loads Cloudflare Turnstile as a script and an
// iframe; blocked, the embedded sign-up modal cannot create an account.
// S8 (CODEBASE_ANALYSIS_2026-10-03)
const CLOUDFLARE_TURNSTILE = "https://challenges.cloudflare.com";

type CspDirectives = NonNullable<
  Exclude<HelmetOptions["contentSecurityPolicy"], boolean | undefined>["directives"]
>;

export function buildCspDirectives({ isDev }: { isDev: boolean }): CspDirectives {
  const scriptSrc = isDev
    ? ["'self'", "'unsafe-inline'", "'unsafe-eval'", ...CLERK_DOMAINS, CLOUDFLARE_TURNSTILE]
    : [
        "'self'",
        (_req: IncomingMessage, res: ServerResponse) => `'nonce-${(res as Response).locals.cspNonce}'`,
        ...CLERK_DOMAINS,
        CLOUDFLARE_TURNSTILE,
      ];

  return {
    defaultSrc: ["'self'"],
    scriptSrc,
    // style-src keeps 'unsafe-inline' as an accepted, low-severity trade-off
    // (S3). Clerk's sign-in modal adds its <style> tags at runtime, and Clerk's
    // CSP guide lists 'unsafe-inline' as required for them. A nonce can't stand
    // in for it: Clerk's one-time-code input writes its tag without one, and a
    // browser that finds a nonce here ignores 'unsafe-inline'. script-src stays
    // nonce-based in production, so script injection is still closed. Injected
    // CSS can only send data to a host it may load from, so keep img-src and
    // font-src short.
    styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", ...CLERK_DOMAINS],
    fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
    // img.clerk.com serves the profile pictures, our only images from outside.
    // blob: for the previews built with URL.createObjectURL (chat-attachment
    // and workout-scan thumbnails): browsers never match a blob: URL against
    // 'self', so without it every preview rendered as a broken image.
    // U6 (CODEBASE_ANALYSIS_2026-10-03)
    imgSrc: ["'self'", "data:", "blob:", "https://img.clerk.com"],
    connectSrc: [
      "'self'",
      ...CLERK_DOMAINS,
      "https://*.ingest.us.sentry.io",
      ...(isDev ? ["ws:", "wss:"] : []),
    ],
    frameSrc: ["'self'", ...CLERK_DOMAINS, CLOUDFLARE_TURNSTILE],
    frameAncestors: ["'none'"],
    // 🛡️ Sentinel: helmet's own defaults are off (useDefaults: false in
    // server/index.ts), so these must be listed here. base-uri and form-action
    // never fall back to default-src: left out, injected markup could point
    // <base> or a <form> at another origin. 'self' covers the unsubscribe page's
    // form and is what Clerk documents for form-action.
    baseUri: ["'self'"],
    formAction: ["'self'"],
    objectSrc: ["'none'"],
    workerSrc: ["'self'", "blob:"],
    // Defense-in-depth: upgrade any stray http:// subresource to https in
    // production (HSTS already forces the top-level navigation over TLS).
    // Omitted in dev so local http://localhost asset loads still work (S16).
    ...(isDev ? {} : { upgradeInsecureRequests: [] }),
  };
}
