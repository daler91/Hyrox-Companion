import { ATHLETE_FACT_LIMIT_MESSAGE } from "@shared/athleteFacts";
import type { ChatStatusStep } from "@shared/chat";
import { type ChatAttachment, type ChatFactDecisionBody, chatFactDecisionSchema, type ChatIntentResult, type ChatMessage, type ChatMessageBody, type ChatMessageFeedbackBody, chatMessageFeedbackSchema, chatRequestSchema, insertChatMessageSchema, type OverviewAnalysisResult, parseExercisesFromImageRequestSchema, parseExercisesRequestSchema, type PlanAdjustmentProposal } from "@shared/schema";
import { type OverviewAnalysisQuery, overviewAnalysisQuerySchema } from "@shared/schema/types/analyticsRequests";
import { applyTimelineSuggestionSchema, type ChatHistoryQuery, chatHistoryQuerySchema } from "@shared/schema/types/coachRequests";
import { type Request as ExpressRequest, type Response,Router } from "express";
import { z } from "zod";

import type { TextAiToolCall } from "../ai/providers";
import { isAuthenticated } from "../clerkAuth";
import { env } from "../env";
import { ErrorCode } from "../errors";
import { type ChatCallOptions, chatWithCoach, type CoachToolset, parseExercisesFromImage, parseExercisesFromText, parseWorkoutStructureFromImage, parseWorkoutStructureFromText,streamChatWithCoach, streamChatWithCoachTools } from "../gemini/index";
import { reqLogger } from "../logger";
import { aiBudgetCheck } from "../middleware/aibudget";
import { aiConsentCheck } from "../middleware/aiConsent";
import { withPhotoReading } from "../prompts/chatPhoto";
import { formatFocusedWorkout } from "../prompts/focusedWorkoutContext";
import { asyncHandler, rateLimiter, sendNotFound, validateBody, validateQuery } from "../routeUtils";
import { type AIContext, buildAIContext, type ChatInput } from "../services/aiContextService";
import { analyzeChatSafety, buildChatSafetyNotice, type ChatSafetySignals } from "../services/aiSafety";
import { applyTimelineAiSuggestion, generateTimelineAiSuggestions } from "../services/aiSuggestionService";
import { getTrainingAnchor, getWorkoutAnchor, regenerateAndStoreCoachInsights, regenerateAndStoreOverviewAnalysis } from "../services/analyticsPersistence";
import { type CoachReply, type Conversation, type ConversationTurn, fitHistoryWindow, loadConversation, saveCoachReply, saveUserTurn, type ServerOwnedTurn, serverOwnedTurn, type TurnFocus } from "../services/chatConversation";
import { decideChatFactProposal, type FactCandidate, settleFactProposal, startFactProposal } from "../services/chatFactProposal";
import { classifyPlanEditIntent, isPlanEditIntent, mayRequestPlanEdit } from "../services/chatIntentService";
import { readChatPhoto } from "../services/chatPhoto";
import { chatRetrievalQuery } from "../services/chatRetrievalQuery";
import { type ChatToolContext, chatToolsFor, chatToolStatus, PROPOSE_PLAN_CHANGES, runChatTool } from "../services/chatTools";
import { chatTurnLogFields, type ChatTurnTelemetry, markFirstText, recordClassifierVerdict, startChatTurn } from "../services/chatTurnTelemetry";
import type { CoachInsightsResult } from "../services/coachInsightsService";
import { getCoachWelcome } from "../services/coachWelcome";
import { loadFocusedWorkout } from "../services/focusedWorkoutService";
import { coversOverviewRange } from "../services/overviewAnalysisService";
import { applyPlanAdjustmentProposal, createPlanAdjustmentProposal } from "../services/planAdjustmentService";
import { sanitizeRagInfo } from "../services/ragRetrieval";
import { loadRecentPlanChanges } from "../services/recentPlanChanges";
import { registerSseStream } from "../sseRegistry";
import { storage } from "../storage";
import { getLocalDateStrSafe } from "../timezone";
import { getUserId } from "../types";
import { getChatHistoryUseCase } from "../usecases/ai/chatHistory.usecase";
import { protectedDelete, protectedPatch, protectedPost } from "./_helpers/protectedRouteBuilder";
import { readStoredAnalysis } from "./_helpers/storedAnalysis";
import { serializePlanProposal } from "./planProposals";

const router = Router();

async function loadParseUserContext(req: ExpressRequest) {
  const userId = getUserId(req);
  const [user, userCustomExercises] = await Promise.all([
    storage.users.getUser(userId),
    storage.users.getCustomExercises(userId),
  ]);

  return {
    userId,
    unitPreferences: { weightUnit: user?.weightUnit || "kg", distanceUnit: user?.distanceUnit || "km" },
    customExerciseNames: userCustomExercises.map((exercise) => exercise.name),
  };
}

protectedPost(router, "/api/v1/parse-exercises", { limiter: rateLimiter("parse", 5), aiConsent: true, aiBudget: true, validation: [validateBody(parseExercisesRequestSchema)] }, async (req: ExpressRequest<Record<string, never>, unknown, z.infer<typeof parseExercisesRequestSchema>>, res: Response) => {
    const { text } = req.body;
    const { userId, unitPreferences, customExerciseNames } = await loadParseUserContext(req);
    const exercises = await parseExercisesFromText(text.trim(), unitPreferences, customExerciseNames, userId);
    res.json(exercises);
  });

protectedPost(router, "/api/v1/parse-workout-structure", { limiter: rateLimiter("parse", 5), aiConsent: true, aiBudget: true, validation: [validateBody(parseExercisesRequestSchema)] }, async (req: ExpressRequest<Record<string, never>, unknown, z.infer<typeof parseExercisesRequestSchema>>, res: Response) => {
    const { text } = req.body;
    const { userId, unitPreferences, customExerciseNames } = await loadParseUserContext(req);
    const parsed = await parseWorkoutStructureFromText(text.trim(), unitPreferences, customExerciseNames, userId);
    res.json(parsed);
  });

// Photo-parse sibling. Shares the "parse" rate bucket and AI-budget gates
// with the text route so total parse-family spend stays capped per user.
// Body size is enforced by a route-scoped express.json({ limit: "10mb" })
// mounted in server/index.ts BEFORE the global 100kb parser.
protectedPost(router, "/api/v1/parse-exercises-from-image", { limiter: rateLimiter("parse", 5), aiConsent: true, aiBudget: true, validation: [validateBody(parseExercisesFromImageRequestSchema)] }, async (req: ExpressRequest<Record<string, never>, unknown, z.infer<typeof parseExercisesFromImageRequestSchema>>, res: Response) => {
    const { imageBase64, mimeType } = req.body;
    const { userId, unitPreferences, customExerciseNames } = await loadParseUserContext(req);
    const exercises = await parseExercisesFromImage({
      imageBase64,
      mimeType,
      ...unitPreferences,
      customExerciseNames,
      userId,
    });
    res.json(exercises);
  });

