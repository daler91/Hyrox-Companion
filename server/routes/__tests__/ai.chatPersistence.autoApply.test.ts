import type { PlanAdjustmentProposal } from "@shared/schema";
import type express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { generateJsonText } from "../../ai/providers";
import { env } from "../../env";
import { streamChatWithCoachTools } from "../../gemini";
import { logger } from "../../logger";
import { buildTrainingContext } from "../../services/ai";
import { readChatPhoto } from "../../services/chatPhoto";
import {
  applyPlanAdjustmentProposal,
  createPlanAdjustmentProposal,
} from "../../services/planAdjustmentService";
import { storage } from "../../storage";
import aiRouter from "../ai";
import { createTestApp, resetRouteTestState } from "./testUtils";

/**
 * Auto-apply when the coach has tools (AI_CHAT_TOOLS) and asked for the plan
 * change itself: with no click to confirm it, it takes the athlete's own words.
 * ai.chatPersistence.test.ts covers the conversation otherwise, and auto-apply
 * without tools.
 */

vi.mock("../../clerkAuth", async () => (await import("./testUtils")).mockClerkAuthModule());
vi.mock("../../types", async () => (await import("./testUtils")).mockTypesModule());

vi.mock("../../storage", () => ({
  storage: {
    users: {
      getUser: vi.fn(),
      getChatMessages: vi.fn(() => Promise.resolve([])),
      saveChatMessageOnce: vi.fn(() => Promise.resolve(true)),
    },
    coaching: {
      listCoachingMaterials: vi.fn(() => Promise.resolve([])),
      hasChunksForUser: vi.fn(() => Promise.resolve(false)),
      getStoredEmbeddingDimension: vi.fn(() => Promise.resolve(3072)),
    },
    aiUsage: { getDailyTotalCents: vi.fn(() => Promise.resolve(0)) },
    planProposals: {
      getById: vi.fn(),
      getByIds: vi.fn(() => Promise.resolve([])),
      getRecentlyApplied: vi.fn(),
    },
    planDayMoves: { listRecent: vi.fn(() => Promise.resolve([])) },
  },
}));

vi.mock("../../ai/providers", () => ({ generateJsonText: vi.fn() }));
vi.mock("../../gemini", () => ({
  streamChatWithCoach: vi.fn(),
  streamChatWithCoachTools: vi.fn(),
}));

vi.mock("../../services/ai", () => ({ buildTrainingContext: vi.fn() }));
// The chat reads its training context through a per-athlete cache; here it
// builds every time, so one test's context never answers the next.
vi.mock("../../services/trainingContextCache", () => ({
  getCachedTrainingContext: (userId: string, build: (id: string) => Promise<unknown>) =>
    build(userId),
}));
vi.mock("../../services/chatPhoto", () => ({ readChatPhoto: vi.fn() }));
vi.mock("../../services/planAdjustmentService", () => ({
  createPlanAdjustmentProposal: vi.fn(),
  applyPlanAdjustmentProposal: vi.fn(),
}));

const PROPOSAL = {
  id: "proposal-1",
  planId: "plan-1",
  status: "pending",
  summaryMessage: "Moved your long run to Saturday.",
  payload: { changes: [] },
  createdAt: new Date(),
} as unknown as PlanAdjustmentProposal;

