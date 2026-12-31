import { env } from "../../env";
import { recordAiUsage } from "../../services/aiUsageService";
import { CircuitBreakerOpenError, textBreakerFor } from "../circuitBreaker";
import { AiCallTimeoutError, AiConfigurationError } from "../errors";
import { createAnthropicTextProvider } from "./anthropic";
import {
  configuredTextProviderHasApiKey,
  getTextAiConfig,
  resolveTextAiModel,
} from "./config";
import { geminiTextProvider } from "./gemini";
import { createOpenAiCompatibleTextProvider } from "./openaiCompatible";
import type {
  ResolvedTextAiRequest,
  TextAiModelRole,
  TextAiProvider,
  TextAiRequest,
  TextAiResponse,
  TextAiStreamChunk,
  TextAiToolCall,
  TextAiUsage,
} from "./types";
import { chunkBytes, estimateUsage, streamUsage } from "./usageEstimate";

export type {
  TextAiConversationMessage,
  TextAiMessage,
  TextAiModelRole,
  TextAiOpenAiCompatibleProfile,
  TextAiProviderId,
  TextAiReasoningEffort,
  TextAiRequest,
  TextAiResponse,
  TextAiTool,
  TextAiToolCall,
  TextAiToolResultMessage,
  TextAiUsage,
} from "./types";

/** What a streamed request with tools produces: text as it comes, then any calls. */
export interface TextAiStreamEvent {
  text?: string;
  toolCalls?: TextAiToolCall[];
  /** Gemini: the turn's parts, to send back with its calls. */
  providerParts?: unknown[];
}

let textAiProvider: TextAiProvider | null = null;

function buildTextAiProvider(): TextAiProvider {
  const config = getTextAiConfig();
  if (config.provider === "gemini") return geminiTextProvider;
  if (config.provider === "anthropic") {
    return createAnthropicTextProvider({ apiKey: config.anthropicApiKey });
  }
  return createOpenAiCompatibleTextProvider({
    apiKey: config.openAiCompatibleApiKey,
    baseUrl: config.openAiCompatibleBaseUrl,
    profile: config.openAiCompatibleProfile,
    supportsReasoningEffort: config.openAiCompatibleSupportsReasoningEffort,
  });
}

export function getTextAiProvider(): TextAiProvider {
  // Defense-in-depth for the AI kill switch (W25): gate the provider entrypoint
  // itself, not just the aiBudgetCheck HTTP middleware, so service/cron callers
  // that bypass the middleware also honor AI_FEATURES_ENABLED=false.
  if (env.AI_FEATURES_ENABLED === "false") {
    throw new AiConfigurationError("AI features are disabled (AI_FEATURES_ENABLED=false)");
  }
  textAiProvider ??= buildTextAiProvider();
  return textAiProvider;
}

export function __resetTextAiProviderForTests(): void {
  textAiProvider = null;
}

/** Whether a text call in `role` (default "fast", the parsers' role) can be made. */
export function isTextAiProviderConfigured(role: TextAiModelRole = "fast"): boolean {
  return configuredTextProviderHasApiKey(role);
}

function resolveRequest(request: TextAiRequest): ResolvedTextAiRequest {
  const config = getTextAiConfig();
  return {
    ...request,
    providerId: config.provider,
    model: resolveTextAiModel(config.provider, request.modelRole),
    reasoningEffort: request.reasoningEffort ?? config.reasoningEffort,
  };
}

function trackTextUsage(
  { userId, feature }: ResolvedTextAiRequest,
  model: string,
  usage: TextAiUsage,
): void {
  if (!userId || !feature) return;
  void recordAiUsage(userId, model, feature, usage.inputTokens, usage.outputTokens);
}

/**
 * Whether a call that failed with `error` had reached the provider, which then
 * bills for it: it ran out of time, or its caller cancelled it in flight. A
 * call the provider refused, or that never left (no key, breaker open), costs
 * nothing.
 */
function wasCutOff(error: unknown, request: ResolvedTextAiRequest): boolean {
  if (error instanceof AiConfigurationError || error instanceof CircuitBreakerOpenError) return false;
  return error instanceof AiCallTimeoutError || request.signal?.aborted === true;
}