protectedPost(router, "/api/v1/parse-workout-structure-from-image", { limiter: rateLimiter("parse", 5), aiConsent: true, aiBudget: true, validation: [validateBody(parseExercisesFromImageRequestSchema)] }, async (req: ExpressRequest<Record<string, never>, unknown, z.infer<typeof parseExercisesFromImageRequestSchema>>, res: Response) => {
    const { imageBase64, mimeType } = req.body;
    const { userId, unitPreferences, customExerciseNames } = await loadParseUserContext(req);
    const parsed = await parseWorkoutStructureFromImage({
      imageBase64,
      mimeType,
      ...unitPreferences,
      customExerciseNames,
      userId,
    });
    res.json(parsed);
  });

/** The per-message parts of the coach's prompt: the open workout, the earlier sessions, recent plan changes, the notes on the new message. */
type ChatPromptOptions = Pick<
  ChatCallOptions,
  "focusedWorkout" | "earlierConversation" | "earlierInSession" | "recentPlanChanges" | "messageNotes"
>;

// validateBody(chatRequestSchema) guarantees req.body conforms, so the
// handler can read it directly without a second safeParse pass.
async function prepareChatContext(
  req: ExpressRequest<Record<string, never>, unknown, z.infer<typeof chatRequestSchema>>,
  conversation: Conversation,
): Promise<{ input: ChatInput; aiContext: AIContext; promptOptions: ChatPromptOptions; chatSafety: ChatSafetySignals; attachment?: ChatAttachment }> {
  const { message, focusPlanDayId, focusWorkoutLogId, photo } = req.body;
  const userId = getUserId(req);
  const history = conversation.turns;
  // The first message after a break writes the earlier sessions' summary, and
  // a photo is read into words (I20); both run alongside the context build
  // rather than in front of it. A photo that can't be read refuses the send
  // here, before the athlete's turn is saved.
  const [aiContext, focused, earlierConversation, earlierInSession, recentPlanChanges, photoReading] = await Promise.all([
    buildAIContext(userId, chatRetrievalQuery(message, history), reqLogger(req), { cachedTrainingContext: true }),
    loadFocusedWorkout(userId, { planDayId: focusPlanDayId, workoutLogId: focusWorkoutLogId }),
    conversation.earlier,
    conversation.earlierInSession,
    loadRecentPlanChanges(userId),
    photo ? readChatPhoto(photo, userId) : undefined,
  ]);
  const { trainingContext } = aiContext;
  const focusedWorkout = focused
    ? formatFocusedWorkout(focused, {
        weightUnit: trainingContext?.weightUnit,
        distanceUnit: trainingContext?.distanceUnit,
        currentDate: trainingContext?.currentDate,
      })
    : undefined;
  const coachMessage = withPhotoReading(message, photoReading);
  return {
    input: { message: coachMessage, history },
    // Scanned as the coach reads it: a red flag or a heart-rate medication in
    // what a photo showed counts as one the athlete typed (I20).
    chatSafety: analyzeChatSafety(coachMessage, history),
    ...(photoReading ? { attachment: { kind: "photo", reading: photoReading } } : {}),
    aiContext,
    promptOptions: {
      focusedWorkout,
      earlierConversation,
      earlierInSession,
      ...(recentPlanChanges ? { recentPlanChanges } : {}),
      ...(conversation.notes.length > 0 ? { messageNotes: conversation.notes } : {}),
    },
  };
}

function turnFocus(body: z.infer<typeof chatRequestSchema>): TurnFocus {
  return { focusPlanDayId: body.focusPlanDayId, focusWorkoutLogId: body.focusWorkoutLogId };
}

/**
 * What the coach reads: the saved conversation when the server owns the turn,
 * else the history the client sent (an old client, open across a deploy).
 *
 * The sent history gets the saved conversation's character window too: any
 * caller can pick this branch by leaving out the message ids, and the 5 MB
 * chat body limit otherwise let one request carry ~1M characters of history to
 * the reasoning model — S5 (CODEBASE_ANALYSIS_2026-10-03).
 */
function conversationFor(
  userId: string,
  turn: ServerOwnedTurn | null,
  body: z.infer<typeof chatRequestSchema>,
): Promise<Conversation> | Conversation {
  if (turn) return loadConversation(userId, turn, turnFocus(body));
  return { turns: fitHistoryWindow(body.history), notes: [] };
}

protectedPost(router, "/api/v1/chat", { limiter: rateLimiter("chat", 10), aiConsent: true, aiBudget: true, validation: [validateBody(chatRequestSchema)] }, async (req: ExpressRequest<Record<string, never>, unknown, z.infer<typeof chatRequestSchema>>, res: Response) => {
    const userId = getUserId(req);
    const turn = serverOwnedTurn(req.body);
    const conversation = await conversationFor(userId, turn, req.body);
    const { input, aiContext, promptOptions, chatSafety, attachment } = await prepareChatContext(req, conversation);
    const acceptedAt = new Date();
    const response = await chatWithCoach(input.message, input.history, aiContext.trainingContext, aiContext.coachingMaterials, aiContext.retrievedChunks, userId, { chatSafety, ...promptOptions });
    const safetyNotice = buildChatSafetyNotice(chatSafety);
    if (turn) {
      // Both turns once the reply exists: a failed request leaves nothing behind.
      const focus = turnFocus(req.body);
      await saveUserTurn(userId, turn, req.body.message, focus, { at: acceptedAt, attachment });
      await saveCoachReply(userId, turn, { content: response, ragInfo: aiContext.ragInfo, safetyNotice: safetyNotice ?? undefined }, focus);
    }
    res.json({ response, ragInfo: sanitizeRagInfo(aiContext.ragInfo), ...(safetyNotice ? { safetyNotice } : {}) });
  });

// Hard wall-clock ceiling for one SSE stream (prevents runaway AI generation
// on a pathologically slow prompt). It fires via controller.abort() so the
// existing drain/finally path runs cleanly. It is deliberately not tied to the
// Clerk session JWT: that token lives 60 s and is refreshed in the background,
// so its `exp` cut replies off 5-55 s in — AI1 (CODEBASE_ANALYSIS_2026-10-03).
// The session is checked once, when the request arrives.
const SSE_MAX_DURATION_MS = 5 * 60 * 1000;

/**
 * Grace period after a deadline-induced controller.abort() before we
 * forcibly destroy the underlying socket (W4). controller.abort() stops
 * the generator and res.end() tries to flush a final SSE event, but if
 * the client is hung and not draining its read buffer, the TCP FIN may
 * never be ACK'd and the file descriptor can linger up to the OS
 * keepalive timeout (~2 hours on Linux defaults). 2 seconds is enough
 * for a healthy client to ACK the FIN; anything still pending after
 * that gets destroyed.
 */
