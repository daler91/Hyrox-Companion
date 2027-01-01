import type { Server } from "node:http";

import type { Express } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { setupAuth } from "./clerkAuth";
import { registerGarminRoutes } from "./garmin";
import { appVersionGate } from "./middleware/appVersion";
import { csrfProtection, csrfTokenHandler } from "./middleware/csrf";
import { noStore } from "./middleware/noStore";
import { registerRoutes } from "./routes";
import accountRoutes from "./routes/account";
import aiRoutes from "./routes/ai";
import analyticsRoutes from "./routes/analytics";
import athleteFactsRoutes from "./routes/athleteFacts";
import authRoutes from "./routes/auth";
import coachingRoutes from "./routes/coaching";
import consentRoutes from "./routes/consent";
import emailRoutes from "./routes/email";
import { registerEmailUnsubscribeRoutes } from "./routes/emailUnsubscribe";
import healthConnectRoutes from "./routes/healthConnect";
import nutritionRoutes from "./routes/nutrition/index";
import planProposalRoutes from "./routes/planProposals";
import planRecoveryRoutes from "./routes/planRecovery";
import planRoutes from "./routes/plans";
import preferencesRoutes from "./routes/preferences";
import pushRoutes from "./routes/push";
import recycleBinRoutes from "./routes/recycleBin";
import sessionGradesRoutes from "./routes/sessionGrades";
import timelineAnnotationsRoutes from "./routes/timelineAnnotations";
import workoutRoutes from "./routes/workouts/index";
import { registerStravaRoutes } from "./strava";
import { registerStravaWebhookRoutes } from "./stravaWebhook";

