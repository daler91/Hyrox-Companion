import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import express from "express";
import { createRailwayContext, project } from "railway/iac";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

import railwayProgram from "../../.railway/railway";
import { __resetHealthCacheForTests, registerHealthEndpoint } from "./health";
import { registerShutdownHandlers, SHUTDOWN_TIMEOUT_MS } from "./lifecycle";
import { registerProcessErrorHandlers } from "./observability";

const readRepoFile = (relative: string) =>
  readFileSync(path.resolve(process.cwd(), relative), "utf8");

/** Every npm or pnpm install in a file's uncommented lines, as "<source>: <command>". */
const installCommands = (source: string, text: string) =>
  text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .flatMap((line) =>
      [...line.matchAll(/\bp?npm (?:install|i|ci|add)\b[^"&]*/g)].map((m) => `${source}: ${m[0].trim()}`),
    );

describe("bootstrap startup parity", () => {
  // The probe cache in health.ts is module-level with a 5s TTL, so a healthy
  // result cached by whichever test runs first would otherwise be served to
  // every later test regardless of its own probe stubs.
  beforeEach(() => {
    __resetHealthCacheForTests();
  });

  it("registers health and reports readiness + degraded", async () => {
    const app = express();
    const state = { isReady: true, startupError: null, startupPhase: "ready", startupBeganAt: Date.now() - 1000 };
    registerHealthEndpoint(app, { state, probeDatabase: async () => true, probeVectorDatabase: async () => false });
    const res = await request(app).get("/api/v1/health");
    expect(res.status).toBe(503);
    expect(res.body.status).toBe("degraded");
  });

  it("reports vector-schema state without gating traffic on it", async () => {
    // The DR hole this closes: probeVectorDatabase only runs `SELECT 1`, which
    // a reachable-but-empty vector DB answers happily. Before the readiness
    // payload carried vectorSchema, a restore that never built document_chunks
    // / food_embeddings reported a flat `status: "ok"` and the drill in
    // docs/operations/backup-restore.md §6 had nothing to check.
    const app = express();
    const state = { isReady: true, startupError: null, startupPhase: "ready", startupBeganAt: Date.now() - 1000 };
    registerHealthEndpoint(app, {
      state,
      probeDatabase: async () => true,
      probeVectorDatabase: async () => true,
      vectorSchemaStatus: () => "failed",
    });
    const res = await request(app).get("/api/v1/health");
    // Still 200: the vector DB is derived data, so losing it must not stop the
    // app serving workouts while an operator re-embeds.
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.vectorSchema).toBe("failed");

    // Unwired (the dep is optional) reads as "unknown", never a false "ok".
    __resetHealthCacheForTests();
    const bare = express();
    registerHealthEndpoint(bare, { state, probeDatabase: async () => true, probeVectorDatabase: async () => true });
    const bareRes = await request(bare).get("/api/v1/health");
    expect(bareRes.body.vectorSchema).toBe("unknown");
  });

  it("liveness probe stays 200 on a runtime DB blip but 503 on startup failure (W7)", async () => {
    // Healthy process, DB probe failing → readiness is degraded, yet liveness
    // must stay 200 so a transient DB blip can't churn restarts.
    const app = express();
    const live = { isReady: true, startupError: null, startupPhase: "ready", startupBeganAt: Date.now() - 1000 };
    registerHealthEndpoint(app, { state: live, probeDatabase: async () => false, probeVectorDatabase: async () => false });
    const liveRes = await request(app).get("/api/v1/health/live");
    expect(liveRes.status).toBe(200);
    expect(liveRes.body.status).toBe("alive");

    // Definitive startup failure → liveness 503 too: boot failed for good.
    const failedApp = express();
    const failed = { isReady: false, startupError: "db_maintenance failed", startupPhase: "db_maintenance", startupBeganAt: Date.now() };
    registerHealthEndpoint(failedApp, { state: failed, probeDatabase: async () => true, probeVectorDatabase: async () => true });
    const failedRes = await request(failedApp).get("/api/v1/health/live");
    expect(failedRes.status).toBe(503);
    expect(failedRes.body.status).toBe("startup_failed");
  });

  it("never leaks the raw startup error message to unauthenticated callers", async () => {
    // Both endpoints are mounted before auth (platform probes hit them with
    // no credentials), so `startupError` — a raw Error.message that can
    // contain internal hostnames, ports, or DB usernames — must never appear
    // in the public JSON body. Only the fixed, non-sensitive phase name may.
    const rawMessage = "connect ECONNREFUSED 10.0.4.12:5432 password authentication failed for user \"app_admin\"";
    const state = { isReady: false, startupError: rawMessage, startupPhase: "db_maintenance", startupBeganAt: Date.now() };

    const liveApp = express();
    registerHealthEndpoint(liveApp, { state, probeDatabase: async () => true, probeVectorDatabase: async () => true });
    const liveRes = await request(liveApp).get("/api/v1/health/live");
    expect(liveRes.status).toBe(503);
    expect(JSON.stringify(liveRes.body)).not.toContain(rawMessage);
    expect(liveRes.body.message).toBeUndefined();

    const readyApp = express();
    registerHealthEndpoint(readyApp, { state, probeDatabase: async () => true, probeVectorDatabase: async () => true });
    const readyRes = await request(readyApp).get("/api/v1/health");
    expect(readyRes.status).toBe(503);
    expect(JSON.stringify(readyRes.body)).not.toContain(rawMessage);
    expect(readyRes.body.message).toBeUndefined();
    expect(readyRes.body.phase).toBe("db_maintenance");
  });

  it("registers process error handlers, sets startup error, and exits after flushing (C2)", async () => {
    let uncaught: ((e: Error) => void) | undefined;
    let unhandled: ((e: unknown) => void) | undefined;
    let startupError = "";
    const exit = vi.fn();
    const flush = vi.fn<(timeoutMs?: number) => Promise<boolean>>().mockResolvedValue(true);
    registerProcessErrorHandlers({
      onUncaught: (cb) => { uncaught = cb; },
      onUnhandled: (cb) => { unhandled = cb; },
      setStartupError: (v) => { startupError = v; },
      captureException: vi.fn(),
      flush,
      exit,
    });

    uncaught?.(new Error("boom"));
    expect(startupError).toContain("uncaught_exception");

    unhandled?.("bad");
    expect(startupError).toContain("unhandled_rejection");

    // A fatal must flush Sentry and then cycle the process (exit non-zero) so
    // the platform restart policy fires instead of leaving it wedged.
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(flush).toHaveBeenCalled();
  });

  it("runs shutdown hooks in order", async () => {
    const calls: string[] = [];
    const server = { close: (cb: (err?: Error) => void) => { calls.push("close"); cb(); } } as any;
    const shutdown = registerShutdownHandlers(server, {
      stopCron: () => calls.push("stopCron"),
      drainSseStreams: async () => { calls.push("drainSseStreams"); return 0; },
      stopQueue: async () => { calls.push("stopQueue"); },
      drainPools: async () => { calls.push("drainPools"); },
      flushSentry: async () => { calls.push("flushSentry"); },
      exit: () => calls.push("exit"),
    });
    shutdown();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual(["stopCron", "drainSseStreams", "close", "stopQueue", "drainPools", "flushSentry", "exit"]);
  });
});

/**
 * .railway/railway.ts and nixpacks.toml are what production actually runs, and
 * no other test reads them. The IaC file is evaluated with Railway's own SDK,
 * so these see the settings `railway config apply` sends. nixpacks.toml is
 * flat, so a line match stands in for a TOML parser (none is in the
 * dependency tree).
 */
describe("Railway deploy config", () => {
  const productionService = async () => {
    const definition = await railwayProgram(
      createRailwayContext({ environment: "production" }),
      project,
    );
    const node = definition.resources.find((resource) => resource.name === "Hyrox-Companion");
    if (node?.type !== "service")
      throw new Error("Hyrox-Companion service missing from .railway/railway.ts");
    return node;
  };

  it("gates the deploy on readiness: the healthcheck path is non-2xx until every route is mounted (D2)", async () => {
    // Railway promotes a deployment, and retires the old one, on the first 2xx
    // from this path, and never polls it again after go-live. Pointed at the
    // liveness route it answered 200 as soon as the port bound — before the DB
    // was reached or any route existed — so a release whose boot then failed
    // replaced the healthy one.
    const healthcheckPath = (await productionService()).deploy?.healthcheckPath;
    expect(healthcheckPath).toBe("/api/v1/health");
    const probe = async (state: { isReady: boolean; startupError: string | null }) => {
      __resetHealthCacheForTests();
      const app = express();
      registerHealthEndpoint(app, {
        state: { ...state, startupPhase: "db_maintenance", startupBeganAt: Date.now() },
        probeDatabase: async () => true,
        probeVectorDatabase: async () => true,
      });
      return (await request(app).get(String(healthcheckPath))).status;
    };

    expect(await probe({ isReady: false, startupError: null })).toBe(503);
    expect(await probe({ isReady: false, startupError: "migration failed" })).toBe(503);
    expect(await probe({ isReady: true, startupError: null })).toBe(200);
  });

  it("gives the outgoing deployment its whole graceful-shutdown budget before SIGKILL (D3)", async () => {
    // Railway's default is 0 s between SIGTERM and SIGKILL, which killed the
    // old instance before registerShutdownHandlers could drain anything.
    // `railway config migrate` dropped this setting, so it is pinned here.
    const { deploy } = await productionService();
    expect((deploy?.drainingSeconds ?? 0) * 1000).toBeGreaterThan(SHUTDOWN_TIMEOUT_MS);
    // Unset means Railway's default, On Failure; the file leaves it unset
    // because Railway stores that default as null (an explicit "ON_FAILURE"
    // shows as a pending change on every plan).
    expect([undefined, "ON_FAILURE"]).toContain(deploy?.restartPolicyType);
    expect(deploy?.restartPolicyMaxRetries).toBe(3);
  });

  it("waits for CI, so a commit that fails its tests never goes live", async () => {
    expect((await productionService()).source?.checkSuites).toBe(true);
    // Railway waits for the workflows on the commit it deploys, so one that ran
    // only on pull requests would no longer hold a deploy back.
    for (const workflow of ["build.yml", "test.yml"]) {
      expect(readRepoFile(`.github/workflows/${workflow}`)).toMatch(
        /^ {2}push:\n {4}branches:\n {6}- main$/m,
      );
    }
  });

  it("never runs dependency install scripts in the production build (S4)", async () => {
    // The build environment carries every Railway service variable, and CI
    // installs with --ignore-scripts, so a malicious postinstall would first
    // execute here. nixpacks' default install phase runs scripts too, so it
    // must be overridden, not just the build command, and the builder must
    // stay nixpacks for nixpacks.toml to be read at all. npm counts as well:
    // the override keeps the default phase's global corepack install.
    const { build } = await productionService();
    expect(build?.builder).toBe("NIXPACKS");
    const installs = [
      ...installCommands("buildCommand", build?.buildCommand ?? ""),
      ...installCommands("nixpacks.toml", readRepoFile("nixpacks.toml")),
    ];
    expect(installs.some((line) => line.startsWith("buildCommand: pnpm"))).toBe(true);
    expect(installs.some((line) => line.startsWith("nixpacks.toml: pnpm"))).toBe(true);
    expect(installs.filter((line) => !line.includes("--ignore-scripts"))).toEqual([]);
  });
});

describe("installs nobody watches", () => {
  it("never runs dependency install scripts in CI or when a cloud agent session starts", () => {
    // Both install by themselves, on any branch, with access to the repository
    // to hand, so a dependency's postinstall would run before anyone saw it.
    const hook = ".claude/hooks/session-start.sh";
    const workflows = readdirSync(path.resolve(process.cwd(), ".github/workflows")).map(
      (file) => `.github/workflows/${file}`,
    );
    const installs = [hook, ...workflows].flatMap((file) =>
      installCommands(file, readRepoFile(file)),
    );
    expect(installs.some((line) => line.startsWith(`${hook}: pnpm`))).toBe(true);
    expect(installs.some((line) => line.startsWith(".github/workflows/test.yml: pnpm"))).toBe(true);
    expect(installs.filter((line) => !line.includes("--ignore-scripts"))).toEqual([]);
  });
});