const SSE_FORCE_CLOSE_GRACE_MS = 2_000;

// Exported for unit tests — no external consumer should rely on this.
export function computeSseDeadline(now: number = Date.now()): number {
  return now + SSE_MAX_DURATION_MS;
}

type ChatStreamRequest = ExpressRequest<
  Record<string, never>,
  unknown,
  z.infer<typeof chatRequestSchema>
>;

/**
 * The abort reason, tracked separately so we can tell the client whether their
 * stream was killed by the hard-cap timeout vs a generic client/shutdown abort.
 * Wrapped in an object so TypeScript control-flow doesn't narrow it to its
 * initial literal value (the setTimeout reassignment is async).
 */
interface SseAbortState {
  reason: "timeout" | "generic";
}

type SseWriter = (payload: string) => Promise<void>;

const sseEvent = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;

/** Tell the chat what the coach is doing, in place of its typing dots (I11). */
function writeStatus(safeWrite: SseWriter, status: ChatStatusStep): Promise<void> {
  return safeWrite(sseEvent({ status }));
}

/**
 * A res.write() that honours slow-client backpressure. A slow client drains
 * the Node write buffer slowly — without waiting on `drain` we keep
 * res.write()-ing chunks that balloon the process's memory. The wait resolves
 * once the socket is ready for more, or immediately when the stream is
 * aborted so we don't leak a listener.
 */
function createSseWriter(res: Response, controller: AbortController): SseWriter {
  const awaitDrain = () =>
    new Promise<void>((resolve) => {
      let settled = false;
      // settle is itself the listener on both, so it can remove both by
      // reference without referring to anything declared after it.
      const settle = () => {
        if (settled) return;
        settled = true;
        res.off("drain", settle);
        controller.signal.removeEventListener("abort", settle);
        resolve();
      };
      res.once("drain", settle);
      controller.signal.addEventListener("abort", settle, { once: true });
      // Re-check after registration: if abort fired between the caller's
      // pre-check and our addEventListener, the listener will never be
      // invoked and the promise would hang forever.
      if (controller.signal.aborted) settle();
    });

  return async (payload: string) => {
    // A late write (a lookup that finishes after the reply closed, or after the
    // client left) has nowhere to go.
    if (res.writableEnded || res.destroyed) return;
    const ok = res.write(payload);
    if (!ok && !controller.signal.aborted) {
      await awaitDrain();
    }
  };
}

/**
 * Auto-abort when the stream exceeds its hard-cap deadline, marking the abort
 * as a timeout so the client is told why. unref() so the timers don't block
 * process exit on an otherwise-idle server. Returns a teardown that clears
 * both.
 */
function startSseDeadline(
  req: ExpressRequest,
  res: Response,
  controller: AbortController,
  abortState: SseAbortState,
): () => void {
  const deadlineMs = computeSseDeadline();
  let forceCloseTimer: ReturnType<typeof setTimeout> | null = null;
  const deadlineTimer = setTimeout(() => {
    abortState.reason = "timeout";
    controller.abort();
    // After a short grace period, forcibly destroy the underlying socket
    // if the response is still pending — a client that's hung past the
    // hard cap would otherwise pin the TCP connection (and FD) until OS
    // keepalive eventually reaps it (W4). Only fires on deadline-induced
    // aborts; normal completion clears this timer in the finally block.
    forceCloseTimer = setTimeout(() => {
      forceCloseTimer = null;
      if (!res.writableEnded) {
        reqLogger(req).warn(
          { context: "sse", reason: abortState.reason },
          "SSE deadline grace expired with response still open — destroying socket",
        );
        res.socket?.destroy();
      }
    }, SSE_FORCE_CLOSE_GRACE_MS);
    forceCloseTimer.unref();
  }, Math.max(0, deadlineMs - Date.now()));
  deadlineTimer.unref();

  return () => {
    clearTimeout(deadlineTimer);
    if (forceCloseTimer) clearTimeout(forceCloseTimer);
  };
}

interface PlanEditBranchOptions {
  readonly req: ChatStreamRequest;
  readonly res: Response;
  readonly userId: string;
  readonly input: ChatInput;
  readonly aiContext: AIContext;
  /** The classifier, already running (startPlanEditIntent); null when the message can't be a plan edit. */
  readonly planEditIntent: Promise<ChatIntentResult> | null;
  readonly controller: AbortController;
  /** Why the controller aborted, for the stream's closing event. */
  readonly abortState: SseAbortState;
  readonly safeWrite: SseWriter;
  /** Filled with what was sent, for saving when the server owns the turn. */
  readonly reply: CoachReply;
  /** What the turn's log line reports (I23). */
  readonly telemetry: ChatTurnTelemetry;
  /** Offers the lasting fact the athlete stated, if any, just before the reply closes (I5b). */
  readonly offerFact: () => Promise<void>;
}

const NOT_A_PLAN_EDIT: ChatIntentResult = { intent: "normal_chat", confidence: 0 };

/**
 * Start the plan-edit intent classifier, or return null when this message
 * cannot be a plan edit. The classifier needs only the message and history,
 * so it runs alongside the context build instead of after it — on the many
 * messages the keyword gate lets through, its round trip no longer sits in
 * front of the first token.
 */
function startPlanEditIntent(
  req: ChatStreamRequest,
  userId: string,
  chatSafety: ChatSafetySignals,
  history: ConversationTurn[],
): Promise<ChatIntentResult> | null {
  const { message, planEditing } = req.body;
  // Red-flag symptoms in the athlete's own words mean no AI plan change —
  // the policy createPlanAdjustmentProposal already applies to workout text.
  // The message goes to normal chat, which is told to put medical care first.
  if (planEditing === false || chatSafety.redFlagDetected || !mayRequestPlanEdit(message, history)) return null;
  // classifyPlanEditIntent already fails open to normal chat; the catch only
  // guarantees no unhandled rejection if the context build fails first and
  // nothing ever awaits this.
  return classifyPlanEditIntent(message, history, userId).catch(() => NOT_A_PLAN_EDIT);
}

/**
 * Apply the proposal immediately when the athlete opted into auto-apply and
 * asked for the change in their own words: with no click to confirm it, those
 * are all it has to go on. On failure, whether the apply declined or threw,
 * the proposal stays pending (or was invalidated); the card renders with its
 * live status and the athlete can retry or dismiss manually.
 */