export async function generateText(request: TextAiRequest): Promise<TextAiResponse> {
  const resolved = resolveRequest(request);
  const sent = !resolved.signal?.aborted;
  let response: TextAiResponse;
  try {
    response = await getTextAiProvider().generateText(resolved);
  } catch (error) {
    if (sent && wasCutOff(error, resolved)) trackTextUsage(resolved, resolved.model, estimateUsage(resolved, 0));
    throw error;
  }
  trackTextUsage(resolved, response.model, response.usage ?? estimateUsage(resolved, response.text));
  return response;
}

export async function generateJsonText(request: Omit<TextAiRequest, "json">): Promise<TextAiResponse> {
  return generateText({ ...request, json: true });
}

async function* streamChunks(request: TextAiRequest): AsyncGenerator<TextAiStreamChunk> {
  const resolved = resolveRequest(request);
  // Streaming cannot go through retryWithBackoff — a retry would re-emit text
  // the caller has already received — but it still has to take part in the
  // circuit breaker, which retryWithBackoff was the only thing driving. Without
  // this the breaker is blind in both directions: streaming callers keep
  // hammering a provider it has already given up on, and their failures never
  // count toward opening it for anyone else.
  const breaker = textBreakerFor(resolved.providerId);
  breaker.assertClosed();
  let latestUsage: TextAiUsage | undefined;
  let model = resolved.model;
  let outputBytes = 0;
  let started = false;
  let finished = false;
  // Costs nothing when cancelled before it was sent, or refused by the provider.
  let billable = !resolved.signal?.aborted;
  // A stream its caller cancelled (the athlete's Stop or disconnect, the SSE
  // deadline, a shutdown drain) ends in an AbortError, or early, that says
  // nothing about the provider; counting it let a run of cancelled chats open
  // the breaker for everyone. Told by the caller's own signal, so the
  // provider's own timeouts still count — AI5 (CODEBASE_ANALYSIS_2026-10-03).
  let recorded = false;
  try {
    for await (const chunk of getTextAiProvider().streamText(resolved)) {
      started = true;
      model = chunk.model;
      if (chunk.usage) latestUsage = chunk.usage;
      outputBytes += chunkBytes(chunk);
      yield chunk;
    }
    if (!resolved.signal?.aborted) {
      finished = true;
      breaker.recordSuccess();
      recorded = true;
    }
  } catch (error) {
    if (!started && !wasCutOff(error, resolved)) billable = false;
    if (!resolved.signal?.aborted) {
      breaker.recordFailure(error);
      recorded = true;
    }
    throw error;
  } finally {
    // Cancelled, or left unread by its consumer: neutral, but a half-open
    // probe gives its slot back.
    if (!recorded) breaker.releaseProbe();
    // Every other way out is billed, not only a stream read to its end: one the
    // athlete, a dropped connection or our own output check cut short has cost
    // its prompt and whatever was generated, and both budget caps only see
    // what is recorded here.
    if (billable) trackTextUsage(resolved, model, streamUsage(resolved, { finished, reported: latestUsage, outputBytes }));
  }
}

/**
 * Anthropic has no machine-enforced JSON mode, so a `json: true` response can
 * arrive inside a Markdown fence. generateJsonText unwraps it; a caller that
 * streams a JSON response unwraps the joined text with this once it ends. A
 * no-op on unfenced output.
 */
export { stripJsonCodeFence } from "./anthropic";

export async function* streamText(request: TextAiRequest): AsyncGenerator<string> {
  for await (const chunk of streamChunks(request)) {
    if (chunk.text) yield chunk.text;
  }
}

/**
 * Like {@link streamText}, for a request with tools: the text as it streams,
 * and the calls the model made once their arguments are complete.
 */
export async function* streamTextEvents(request: TextAiRequest): AsyncGenerator<TextAiStreamEvent> {
  for await (const chunk of streamChunks(request)) {
    if (chunk.text) yield { text: chunk.text };
    if (chunk.toolCalls?.length) {
      yield { toolCalls: chunk.toolCalls, ...(chunk.providerParts ? { providerParts: chunk.providerParts } : {}) };
    }
  }
}
