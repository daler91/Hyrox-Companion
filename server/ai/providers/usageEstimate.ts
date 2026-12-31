import type {
  ResolvedTextAiRequest,
  TextAiConversationMessage,
  TextAiStreamChunk,
  TextAiUsage,
} from "./types";

/**
 * Token usage for a call whose provider never reported any.
 *
 * Both budget caps are sums of what gets recorded, so a call that records
 * nothing costs nothing as far as they can tell. OpenAI-compatible providers
 * send a stream's usage in its last chunk only, so a reply cut off before then
 * used to go unrecorded however much of it had been generated and billed.
 *
 * UTF-8 bytes over three. English runs nearer four characters to a token, but
 * digits, punctuation and other scripts run denser, so this leans high: the
 * right side to miss on for a spending cap, and it covers part of what can't
 * be seen from here, the model's hidden reasoning.
 */
const BYTES_PER_TOKEN = 3;

function byteLength(text: string | undefined): number {
  return text ? Buffer.byteLength(text, "utf8") : 0;
}

function toTokens(bytes: number): number {
  return Math.ceil(bytes / BYTES_PER_TOKEN);
}

function messageBytes(message: TextAiConversationMessage): number {
  const calls =
    message.role === "assistant" && message.toolCalls?.length
      ? JSON.stringify(message.toolCalls)
      : "";
  return byteLength(message.content) + byteLength(calls);
}

/** The prompt as the provider was sent it: the instructions, every turn and the declared tools. */
function promptBytes(request: ResolvedTextAiRequest): number {
  const turns = request.messages.reduce((total, message) => total + messageBytes(message), 0);
  const tools = request.tools?.length ? JSON.stringify(request.tools) : "";
  return byteLength(request.systemInstruction) + turns + byteLength(tools);
}

/** What one stream chunk carried: its text, and the arguments of any calls that completed in it. */
export function chunkBytes(chunk: TextAiStreamChunk): number {
  const calls = chunk.toolCalls?.length ? JSON.stringify(chunk.toolCalls) : "";
  return byteLength(chunk.text) + byteLength(calls);
}

/** The usage of a call that produced `output`: its text, or how many bytes of it arrived. */
export function estimateUsage(
  request: ResolvedTextAiRequest,
  output: string | number,
): TextAiUsage {
  const outputBytes = typeof output === "number" ? output : byteLength(output);
  return { inputTokens: toTokens(promptBytes(request)), outputTokens: toTokens(outputBytes) };
}

/** How a streamed call ended, as far as billing it goes. */
interface StreamOutcome {
  /** The stream ran to its end, so the usage it reported is the total. */
  readonly finished: boolean;
  /** The last usage the provider reported, if any. */
  readonly reported: TextAiUsage | undefined;
  readonly outputBytes: number;
}

/**
 * What to record for a streamed call the provider worked on.
 *
 * A stream cut short may have reported part of its usage: Anthropic sends the
 * prompt's tokens first with an output count of one, then the real count at
 * the end. The prompt figure is right by then; the output is whichever is
 * larger, that count or what the text that arrived comes to.
 */
export function streamUsage(
  request: ResolvedTextAiRequest,
  { finished, reported, outputBytes }: StreamOutcome,
): TextAiUsage {
  if (finished && reported) return reported;
  const estimate = estimateUsage(request, outputBytes);
  if (!reported) return estimate;
  return {
    inputTokens: reported.inputTokens || estimate.inputTokens,
    outputTokens: Math.max(reported.outputTokens, estimate.outputTokens),
  };
}