async function maybeAutoApplyProposal(
  proposal: PlanAdjustmentProposal,
  { req, userId, controller }: ProposalReplyContext,
  athleteAsked: () => Promise<boolean>,
): Promise<PlanAdjustmentProposal> {
  const log = reqLogger(req);
  const user = await storage.users.getUser(userId);
  if (!user?.coachAutoApplyPlanChanges || !(await athleteAsked())) return proposal;
  // Cut off while their words were read: as in draftProposal, it stays pending.
  if (controller.signal.aborted) return proposal;
  try {
    const applyResult = await applyPlanAdjustmentProposal(userId, proposal.id, { log });
    if (!applyResult?.applied) return proposal;
  } catch (error) {
    // The apply error and the proposal id; no plan content.
    // bearer:disable javascript_lang_logger_leak
    log.warn({ err: error, proposalId: proposal.id }, "[plan-adjustment] Auto-apply failed; the proposal stays pending");
    return proposal;
  }
  // Re-read, so the card that arrives with the reply can offer Undo.
  return (await storage.planProposals.getById(proposal.id, userId)) ?? { ...proposal, status: "applied" };
}

const PROPOSAL_FAILED_TEXT =
  "I couldn't draft that change just now. Ask me again in a moment, or tell me exactly which session to change.";

/** Close a proposal reply, its text already sent: the card, any fact offer, then the stream. */
async function sendPlanProposalReply(
  { res, controller, abortState, safeWrite, offerFact }: ProposalReplyContext,
  proposal: PlanAdjustmentProposal | null,
): Promise<void> {
  if (!controller.signal.aborted) {
    if (proposal) {
      await safeWrite(sseEvent({ planProposal: serializePlanProposal(proposal) }));
    }
    await offerFact();
  }
  endSseStream(res, controller, abortState);
}

/** A proposal's summary on its way to the chat (I11). */
interface SummaryOut {
  /** Send the next piece as the model writes it. */
  readonly write: (text: string) => Promise<void>;
  /** Whether any of it has gone out. */
  readonly began: () => boolean;
  /** Send what of the final text is still unsent; null says the proposal failed, after whatever went out. */
  readonly end: (finalText: string | null) => Promise<void>;
}

/**
 * The summary goes out piece by piece as the model writes it, the first piece
 * after `lead` (a paragraph break after prose the coach already sent). It is
 * the text the reply ends with whenever the model answers, so `end` normally
 * has nothing left to send.
 */
function summaryOut({ controller, safeWrite, reply, telemetry }: CoachStream, lead: string): SummaryOut {
  let sent = "";
  const write = async (text: string): Promise<void> => {
    if (!text || controller.signal.aborted) return;
    const piece = sent === "" ? lead + text : text;
    sent += text;
    reply.content += piece;
    markFirstText(telemetry);
    await safeWrite(sseEvent({ text: piece }));
  };
  return {
    write,
    began: () => sent !== "",
    end: async (finalText) => {
      if (finalText === null) {
        await write(sent === "" ? PROPOSAL_FAILED_TEXT : `\n\n${PROPOSAL_FAILED_TEXT}`);
        return;
      }
      await write(finalText.startsWith(sent) ? finalText.slice(sent.length) : "");
    },
  };
}

/** Everything a proposal reply needs from the turn; the classifier and tool branches both have it. */
type ProposalReplyContext = Omit<PlanEditBranchOptions, "planEditIntent">;

/** How a drafted proposal reply ends: its card (null when no change survived) and its text, null when drafting failed. */
interface DraftedProposal {
  readonly proposal: PlanAdjustmentProposal | null;
  readonly finalText: string | null;
}

const DRAFT_FAILED: DraftedProposal = { proposal: null, finalText: null };

/** On whose word a proposal is drafted. */
interface DraftRequest {
  /** The coach's own summary of the change, when it called propose_plan_changes. */
  readonly coachSummary?: string;
  /** Whether the athlete asked for a change themselves, which auto-apply needs; read only then. */
  readonly athleteAsked: () => Promise<boolean>;
}

/**
 * Draft the proposal for the athlete's message, its summary going out as the
 * model writes it, and apply it at once when the athlete opted into auto-apply
 * and asked for it. Each branch decides what a failed draft means for its reply.
 */
async function draftProposal(
  branch: ProposalReplyContext,
  { coachSummary, athleteAsked }: DraftRequest,
  summary: SummaryOut,
): Promise<DraftedProposal> {
  const { req, userId, input, aiContext, telemetry, controller } = branch;
  const result = await createPlanAdjustmentProposal(
    {
      userId,
      message: input.message,
      ...(coachSummary ? { coachSummary } : {}),
      history: input.history,
      aiContext,
      focusPlanDayId: req.body.focusPlanDayId,
      onSummaryText: summary.write,
      signal: controller.signal,
    },
    reqLogger(req),
  );
  telemetry.proposal = result.kind;
  if (result.kind === "proposal") {
    return {
      // Cut off just as it was created: it stays pending, never applied to a
      // plan behind the athlete's back — AI7 (CODEBASE_ANALYSIS_2026-10-03).
      proposal: controller.signal.aborted
        ? result.proposal
        : await maybeAutoApplyProposal(result.proposal, branch, athleteAsked),
      finalText: result.proposal.summaryMessage,
    };
  }
  return result.kind === "chat_fallback" ? { proposal: null, finalText: result.text } : DRAFT_FAILED;
}

/** End a proposal reply: the rest of its text, then its card and the stream's close. */
async function finishProposalReply(
  branch: ProposalReplyContext,
  summary: SummaryOut,
  { proposal, finalText }: DraftedProposal,
): Promise<void> {
  await summary.end(finalText);
  branch.reply.proposalId = proposal?.id;
  await sendPlanProposalReply(branch, proposal);
}

/**
 * Generate a structured multi-day proposal instead of a prose reply. Returns
 * true when it answered the request and closed the stream; false falls through
 * to the normal chat stream (including on `generation_failed`).
 */
async function handlePlanEditRequest(
  options: PlanEditBranchOptions,
  planEditIntent: Promise<ChatIntentResult>,
  summary: SummaryOut,
): Promise<boolean> {
  const { controller, safeWrite, telemetry } = options;
  const intent = await planEditIntent;
  recordClassifierVerdict(telemetry, intent);
  if (!isPlanEditIntent(intent) || controller.signal.aborted) return false;

  await writeStatus(safeWrite, "drafting_plan");
  // The classifier has just read the athlete's words as a request.
  const drafted = await draftProposal(options, { athleteAsked: () => Promise.resolve(true) }, summary);
  // A failed draft with nothing on screen yet answers in prose instead. Under
  // a summary that broke off, a second answer would read as nonsense; under a
  // stream that was cut off, nobody is waiting for one.
  // Read through `options`: the check above narrowed `controller`'s flag to
  // false for the type checker, but the draft can outlast the stream.
  if (drafted.finalText === null && !summary.began() && !options.controller.signal.aborted) return false;
  await finishProposalReply(options, summary, drafted);
  return true;
}

