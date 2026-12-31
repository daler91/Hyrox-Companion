import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Both budget caps are sums of what recordAiUsage is given, so a billed call
// that records nothing is free as far as they can tell. A stream's usage comes
// last from an OpenAI-compatible provider, so a client that hung up just before
// the end used to have the whole reply for nothing, however often it did it.
// ---------------------------------------------------------------------------

const { config, recordAiUsage } = vi.hoisted(() => ({
  config: { provider: "openai-compatible" },
  recordAiUsage: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../sharedRuntimeState", () => ({
  getRuntimeCache: vi.fn(() => Promise.resolve()),
  setRuntimeCache: vi.fn(() => Promise.resolve()),
}));

vi.mock("./config", () => ({
  getTextAiConfig: () => ({
    provider: config.provider,
    openAiCompatibleProfile: "xai",
    openAiCompatibleApiKey: "test-key",
    openAiCompatibleBaseUrl: "https://api.example.test/v1",
    openAiCompatibleSupportsReasoningEffort: true,
    anthropicApiKey: "test-key",
    reasoningEffort: "none",
  }),
  resolveTextAiModel: () => "test-model",
  configuredTextProviderHasApiKey: () => true,
}));

vi.mock("../../services/aiUsageService", () => ({ recordAiUsage }));

import {
  __resetCircuitBreakerForTests,
  CircuitBreakerOpenError,
  textBreakerFor,
} from "../circuitBreaker";
import { AiCallTimeoutError, AiConfigurationError } from "../errors";
import {
  __resetTextAiProviderForTests,
  generateText,
  getTextAiProvider,
  streamText,
  type TextAiRequest,
} from "./index";

// 30 bytes of prompt, so 10 tokens at three bytes each.
const request: TextAiRequest = {
  label: "unit",
  systemInstruction: "You are a coach",
  messages: [{ role: "user", content: "How was my week?".slice(0, 15) }],
  modelRole: "reasoning",
  userId: "user-1",
  feature: "chat_stream",
};
const PROMPT_TOKENS = 10;