// Mock dependencies
vi.mock("./clerkAuth", () => ({ setupAuth: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./garmin", () => ({ registerGarminRoutes: vi.fn() }));
vi.mock("./strava", () => ({ registerStravaRoutes: vi.fn() }));
vi.mock("./stravaWebhook", () => ({ registerStravaWebhookRoutes: vi.fn() }));
vi.mock("./middleware/csrf", () => ({
  csrfProtection: vi.fn(),
  csrfTokenHandler: vi.fn()
}));
vi.mock("./middleware/appVersion", () => ({ appVersionGate: vi.fn() }));

// Mock routers
vi.mock("./routes/account", () => ({ default: { name: "accountRoutes" } }));
vi.mock("./routes/ai", () => ({ default: { name: "aiRoutes" } }));
vi.mock("./routes/analytics", () => ({ default: { name: "analyticsRoutes" } }));
vi.mock("./routes/athleteFacts", () => ({ default: { name: "athleteFactsRoutes" } }));
vi.mock("./routes/auth", () => ({ default: { name: "authRoutes" } }));
vi.mock("./routes/coaching", () => ({ default: { name: "coachingRoutes" } }));
vi.mock("./routes/consent", () => ({ default: { name: "consentRoutes" } }));
vi.mock("./routes/email", () => ({ default: { name: "emailRoutes" } }));
vi.mock("./routes/emailUnsubscribe", () => ({ registerEmailUnsubscribeRoutes: vi.fn() }));
vi.mock("./routes/nutrition/index", () => ({ default: { name: "nutritionRoutes" } }));
vi.mock("./routes/planProposals", () => ({ default: { name: "planProposalRoutes" } }));
vi.mock("./routes/planRecovery", () => ({ default: { name: "planRecoveryRoutes" } }));
vi.mock("./routes/plans", () => ({ default: { name: "planRoutes" } }));
vi.mock("./routes/preferences", () => ({ default: { name: "preferencesRoutes" } }));
vi.mock("./routes/push", () => ({ default: { name: "pushRoutes" } }));
vi.mock("./routes/healthConnect", () => ({ default: { name: "healthConnectRoutes" } }));
vi.mock("./routes/recycleBin", () => ({ default: { name: "recycleBinRoutes" } }));
vi.mock("./routes/sessionGrades", () => ({ default: { name: "sessionGradesRoutes" } }));
vi.mock("./routes/timelineAnnotations", () => ({ default: { name: "timelineAnnotationsRoutes" } }));
vi.mock("./routes/workouts/index", () => ({ default: { name: "workoutRoutes" } }));

describe("registerRoutes", () => {
  let app: Partial<Express>;
  let httpServer: Server;

  beforeEach(() => {
    vi.clearAllMocks();
    app = {
      get: vi.fn(),
      use: vi.fn()
    };
    httpServer = {} as Server;
  });

  it("should setup authentication", async () => {
    await registerRoutes(httpServer, app);
    expect(setupAuth).toHaveBeenCalledWith(app);
  });

  it("marks /api/v1 no-store before anything else can answer", async () => {
    await registerRoutes(httpServer, app);

    const useMock = app.use as unknown as ReturnType<typeof vi.fn>;
    expect(useMock.mock.calls[0]).toEqual(["/api/v1", noStore]);
    // Clerk's middleware can answer a request itself.
    const authOrder = (setupAuth as unknown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(useMock.mock.invocationCallOrder[0]).toBeLessThan(authOrder);
  });

  it("should mount CSRF protection correctly", async () => {
    await registerRoutes(httpServer, app);

    // CSRF token handler should be mounted BEFORE csrfProtection
    expect(app.get).toHaveBeenCalledWith("/api/v1/csrf-token", csrfTokenHandler);

    // csrfProtection should be mounted on /api/v1
    expect(app.use).toHaveBeenCalledWith("/api/v1", csrfProtection);
  });

  it("should register third-party integration routes", async () => {
    await registerRoutes(httpServer, app);

    expect(registerStravaRoutes).toHaveBeenCalledWith(app);
    expect(registerGarminRoutes).toHaveBeenCalledWith(app);
    expect(registerStravaWebhookRoutes).toHaveBeenCalledWith(app);
    expect(registerEmailUnsubscribeRoutes).toHaveBeenCalledWith(app);
  });

  it("mounts the app version gate on /api/v1 ahead of the CSRF guard", async () => {
    await registerRoutes(httpServer, app);

    // An outdated native build must see 426 APP_UPDATE_REQUIRED, not a CSRF
    // or auth error it may not know how to handle.
    const useMock = app.use as unknown as ReturnType<typeof vi.fn>;
    const gateIndex = useMock.mock.calls.findIndex(
      (call: unknown[]) => call[0] === "/api/v1" && call[1] === appVersionGate,
    );
    const csrfIndex = useMock.mock.calls.findIndex(
      (call: unknown[]) => call[0] === "/api/v1" && call[1] === csrfProtection,
    );
    expect(gateIndex).toBeGreaterThanOrEqual(0);
    expect(gateIndex).toBeLessThan(csrfIndex);
  });

  it("mounts the Strava webhook receiver before the CSRF guard", async () => {
    await registerRoutes(httpServer, app);

    // Strava's event POSTs carry no CSRF token, so the receiver must be
    // registered ahead of `app.use("/api/v1", csrfProtection)`.
    const webhookOrder = (registerStravaWebhookRoutes as unknown as ReturnType<typeof vi.fn>).mock
      .invocationCallOrder[0];
    const useMock = app.use as unknown as ReturnType<typeof vi.fn>;
    const csrfIndex = useMock.mock.calls.findIndex(
      (call: unknown[]) => call[0] === "/api/v1" && call[1] === csrfProtection,
    );
    expect(csrfIndex).toBeGreaterThanOrEqual(0);
    expect(webhookOrder).toBeLessThan(useMock.mock.invocationCallOrder[csrfIndex]);
  });

  it("mounts the email unsubscribe endpoint before the CSRF guard", async () => {
    await registerRoutes(httpServer, app);

    // Mail clients POST the List-Unsubscribe URL with neither cookie nor
    // token (RFC 8058), so it too must precede `app.use("/api/v1", csrfProtection)`.
    const unsubscribeOrder = (registerEmailUnsubscribeRoutes as unknown as ReturnType<typeof vi.fn>).mock
      .invocationCallOrder[0];
    const useMock = app.use as unknown as ReturnType<typeof vi.fn>;
    const csrfIndex = useMock.mock.calls.findIndex(
      (call: unknown[]) => call[0] === "/api/v1" && call[1] === csrfProtection,
    );
    expect(csrfIndex).toBeGreaterThanOrEqual(0);
    expect(unsubscribeOrder).toBeLessThan(useMock.mock.invocationCallOrder[csrfIndex]);
  });

  it("should mount all application routers", async () => {
    await registerRoutes(httpServer, app);

    expect(app.use).toHaveBeenCalledWith(accountRoutes);
    expect(app.use).toHaveBeenCalledWith(authRoutes);
    expect(app.use).toHaveBeenCalledWith(preferencesRoutes);
    expect(app.use).toHaveBeenCalledWith(emailRoutes);
    expect(app.use).toHaveBeenCalledWith(aiRoutes);
    expect(app.use).toHaveBeenCalledWith(analyticsRoutes);
    expect(app.use).toHaveBeenCalledWith(workoutRoutes);
    expect(app.use).toHaveBeenCalledWith(planRoutes);
    expect(app.use).toHaveBeenCalledWith(planRecoveryRoutes);
    expect(app.use).toHaveBeenCalledWith(planProposalRoutes);
    expect(app.use).toHaveBeenCalledWith(coachingRoutes);
    expect(app.use).toHaveBeenCalledWith(consentRoutes);
    expect(app.use).toHaveBeenCalledWith(pushRoutes);
    expect(app.use).toHaveBeenCalledWith(healthConnectRoutes);
    expect(app.use).toHaveBeenCalledWith(timelineAnnotationsRoutes);
    expect(app.use).toHaveBeenCalledWith(athleteFactsRoutes);
    expect(app.use).toHaveBeenCalledWith(recycleBinRoutes);
    expect(app.use).toHaveBeenCalledWith(sessionGradesRoutes);
    expect(app.use).toHaveBeenCalledWith(nutritionRoutes);
  });

  it("should return the provided HTTP server instance", async () => {
    const result = await registerRoutes(httpServer, app);
    expect(result).toBe(httpServer);
  });
});