/**
 * Conversational plan editing: when the message looks like a plan-change
 * request (cheap keyword gate, then a fast-model classifier), the coach
 * proposes changes rather than replying in prose. Any failure in this branch
 * falls through to the normal streaming chat — the feature must never break
 * plain conversation.
 */
async function tryPlanEditRequest(options: PlanEditBranchOptions): Promise<boolean> {
  const { req, res, planEditIntent, controller, abortState, telemetry } = options;
  if (!planEditIntent) return false;
  const summary = summaryOut(options, "");
  try {
    return await handlePlanEditRequest(options, planEditIntent, summary);
  } catch (planEditError) {
    telemetry.proposal = "error";
    if (controller.signal.aborted) {
      endSseStream(res, controller, abortState);
      return true;
    }
    reqLogger(req).warn({ err: planEditError }, "[plan-adjustment] Chat branch failed");
    if (!summary.began()) return false;
    await finishProposalReply(options, summary, DRAFT_FAILED);
    return true;
  }
}

/** The open stream a reply goes out on, the reply as sent so far, and what its log line reports. */
interface CoachStream {
  readonly controller: AbortController;
  readonly safeWrite: SseWriter;
  readonly reply: CoachReply;
  readonly telemetry: ChatTurnTelemetry;
}

/** Function calling for the chat (I8), behind AI_CHAT_TOOLS until it has been evaluated. */
function chatToolsEnabled(): boolean {
  return env.AI_CHAT_TOOLS === "true";
}

/**
 * The coach may propose plan changes itself unless the surface can't show a
 * proposal, or the athlete described a red-flag symptom (the same policy the
 * classifier path applies).
 */
function canProposePlanChanges(req: ChatStreamRequest, chatSafety: ChatSafetySignals): boolean {
  return req.body.planEditing && !chatSafety.redFlagDetected;
}

async function toolContextFor(req: ChatStreamRequest, userId: string, aiContext: AIContext): Promise<ChatToolContext> {
  const { trainingContext } = aiContext;
  // Every training-context builder sets the athlete's date; the lookup is a fallback.
  const today =
    trainingContext.currentDate ?? getLocalDateStrSafe(new Date(), (await storage.users.getUser(userId))?.userTimezone);
  return {
    userId,
    today,
    weightUnit: trainingContext.weightUnit ?? "kg",
    distanceUnit: trainingContext.distanceUnit ?? "km",
    log: reqLogger(req),
  };
}

/**
 * Stream the reply with tools (I8): the model reads the athlete's history as
 * it needs to and decides for itself whether the message asks for a plan
 * change. Returns the plan-change call when it made one; the reply so far is
 * already sent.
 */
async function streamCoachReplyWithTools(
  req: ChatStreamRequest,
  input: ChatInput,
  aiContext: AIContext,
  userId: string,
  chatOptions: ChatCallOptions,
  { controller, safeWrite, reply, telemetry }: CoachStream,
  planChanges: boolean,
): Promise<TextAiToolCall | undefined> {
  const toolContext = await toolContextFor(req, userId, aiContext);
  const toolset: CoachToolset = {
    tools: chatToolsFor({ planChanges }),
    run: async (call) => {
      telemetry.toolCalls.push(call.name);
      await writeStatus(safeWrite, chatToolStatus(call.name));
      const result = await runChatTool(call, toolContext);
      // Back to the reply once the lookup is in.
      await writeStatus(safeWrite, "thinking");
      return result;
    },
    ...(planChanges ? { handoff: PROPOSE_PLAN_CHANGES } : {}),
  };
  const stream = streamChatWithCoachTools(input.message, input.history, aiContext.trainingContext, aiContext.coachingMaterials, aiContext.retrievedChunks, userId, {
    ...chatOptions,
    chatTools: { planChanges },
    signal: controller.signal,
    toolset,
  });
  for await (const event of stream) {
    if (controller.signal.aborted) {
      reqLogger(req).info("Client disconnected mid-stream, stopping AI generation");
      return undefined;
    }
    if (event.type === "handoff") {
      telemetry.toolCalls.push(event.call.name);
      return event.call;
    }
    await safeWrite(sseEvent({ text: event.text }));
    markFirstText(telemetry);
    reply.content += event.text;
  }
  return undefined;
}

/**
 * With tools the coach decides that a change was asked for, after reading
 * synced sessions and uploaded documents that other people can have written.
 * A card waits for the athlete either way; auto-apply does not, so there the
 * classifier reads what the athlete wrote, as it does without tools. A failed
 * call counts as no.
 */
async function askedInTheirOwnWords({ req, userId, input, telemetry }: ProposalReplyContext): Promise<boolean> {
  const verdict = await classifyPlanEditIntent(req.body.message, input.history, userId);
  recordClassifierVerdict(telemetry, verdict);
  return isPlanEditIntent(verdict);
}

/**
 * The coach called propose_plan_changes: draft the proposal from the
 * athlete's message, with the coach's own summary of the change beside it,
 * and answer with it (and its card) after whatever the coach already said.
 */
async function replyWithToolProposal(branch: ProposalReplyContext, call: TextAiToolCall): Promise<void> {
  const { req, safeWrite, reply, telemetry } = branch;
  await writeStatus(safeWrite, "drafting_plan");
  const coachSummary = typeof call.arguments.request === "string" ? call.arguments.request.trim().slice(0, 1_000) : "";
  // After what the coach already said, the summary starts a new paragraph.
  const summary = summaryOut(branch, reply.content ? "\n\n" : "");
  let drafted = DRAFT_FAILED;
  try {
    drafted = await draftProposal(branch, { coachSummary, athleteAsked: () => askedInTheirOwnWords(branch) }, summary);
  } catch (error) {
    telemetry.proposal = "error";
    // The plan-adjustment error; no message content.
    // bearer:disable javascript_lang_logger_leak
    reqLogger(req).warn({ err: error }, "[plan-adjustment] Tool-called proposal failed");
  }
  // The tool path always answers: a failed draft ends with the failure text.
  await finishProposalReply(branch, summary, drafted);
}

async function streamCoachReply(
  req: ChatStreamRequest,
  input: ChatInput,
  aiContext: AIContext,
  userId: string,
  chatOptions: ChatCallOptions,
  { controller, safeWrite, reply, telemetry }: CoachStream,
): Promise<void> {
  const stream = streamChatWithCoach(input.message, input.history, aiContext.trainingContext, aiContext.coachingMaterials, aiContext.retrievedChunks, userId, { ...chatOptions, signal: controller.signal });

  for await (const chunk of stream) {
    if (controller.signal.aborted) {
      reqLogger(req).info("Client disconnected mid-stream, stopping AI generation");
      break;
    }
    await safeWrite(sseEvent({ text: chunk }));
    markFirstText(telemetry);
    // Only what was sent: a cut-off reply is saved as the athlete saw it.
    reply.content += chunk;
  }
}

