import express, { type Request, type Response } from "express";
import helmet from "helmet";
import request from "supertest";
import { describe, expect, it } from "vitest";

import { buildCspDirectives } from "./csp";

type ScriptSrcEntry = string | ((req: Request, res: Response) => string);

describe("buildCspDirectives", () => {
  // useDefaults: false, as in server/index.ts, so helmet fills nothing in.
  it.each([true, false])(
    "sends base-uri, form-action and object-src (isDev: %s)",
    async (isDev) => {
      const app = express();
      app.use(
        helmet({
          contentSecurityPolicy: { useDefaults: false, directives: buildCspDirectives({ isDev }) },
        }),
      );
      app.get("/", (_req, res) => res.send("ok"));

      const policy = (await request(app).get("/")).headers["content-security-policy"].split(";");

      expect(policy).toEqual(
        expect.arrayContaining(["base-uri 'self'", "form-action 'self'", "object-src 'none'"]),
      );
    },
  );

  describe("production", () => {
    const directives = buildCspDirectives({ isDev: false });
    const scriptSrc = directives.scriptSrc as ScriptSrcEntry[];
    const connectSrc = directives.connectSrc as string[];

    it("locks down the baseline directives", () => {
      expect(directives.defaultSrc).toEqual(["'self'"]);
      expect(directives.frameAncestors).toEqual(["'none'"]);
      expect(directives.workerSrc).toEqual(["'self'", "blob:"]);
    });

    // U6 (CODEBASE_ANALYSIS_2026-10-03): photo previews are URL.createObjectURL
    // blob: URLs, which 'self' never matches.
    it("allows blob: images so photo previews render", () => {
      expect(directives.imgSrc).toContain("blob:");
    });

    // style-src has to keep 'unsafe-inline' for Clerk, so this list is what
    // stops injected CSS from sending data out through an image.
    it("loads images from no outside host but Clerk's picture host", () => {
      expect(directives.imgSrc).toEqual(["'self'", "data:", "blob:", "https://img.clerk.com"]);
    });

    it("uses a per-request nonce for scripts, not unsafe-inline/eval", () => {
      expect(scriptSrc).not.toContain("'unsafe-inline'");
      expect(scriptSrc).not.toContain("'unsafe-eval'");

      const nonceFns = scriptSrc.filter(
        (s): s is (req: Request, res: Response) => string => typeof s === "function",
      );
      expect(nonceFns).toHaveLength(1);
      const res = { locals: { cspNonce: "abc123" } } as unknown as Response;
      expect(nonceFns[0]({} as Request, res)).toBe("'nonce-abc123'");
    });

    // S8 (CODEBASE_ANALYSIS_2026-10-03): Clerk bot protection runs Turnstile.
    it("allows Cloudflare Turnstile scripts and frames for Clerk bot protection", () => {
      expect(scriptSrc).toContain("https://challenges.cloudflare.com");
      expect(directives.frameSrc).toContain("https://challenges.cloudflare.com");
    });

    it("allows only Clerk and Sentry on connect-src, no websockets", () => {
      expect(connectSrc).toEqual([
        "'self'",
        "https://*.clerk.accounts.dev",
        "https://*.fitai.coach",
        "https://clerk.fitai.coach",
        "https://*.ingest.us.sentry.io",
      ]);
    });
  });

  describe("development", () => {
    const directives = buildCspDirectives({ isDev: true });
    const scriptSrc = directives.scriptSrc as ScriptSrcEntry[];
    const connectSrc = directives.connectSrc as string[];

    it("relaxes script-src for Vite HMR and adds websocket origins", () => {
      expect(scriptSrc).toContain("'unsafe-inline'");
      expect(scriptSrc).toContain("'unsafe-eval'");
      expect(scriptSrc.some((s) => typeof s === "function")).toBe(false);
      expect(connectSrc).toContain("ws:");
      expect(connectSrc).toContain("wss:");
    });

    it("allows Cloudflare Turnstile in development too (S8)", () => {
      expect(scriptSrc).toContain("https://challenges.cloudflare.com");
      expect(directives.frameSrc).toContain("https://challenges.cloudflare.com");
    });

    it("allows blob: images in development too (U6)", () => {
      expect(directives.imgSrc).toContain("blob:");
    });
  });
});