const TEXT_CHUNK = `data: ${JSON.stringify({ choices: [{ delta: { content: "Solid " } }] })}\n\n`;
const USAGE_CHUNK = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 900, completion_tokens: 75 } })}\n\n`;

/** An SSE response that sends `frames`, then stays open until its request is aborted unless `end` is set. */
function sseResponse(
  frames: string[],
  signal: AbortSignal | null | undefined,
  end = false,
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      if (end) controller.close();
      else
        signal?.addEventListener("abort", () => {
          controller.error(new DOMException("Aborted", "AbortError"));
        });
    },
  });
  return new Response(body, { status: 200 });
}

function providerSends(frames: string[], { end = false } = {}) {
  vi.mocked(fetch).mockImplementation((_url, init) =>
    Promise.resolve(sseResponse(frames, init?.signal, end)),
  );
}

/** Read `streamText` until `onChunk`, called for each piece, says "stop"; what it threw, if anything. */
async function read(overrides: Partial<TextAiRequest>, onChunk: () => unknown): Promise<unknown> {
  try {
    for await (const _text of streamText({ ...request, ...overrides })) {
      if (onChunk() === "stop") break;
    }
  } catch (error) {
    return error;
  }
  return null;
}

/** What was recorded, as [model, input tokens, output tokens] per call. */
function recorded() {
  return (recordAiUsage.mock.calls as unknown as [string, string, string, number, number][]).map(
    ([, model, , input, output]) => [model, input, output],
  );
}

describe("a call cut off before its usage arrived is still billed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.provider = "openai-compatible";
    vi.stubGlobal("fetch", vi.fn());
    __resetCircuitBreakerForTests();
    __resetTextAiProviderForTests();
  });

  afterEach(() => vi.unstubAllGlobals());

  it("bills a stream the client left part-way for its prompt and the text it got", async () => {
    providerSends([TEXT_CHUNK, TEXT_CHUNK]);
    const controller = new AbortController();
    let chunks = 0;

    await read({ signal: controller.signal }, () => {
      if (++chunks === 2) controller.abort();
    });

    // "Solid Solid " is 12 bytes: 4 tokens.
    expect(recorded()).toEqual([["test-model", PROMPT_TOKENS, 4]]);
  });

  it("bills a stream the client left before its first word", async () => {
    providerSends([]);
    const controller = new AbortController();
    const reading = read({ signal: controller.signal }, () => undefined);
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalled();
    });
    controller.abort();
    await reading;

    expect(recorded()).toEqual([["test-model", PROMPT_TOKENS, 0]]);
  });

  it("bills a stream its own reader gave up on, as the output check does", async () => {
    providerSends([TEXT_CHUNK, TEXT_CHUNK]);

    await read({}, () => "stop");

    expect(recorded()).toEqual([["test-model", PROMPT_TOKENS, 2]]);
  });

  it("bills a stream that broke part-way without reporting usage", async () => {
    providerSends([
      TEXT_CHUNK,
      `data: ${JSON.stringify({ error: { message: "overloaded" } })}\n\n`,
    ]);

    expect(await read({}, () => undefined)).toBeInstanceOf(Error);

    expect(recorded()).toEqual([["test-model", PROMPT_TOKENS, 2]]);
  });

  it("uses the provider's own figures for a stream read to its end", async () => {
    providerSends([TEXT_CHUNK, USAGE_CHUNK, "data: [DONE]\n\n"], { end: true });

    await read({}, () => undefined);

    expect(recorded()).toEqual([["test-model", 900, 75]]);
  });

  it("bills a finished stream whose provider never reports usage", async () => {
    providerSends([TEXT_CHUNK, "data: [DONE]\n\n"], { end: true });

    await read({}, () => undefined);

    expect(recorded()).toEqual([["test-model", PROMPT_TOKENS, 2]]);
  });

  it("counts the text that arrived when only the prompt was reported", async () => {
    config.provider = "anthropic";
    const event = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
    providerSends([
      event({ type: "message_start", message: { usage: { input_tokens: 900, output_tokens: 1 } } }),
      event({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "a".repeat(300) },
      }),
    ]);
    const controller = new AbortController();

    await read({ signal: controller.signal }, () => {
      controller.abort();
    });

    expect(recorded()).toEqual([["test-model", 900, 100]]);
  });

  it("weighs text by its bytes, so a denser script is not under-counted", async () => {
    providerSends([TEXT_CHUNK]);

    // Six characters, eighteen bytes.
    await read(
      { systemInstruction: undefined, messages: [{ role: "user", content: "今週の練習は" }] },
      () => "stop",
    );

    expect(recorded()).toEqual([["test-model", 6, 2]]);
  });

  it("bills nothing for a stream the provider refused", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response("overloaded", { status: 503 }));

    expect(await read({}, () => undefined)).toBeInstanceOf(Error);

    expect(recorded()).toEqual([]);
  });

  it("bills nothing for a stream cancelled before it was sent", async () => {
    vi.mocked(fetch).mockRejectedValue(new DOMException("Aborted", "AbortError"));

    await read({ signal: AbortSignal.abort() }, () => undefined);

    expect(recorded()).toEqual([]);
  });

  it("bills nothing while the breaker is open", async () => {
    for (let i = 0; i < 5; i++) textBreakerFor("openai-compatible").recordFailure(new Error("503"));

    expect(await read({}, () => undefined)).toBeInstanceOf(CircuitBreakerOpenError);

    expect(recorded()).toEqual([]);
  });
});

describe("a whole reply that never came back is still billed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.provider = "openai-compatible";
    __resetCircuitBreakerForTests();
    __resetTextAiProviderForTests();
  });

  afterEach(() => vi.restoreAllMocks());

  const providerFails = (error: Error) =>
    vi.spyOn(getTextAiProvider(), "generateText").mockRejectedValue(error);

  it("bills the prompt of a call that timed out", async () => {
    providerFails(new AiCallTimeoutError(90_000, "unit"));

    await expect(generateText(request)).rejects.toThrow("AI call timed out after 90000ms (unit)");

    expect(recorded()).toEqual([["test-model", PROMPT_TOKENS, 0]]);
  });

  it("bills the prompt of a call its caller cancelled in flight", async () => {
    const controller = new AbortController();
    vi.spyOn(getTextAiProvider(), "generateText").mockImplementation(() => {
      controller.abort();
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    });

    await expect(generateText({ ...request, signal: controller.signal })).rejects.toThrow(
      "Aborted",
    );

    expect(recorded()).toEqual([["test-model", PROMPT_TOKENS, 0]]);
  });

  it("estimates a reply whose provider reported no usage", async () => {
    vi.spyOn(getTextAiProvider(), "generateText").mockResolvedValue({
      text: "Solid week.",
      model: "answering-model",
    });

    await generateText(request);

    expect(recorded()).toEqual([["answering-model", PROMPT_TOKENS, 4]]);
  });

  it.each([
    ["the provider refused", new Error("HTTP 429: rate limit")],
    ["no key is configured for", new AiConfigurationError("no key")],
    ["the breaker stopped", new CircuitBreakerOpenError()],
  ])("bills nothing for a call %s", async (_why, error) => {
    providerFails(error);

    await expect(generateText(request)).rejects.toThrow(error.message);

    expect(recorded()).toEqual([]);
  });
});