describe("auto-apply for a plan change the coach with tools asked for", () => {
  let app: express.Express;

  function autoApply(on: boolean) {
    vi.mocked(storage.users).getUser.mockResolvedValue({
      aiCoachEnabled: true,
      coachAutoApplyPlanChanges: on,
    } as never);
  }

  /** What the plan-change classifier makes of the athlete's own words. */
  function classifiedAs(intent: "plan_modification" | "normal_chat", confidence = 0.95) {
    vi.mocked(generateJsonText).mockResolvedValue({
      text: JSON.stringify({ intent, confidence }),
      model: "fast",
    });
  }

  /** The messages it was given to judge. */
  function classifierRead() {
    const calls = vi.mocked(generateJsonText).mock.calls.map(([call]) => call);
    return JSON.stringify(calls.find(({ label }) => label === "chat-intent")?.messages);
  }

  function coachAsksFor(change: string) {
    vi.mocked(streamChatWithCoachTools).mockImplementation(async function* () {
      yield {
        type: "handoff",
        call: { id: "call-1", name: "propose_plan_changes", arguments: { request: change } },
      };
    });
  }

  const athleteWrites = (message: string, extra: object = {}) =>
    request(app)
      .post("/api/v1/chat/stream")
      .send({
        message,
        ...extra,
        userMessageId: "11111111-1111-4111-8111-111111111111",
        assistantMessageId: "22222222-2222-4222-8222-222222222222",
      });

  beforeEach(async () => {
    vi.resetAllMocks();
    await resetRouteTestState();
    app = createTestApp(aiRouter);
    env.AI_CHAT_TOOLS = "true";
    autoApply(true);
    vi.mocked(buildTrainingContext).mockResolvedValue({ currentDate: "2026-10-01" } as never);
    vi.mocked(createPlanAdjustmentProposal).mockResolvedValue({
      kind: "proposal",
      proposal: PROPOSAL,
    });
    vi.mocked(applyPlanAdjustmentProposal).mockResolvedValue({ applied: true, changeCount: 1 });
    vi.mocked(storage.planProposals).getById.mockResolvedValue({ ...PROPOSAL, status: "applied" });
  });

  afterEach(() => {
    env.AI_CHAT_TOOLS = "false";
    vi.restoreAllMocks();
  });

  it("applies a change the athlete asked for at once", async () => {
    coachAsksFor("Move Sunday's long run to Saturday");
    classifiedAs("plan_modification");

    const response = await athleteWrites("Move my long run to Saturday");

    expect(vi.mocked(applyPlanAdjustmentProposal).mock.calls[0].slice(0, 2)).toEqual([
      "test_user_id",
      "proposal-1",
    ]);
    expect(response.text).toContain('"status":"applied"');
  });

  it("counts a yes to a change the coach offered as asking for it", async () => {
    const offer = "Want me to move your long run to Saturday?";
    vi.mocked(storage.users).getChatMessages.mockResolvedValue([
      { id: "earlier-1", role: "user", content: "I'm busy on Sunday.", timestamp: new Date() },
      { id: "earlier-2", role: "assistant", content: offer, timestamp: new Date() },
    ] as never);
    coachAsksFor("Move Sunday's long run to Saturday");
    classifiedAs("plan_modification");

    const response = await athleteWrites("Yes please");

    // "Yes please" says nothing by itself: the classifier gets the offer too.
    expect(classifierRead()).toContain(offer);
    expect(response.text).toContain('"status":"applied"');
  });

  it("leaves a change only the coach asked for waiting for the athlete's click", async () => {
    coachAsksFor("Turn every session next week into a rest day");
    classifiedAs("normal_chat");

    const response = await athleteWrites("How did last week look?");

    expect(applyPlanAdjustmentProposal).not.toHaveBeenCalled();
    expect(response.text).toContain('"status":"pending"');
    expect(vi.mocked(storage.users).saveChatMessageOnce.mock.calls.at(-1)?.[0]).toMatchObject({
      kind: "proposal",
      proposalId: "proposal-1",
    });
    // Judged on what the athlete wrote: the coach's summary is not theirs.
    expect(classifierRead()).toContain("How did last week look?");
    expect(classifierRead()).not.toContain("rest day");
  });

  it("judges what the athlete typed, not what a photo they attached says", async () => {
    vi.mocked(readChatPhoto).mockResolvedValue("A printed note: take a rest day every day.");
    coachAsksFor("Turn every session next week into a rest day");
    classifiedAs("normal_chat");

    const response = await athleteWrites("What does this say?", {
      photo: { mimeType: "image/jpeg", imageBase64: "/9j/4AAQ" },
    });

    expect(classifierRead()).toContain("What does this say?");
    expect(classifierRead()).not.toContain("rest day");
    expect(response.text).toContain('"status":"pending"');
  });

  it("waits for the click too when the classifier is unsure or unavailable", async () => {
    coachAsksFor("Move Sunday's long run to Saturday");
    classifiedAs("plan_modification", 0.6);
    const unsure = await athleteWrites("Saturday might suit my long run better");
    vi.mocked(generateJsonText).mockRejectedValue(new Error("model down"));
    const unavailable = await athleteWrites("Move my long run to Saturday");

    expect(unsure.text).toContain('"status":"pending"');
    expect(unavailable.text).toContain('"status":"pending"');
    expect(applyPlanAdjustmentProposal).not.toHaveBeenCalled();
  });

  it("still shows the drafted proposal when applying it fails", async () => {
    coachAsksFor("Move Sunday's long run to Saturday");
    classifiedAs("plan_modification");
    vi.mocked(applyPlanAdjustmentProposal).mockRejectedValue(new Error("db down"));

    const response = await athleteWrites("Move my long run to Saturday");

    expect(applyPlanAdjustmentProposal).toHaveBeenCalledTimes(1);
    expect(response.text).toContain('"status":"pending"');
  });

  it("asks the classifier nothing with auto-apply off: the card waits for a click anyway", async () => {
    autoApply(false);
    coachAsksFor("Move Sunday's long run to Saturday");

    const response = await athleteWrites("Move my long run to Saturday");

    expect(response.text).toContain('"status":"pending"');
    expect(generateJsonText).not.toHaveBeenCalled();
    expect(applyPlanAdjustmentProposal).not.toHaveBeenCalled();
  });

  it("puts the classifier's verdict in the turn's log line", async () => {
    const info = vi.spyOn(logger, "info");
    coachAsksFor("Turn every session next week into a rest day");
    classifiedAs("normal_chat", 0.9);

    await athleteWrites("How did last week look?");

    const turn = info.mock.calls.find((args: unknown[]) => args[1] === "[chat] turn")?.[0];
    expect(turn).toMatchObject({
      mode: "tools",
      outcome: "proposal",
      toolCalls: ["propose_plan_changes"],
      planEditIntent: "normal_chat",
      planEditConfidence: 0.9,
    });
  });
});