/**
 * The stream's last event: normal completion, or why it was cut short.
 * Best-effort — the underlying socket may already be half-closed by the time
 * we try. The client SSE reader treats a visible error payload differently
 * from a silent close, so we prefer a named event over letting the connection
 * die in silence. Nothing goes to a client that has already left.
 */
function sendSseTerminalEvent(
  res: Response,
  controller: AbortController,
  abortState: SseAbortState,
): void {
  if (res.writableEnded || res.destroyed) return;
  if (!controller.signal.aborted) {
    res.write(sseEvent({ done: true }));
    return;
  }
  if (abortState.reason === "timeout") {
    res.write(sseEvent({ error: "timeout", reason: "The response took too long and was stopped." }));
    return;
  }
  // Aborted with the client still there: a shutdown drained the stream.
  res.write(sseEvent({ error: "Stream error" }));
}

/**
 * Close the stream with its last event, however the reply ended: an aborted
 * stream must still end, or the athlete watches a reply that never finishes
 * (AI1 (CODEBASE_ANALYSIS_2026-10-03)).
 */
function endSseStream(res: Response, controller: AbortController, abortState: SseAbortState): void {
  sendSseTerminalEvent(res, controller, abortState);
  res.end();
}

/**
 * Offer the lasting fact the athlete stated, if the read found one the card
 * doesn't hold, as the reply's last event (I5b). It is saved with the reply,
 * so the athlete can answer it after a reload too. Only on a reply that went
 * out: an offer under a failed or stopped reply would read as the coach
 * filing away what it never answered.
 */
async function offerFactProposal(
  { controller, safeWrite, reply }: Pick<CoachStream, "controller" | "safeWrite" | "reply">,
  candidate: Promise<FactCandidate | null> | null,
  aiContext: AIContext,
): Promise<void> {
  if (!candidate || controller.signal.aborted || !reply.content.trim()) return;
  const factProposal = await settleFactProposal(candidate, aiContext.trainingContext.athleteFacts);
  if (!factProposal || controller.signal.aborted) return;
  reply.factProposal = factProposal;
  await safeWrite(sseEvent({ factProposal }));
}

/** How a reply ended: streamed prose, or a proposal reply that already closed the stream. */
type ChatAnswer = "prose" | "proposal";

/** The classifier path: a plan-change request becomes a proposal, anything else streamed prose. */
async function answerWithoutTools(branch: PlanEditBranchOptions, chatOptions: ChatCallOptions): Promise<ChatAnswer> {
  if (await tryPlanEditRequest(branch)) return "proposal";
  const { req, input, aiContext, userId, controller, safeWrite, reply, telemetry } = branch;
  await streamCoachReply(req, input, aiContext, userId, chatOptions, { controller, safeWrite, reply, telemetry });
  return "prose";
}

/** The tools path (I8): one model call streams the reply, and a plan-change call becomes a proposal. */
async function answerWithTools(
  branch: Omit<PlanEditBranchOptions, "planEditIntent">,
  chatOptions: ChatCallOptions,
  planChanges: boolean,
): Promise<ChatAnswer> {
  const { req, input, aiContext, userId, controller, safeWrite, reply, telemetry } = branch;
  const call = await streamCoachReplyWithTools(req, input, aiContext, userId, chatOptions, { controller, safeWrite, reply, telemetry }, planChanges);
  if (!call || controller.signal.aborted) return "prose";
  await replyWithToolProposal(branch, call);
  return "proposal";
}

/**
 * A step that started on the athlete's words alone, unless the scan of the
 * whole message, a photo's reading included (I20), found a red flag. Neither
 * step it drops can reject.
 */
function unlessRedFlag<T>(step: T | null, chatSafety: ChatSafetySignals): T | null {
  return chatSafety.redFlagDetected ? null : step;
}

/**
 * Bridge a client disconnect -> AbortController so upstream provider
 * generation is torn down promptly on Stop, panel close or tab close
 * (CODEBASE_AUDIT.md §3). On the response, before the first await: the
 * request emits its own `close` as soon as express.json() has read the
 * body, so a listener on it added later never fired — AI10
 * (CODEBASE_ANALYSIS_2026-10-03). A response that finished also closes;
 * only one cut off mid-way aborts.
 */
function abortOnDisconnect(res: Response): AbortController {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  // Gone already, during the consent and budget checks.
  if (res.destroyed) controller.abort();
  return controller;
}

protectedPost(router, "/api/v1/chat/stream", { limiter: rateLimiter("chat", 10), aiConsent: true, aiBudget: true, validation: [validateBody(chatRequestSchema)] }, async (req: ChatStreamRequest, res: Response) => {
    // Before the first await (AI10).
    const controller = abortOnDisconnect(res);

    const useTools = chatToolsEnabled();
    const telemetry = startChatTurn(useTools ? "tools" : "classic", req.body.replaceAssistantId !== undefined);
    const userId = getUserId(req);
    const turn = serverOwnedTurn(req.body);
    const conversation = await conversationFor(userId, turn, req.body);
    // The athlete's own words, scanned for red-flag symptoms and heart-rate
    // medication (analyzeSafetySignals only ever reads workout text), for the
    // steps that start now. The reply goes by the scan prepareChatContext
    // makes, which a photo's reading joins (I20).
    const chatSafety = analyzeChatSafety(req.body.message, conversation.turns);
    // With tools the reply model decides itself; the classifier only reads the
    // athlete's words when auto-apply would act on that (askedInTheirOwnWords).
    const planEditIntent = useTools ? null : startPlanEditIntent(req, userId, chatSafety, conversation.turns);
    if (!useTools && !planEditIntent) telemetry.planEdit = { gate: "closed" };
    // Read alongside the reply for a lasting fact to offer for the athlete card (I5b).
    const factCandidate = startFactProposal({
      message: req.body.message,
      history: conversation.turns,
      userId,
      chatSafety,
      serverOwned: turn !== null,
    });
    const { input, aiContext, promptOptions, chatSafety: replySafety, attachment } = await prepareChatContext(req, conversation);
    telemetry.contextReadyAt = Date.now();
    const focus = turnFocus(req.body);
    // Accepted from here: the athlete's turn is saved before the first byte, so
    // any reply the client sees has its question in the history.
    // The athlete's own words; a photo is kept as what it showed (I20).
    if (turn) await saveUserTurn(userId, turn, req.body.message, focus, { attachment });

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    // The same controller is registered with the SSE registry so graceful
    // shutdown can abort every in-flight stream and let `httpServer.close()`
    // complete without waiting on long-lived connections.
    const unregister = registerSseStream(controller);

    const abortState: SseAbortState = { reason: "generic" };
    const clearDeadline = startSseDeadline(req, res, controller, abortState);
    const safeWrite = createSseWriter(res, controller);
    const safetyNotice = buildChatSafetyNotice(replySafety) ?? undefined;
    const reply: CoachReply = { content: "", ragInfo: aiContext.ragInfo, safetyNotice };

    try {
      await safeWrite(sseEvent({ ragInfo: sanitizeRagInfo(aiContext.ragInfo) }));
      // Ahead of any text, so the client shows it above the reply. Fixed copy,
      // independent of what the model goes on to write.
      if (safetyNotice) await safeWrite(sseEvent({ safetyNotice }));

      const offerFact = () => offerFactProposal({ controller, safeWrite, reply }, unlessRedFlag(factCandidate, replySafety), aiContext);
      const branch = { req, res, userId, input, aiContext, controller, abortState, safeWrite, reply, telemetry, offerFact };
      const chatOptions = { chatSafety: replySafety, ...promptOptions };
      const answered = useTools
        ? await answerWithTools(branch, chatOptions, canProposePlanChanges(req, replySafety))
        : await answerWithoutTools({ ...branch, planEditIntent: unlessRedFlag(planEditIntent, replySafety) }, chatOptions);
      telemetry.outcome = controller.signal.aborted ? "aborted" : answered;
      if (answered === "proposal") return;

      await offerFact();
      endSseStream(res, controller, abortState);
    } catch (streamError) {
      // The abort cut a provider read short, its usual landing place.
      if (controller.signal.aborted) {
        telemetry.outcome = "aborted";
        endSseStream(res, controller, abortState);
        return;
      }
      telemetry.outcome = "error";
      reqLogger(req).error({ err: streamError }, "Stream error:");
      res.write(sseEvent({ error: "Stream error" }));
      res.end();
    } finally {
      clearDeadline();
      unregister();
      // Finished, cut off, or a proposal: whatever reached the athlete.
      if (turn) await saveCoachReply(userId, turn, reply, focus);
      // Timings, decisions and sizes for an opaque user id; never message text (I23).
      // bearer:disable javascript_lang_logger_leak
      reqLogger(req).info({ userId, ...chatTurnLogFields(telemetry, reply) }, "[chat] turn");
    }
  });

/**
 * A proposal reply carries its proposal with its current status, so the card
 * renders at the turn that produced it, applied or not (I3).
 */
async function withProposals(userId: string, messages: ChatMessage[]) {
  const ids = messages.flatMap((message) => (message.proposalId ? [message.proposalId] : []));
  if (ids.length === 0) return messages;
  const proposals = await storage.planProposals.getByIds(ids, userId);
  const views = new Map<string, ReturnType<typeof serializePlanProposal>>();
  for (const proposal of proposals) {
    views.set(proposal.id, serializePlanProposal(proposal));
  }
  return messages.map((message) => {
    const proposal = message.proposalId ? views.get(message.proposalId) : undefined;
    return proposal ? { ...message, proposal } : message;
  });
}

// Cursor-paginated to cap memory/bandwidth growth as chat history accumulates.
// Response body stays a plain ChatMessage[] for backward compatibility; the
// cursor for older messages is surfaced in two sibling response headers
// (`X-Next-Cursor` = timestamp, `X-Next-Cursor-Id` = row id). Both must be
// echoed back on the next request to avoid dropping rows that share a
// millisecond — see `storage/users.ts` comment for details. The query schema
// lives in shared/ so the OpenAPI document validates with the same object.

router.get("/api/v1/chat/history", isAuthenticated, rateLimiter("chatHistory", 60), validateQuery(chatHistoryQuerySchema), asyncHandler(async (req: ExpressRequest, res: Response) => {
    const userId = getUserId(req);
    const { limit, before, beforeId, focusPlanDayId, focusWorkoutLogId } = req.query as ChatHistoryQuery;
    const { messages, nextCursor } = await getChatHistoryUseCase(storage.users, {
      userId,
      limit,
      before,
      beforeId,
      focusPlanDayId,
      focusWorkoutLogId,
    });
    if (nextCursor) {
      res.setHeader("X-Next-Cursor", nextCursor.timestamp);
      res.setHeader("X-Next-Cursor-Id", nextCursor.id);
    }
    // A long session's rolling notes are for the coach, never shown (I5).
    res.json(await withProposals(userId, messages.filter((message) => message.kind !== "rolling")));
  }));

// The coach's opening line and prompt chips, from the athlete's training (I19).
// No model call: the panel asks every time it opens.
router.get("/api/v1/chat/welcome", isAuthenticated, rateLimiter("chatWelcome", 30), asyncHandler(async (req: ExpressRequest, res: Response) => {
    res.json(await getCoachWelcome(getUserId(req)));
  }));

protectedPost(router, "/api/v1/chat/message", { limiter: rateLimiter("chatMessage", 20), middleware: [validateBody(insertChatMessageSchema)] }, async (req: ExpressRequest<Record<string, never>, unknown, ChatMessageBody>, res: Response) => {
    const userId = getUserId(req);
    const { role, content } = req.body;

    const message = await storage.users.saveChatMessage({ userId, role, content });
    res.json(message);
  });

// The athlete's thumbs on a coach reply (I23): whether it helped, which no
// log line can say. null clears it.
protectedPatch(router, "/api/v1/chat/messages/:id", { limiter: rateLimiter("chatFeedback", 60), validation: [validateBody(chatMessageFeedbackSchema)] }, async (req: ExpressRequest<{ id: string }, unknown, ChatMessageFeedbackBody>, res: Response) => {
    const userId = getUserId(req);
    const { feedback } = req.body;
    if (!(await storage.users.setChatMessageFeedback(userId, req.params.id, feedback))) {
      sendNotFound(res, "Message not found");
      return;
    }
    // The rating and the reply's id; never its content.
    reqLogger(req).info({ messageId: req.params.id, feedback }, "[chat] feedback");
    res.json({ id: req.params.id, feedback });
  });

// The athlete's answer to a fact the coach offered under a reply (I5b): save it
// to their athlete card, or not now. No AI consent needed: this calls no model,
// and the card's own routes take none either.
protectedPost(router, "/api/v1/chat/messages/:id/fact", { limiter: rateLimiter("athleteFacts", 20), validation: [validateBody(chatFactDecisionSchema)] }, async (req: ExpressRequest<{ id: string }, unknown, ChatFactDecisionBody>, res: Response) => {
    const result = await decideChatFactProposal(getUserId(req), req.params.id, req.body.decision);
    if (result.kind === "not_found") {
      sendNotFound(res, "No fact is waiting for an answer on that reply");
      return;
    }
    if (result.kind === "limit") {
      res.status(409).json({ error: ATHLETE_FACT_LIMIT_MESSAGE, code: ErrorCode.ATHLETE_FACT_LIMIT });
      return;
    }
    res.json({ factProposal: result.factProposal, ...(result.fact ? { fact: result.fact } : {}) });
  });

protectedDelete(router, "/api/v1/chat/history", { limiter: rateLimiter("chatHistoryDelete", 5) }, async (req: ExpressRequest, res: Response) => {
    const userId = getUserId(req);
    await storage.users.clearChatHistory(userId);
    res.json({ success: true });
  });

// Coach Insights — single-shot AI analysis of the user's progress against
// their stated goal. The fixed analysis prompt and generation live in
// services/coachInsightsService so the route and the midnight recompute cron
// share one path.
//
// GET returns the LAST stored result instantly (no AI spend) so the tab paints
// the previous analysis on open instead of a blank state; `stale` flags that a
// workout was logged after it was generated. POST regenerates (gated by the AI
// consent/budget middleware) and persists the fresh result.
router.get("/api/v1/coach-insights", isAuthenticated, rateLimiter("analytics", 60), asyncHandler(async (req: ExpressRequest, res: Response) => {
    const userId = getUserId(req);
    const stored = await readStoredAnalysis<CoachInsightsResult>(userId, "coach_insights", getWorkoutAnchor);
    res.json(stored ?? { insights: null });
  }));

protectedPost(router, "/api/v1/coach-insights", { limiter: rateLimiter("suggestions", 3), aiConsent: true, aiBudget: true }, async (req: ExpressRequest, res: Response) => {
    const userId = getUserId(req);
    const result = await regenerateAndStoreCoachInsights(userId, reqLogger(req));
    // Freshly generated against the current latest workout, so never stale.
    res.json({ ...result, stale: false });
  });

// Overview AI chart analysis — one AI call produces a short "what this means for
// you" reading per Overview-tab chart, keyed so each chart card renders its own
// explanation inline. Same stored-first shape as Coach Insights: GET paints the
// last stored result instantly (no AI spend) with a `stale` flag; POST
// regenerates (gated by the AI consent/budget middleware) and persists.
//
// `range` is the Analytics page's own value ("30", "90", ... or "all"): the
// analysis reads the same range as the charts beside it. A stored analysis of
// another range answers `{ sections: null }` on GET, as if none existed.
// AI31 (CODEBASE_ANALYSIS_2026-10-03). The query schema lives in shared/ so the
// OpenAPI document validates with the same object.
router.get("/api/v1/overview-analysis", isAuthenticated, rateLimiter("analytics", 60), validateQuery(overviewAnalysisQuerySchema), asyncHandler(async (req: ExpressRequest, res: Response) => {
    const userId = getUserId(req);
    const { range } = req.query as OverviewAnalysisQuery;
    // Training logs only for the anchor, as the analysis reads (PF10).
    const stored = await readStoredAnalysis<OverviewAnalysisResult>(userId, "overview_analysis", getTrainingAnchor);
    // Without a range (an older client), whatever is stored, as before.
    if (!stored || (range !== undefined && !coversOverviewRange(stored, range))) {
      res.json({ sections: null });
      return;
    }
    res.json(stored);
  }));

// The AI guards stay in `middleware` here: the builder's `aiConsent`/`aiBudget`
// would run them before the query validation, so a bad `range` from a
// non-consenting athlete would answer 403 instead of 400.
protectedPost(router, "/api/v1/overview-analysis", { limiter: rateLimiter("suggestions", 3), validation: [validateQuery(overviewAnalysisQuerySchema)], middleware: [aiConsentCheck, aiBudgetCheck] }, async (req: ExpressRequest, res: Response) => {
    const userId = getUserId(req);
    const { range } = req.query as OverviewAnalysisQuery;
    const result = await regenerateAndStoreOverviewAnalysis(userId, reqLogger(req), range);
    // Freshly generated against the current latest workout, so never stale.
    res.json({ ...result, stale: false });
  });

protectedPost(router, "/api/v1/timeline/ai-suggestions", { limiter: rateLimiter("suggestions", 3), aiConsent: true, aiBudget: true }, async (req: ExpressRequest, res: Response) => {
    const userId = getUserId(req);
    const log = reqLogger(req);
    const startedAt = Date.now();
    try {
      const result = await generateTimelineAiSuggestions(userId, log);
      // userId is an opaque id; the rest are timings and counts.
      // bearer:disable javascript_lang_logger_leak
      log.info(
        {
          userId,
          durationMs: Date.now() - startedAt,
          suggestionCount: result.suggestions.length,
          ragSource: result.ragInfo?.source ?? "none",
        },
        "[ai] Timeline suggestions completed",
      );
      res.json(result);
      return;
    } catch (err) {
      // userId is an opaque id, with the timing and the pipeline's error.
      // bearer:disable javascript_lang_logger_leak
      log.error(
        { err, userId, durationMs: Date.now() - startedAt },
        "[ai] Timeline suggestions failed",
      );
      throw err;
    }
  });


router.get("/api/v1/timeline/ai-suggestions/debug/:workoutId", isAuthenticated, rateLimiter("aiSuggestionsDebug", 30), asyncHandler(async (req: ExpressRequest<{workoutId: string}>, res: Response) => {
    const userId = getUserId(req);
    const day = await storage.plans.getPlanDay(req.params.workoutId, userId);
    if (!day) {
      sendNotFound(res, "Plan day not found");
      return;
    }
    res.json({
      workoutId: day.id,
      focus: day.focus,
      aiSource: day.aiSource,
      aiRationale: day.aiRationale,
      aiNoteUpdatedAt: day.aiNoteUpdatedAt,
      trace: day.aiInputsUsed?.recommendationTrace ?? null,
      debugSummary: day.aiInputsUsed?.recommendationTrace
        ? `Generated for style ${day.aiInputsUsed.recommendationTrace.trainingStyleId} in phase ${day.aiInputsUsed.recommendationTrace.phase} using ${day.aiInputsUsed.recommendationTrace.strategyRuleVersion} and ${day.aiInputsUsed.recommendationTrace.promptBundleVersion}.`
        : null,
    });
  }));
protectedPost(router, "/api/v1/timeline/ai-suggestions/apply", { limiter: rateLimiter("suggestionApply", 10), aiConsent: true, validation: [validateBody(applyTimelineSuggestionSchema)] }, async (req: ExpressRequest<Record<string, never>, unknown, z.infer<typeof applyTimelineSuggestionSchema>>, res: Response) => {
    const userId = getUserId(req);
    const result = await applyTimelineAiSuggestion(userId, req.body, reqLogger(req));
    if (!result) {
      sendNotFound(res, "Plan day not found");
      return;
    }
    res.json(result);
  });

export default router;
