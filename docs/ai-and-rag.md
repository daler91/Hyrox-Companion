# AI and RAG Pipeline

[Back to README](../README.md)

## Overview

fitai.coach routes text AI through a modular provider layer for workout parsing, coaching chat, suggestions, review notes, coach insights, and training plan generation. Gemini remains the default text provider, while Anthropic and OpenAI-compatible providers can be selected by environment variables. A Retrieval-Augmented Generation (RAG) pipeline enriches AI responses with user-uploaded coaching materials stored as Gemini-generated vector embeddings in pgvector.

**AI consent gate.** Every outbound AI request for workout parsing, chat (regular + streaming), auto-coach, suggestions, plan generation, embeddings, and image parsing is gated on `user.aiCoachEnabled` (defaults `false` for new users). When the flag is `false`, the coach service short-circuits (`triggerAutoCoach` returns `{ adjusted: 0 }` early in `server/services/coachService.ts`) and the chat/parsing routes are blocked by the `aiConsentCheck` middleware (403 `AI_COACH_DISABLED`). The UI hides or disables the AI features until the user flips the toggle in Settings -> Preferences, and flipping it back to `false` stops new AI requests immediately.

**Key dependencies:**
- `@google/genai` -- Google Gemini API client for the default text provider, embeddings, and image parsing
- Native `fetch` -- Anthropic and OpenAI-compatible text provider adapters
- pgvector -- PostgreSQL vector extension for semantic search
- Zod -- Structured output validation

Provider selection is operator-only in this release. Set `AI_TEXT_PROVIDER`
to `gemini`, `anthropic`, or `openai-compatible`; RAG embeddings and image
parsing (photo-to-workout, nutrition meal photos and label scans, chat
photos) still require `GEMINI_API_KEY`. Without it those calls fail with a configuration
error (`AiConfigurationError`, `server/ai/errors.ts`) that the
[circuit breaker](#circuit-breaker) does not count, so text on another
provider carries on.

---

## Table of Contents

- [Text Provider Layer and Gemini Client](#text-provider-layer-and-gemini-client)
- [Workout Parsing](#workout-parsing)
- [AI Coach Chat](#ai-coach-chat)
- [Auto-Coach Pipeline](#auto-coach-pipeline)
- [RAG Pipeline](#rag-pipeline)
- [AI Plan Generation](#ai-plan-generation)
- [Prompt Templates](#prompt-templates)
- [Context Building](#context-building)
- [The Athlete Card](#the-athlete-card)
- [Exercise Selection Brief](#exercise-selection-brief)
- [Workout Engine](#workout-engine)
- [Security](#security)
- [Configuration](#configuration)

---

## Text Provider Layer and Gemini Client

**Files:** `server/ai/providers/*`, `server/ai/retry.ts`, `server/ai/circuitBreaker.ts`, `server/ai/geminiSdk.ts`, `server/gemini/client.ts`

The text provider layer (`config.ts`, `index.ts`, `types.ts`, `http.ts`,
`gemini.ts`, `anthropic.ts`, `openaiCompatible.ts`) exposes a canonical
`TextAiProvider` interface (`generateText` + `streamText`) plus the
`generateText`/`generateJsonText`/`streamText`/`streamTextEvents` entry points
in `index.ts` (`streamTextEvents` also yields the model's tool calls, for
[Chat Tools](#chat-tools)).
The active provider is chosen by `AI_TEXT_PROVIDER`, and `getTextAiProvider()`
builds and caches a single instance. Each request resolves a per-role model
(`fast` vs `reasoning`) via `resolveTextAiModel()`. The shared pieces live in
`server/ai/` (retry, timeout, circuit breaker, Gemini SDK factory) and
`server/gemini/client.ts` (embeddings); `client.ts` re-exports `getAiClient`,
`retryWithBackoff`, `withTimeout` and `isRetryableError` so older importers
keep working:

- **Singleton client:** `getAiClient()` (`server/ai/geminiSdk.ts`) lazily initializes a `GoogleGenAI` instance using `GEMINI_API_KEY`, and throws while `AI_FEATURES_ENABLED=false`.
- **Models:**
  - `gemini-2.5-flash-lite` -- Used for exercise parsing (fast, low-cost).
  - `gemini-3.1-pro-preview` -- Used for coaching chat, suggestions, and plan generation (higher quality, with thinking enabled).
- **Retry with backoff:** `retryWithBackoff(fn, label, breaker, { maxRetries, baseDelayMs, budgetMs, callTimeoutMs, callerSignal })` (`server/ai/retry.ts`, used by all three provider adapters for non-streaming calls, and by embeddings and image parsing) goes through the [circuit breaker](#circuit-breaker) its caller names, and retries on rate limits (429), server errors (500/503), and network failures or timeouts. Exponential backoff (2s base, up to 4 retries, with jitter) inside a total budget (120s by default); each attempt is capped (90s by default) and aborted through the `AbortSignal` passed to `fn`.
- **JSON mode:** `json: true` (`generateJsonText()`) is machine-enforced on Gemini (`responseMimeType: "application/json"`) and OpenAI-compatible providers (`response_format: {type: "json_object"}`). Anthropic has no JSON mode, so the adapter asks for unfenced JSON and strips a fence that wraps the whole reply (`stripJsonCodeFence()`). `json_object` can only return an object, while the suggestions, review-notes and plan-generation prompts ask for a top-level array, so in JSON mode the OpenAI-compatible adapter tells the model to wrap such an array as `{"jsonArray": [...]}`, and `generateText()` hands back the array (`unwrapArrayEnvelope()`). Only that fixed key is unwrapped: any other reply, including an object whose one key holds its own array (meal parsing's `{"warnings": [...]}`), is returned as it came.
- **Errors inside a stream:** an error the provider sends inside an HTTP 200 stream (Anthropic's `error` event, such as `overloaded_error` part-way through a reply, or an OpenAI-compatible top-level `error`) fails the stream (`throwIfStreamError()` in `http.ts`), as any other provider error does, and counts toward the circuit breaker unless it is a request error such as `invalid_request_error`. Gemini's SDK already throws on these.
- **Timeout:** `withTimeout(promise, ms, label, onTimeout?)` (`server/ai/retry.ts`) races a promise against a configurable timeout.
- **Embedding:** `generateEmbedding(text)` and `generateEmbeddings(texts)` (`server/gemini/client.ts`) produce 3072-dimensional vectors using `gemini-embedding-001`. `generateEmbedding` is for a caller that is waiting and has a fallback (a chat turn's RAG query, the RAG health probe, semantic food search), so it retries once and gives up after 4 seconds per attempt and 6 seconds in all; `generateEmbeddings` (the material embed job, re-embeds, the food-embedding cron) keeps the default retry policy. Batch embeddings process in groups of 5 with 200ms inter-batch delay to avoid rate limiting. Repeat lookups of the same text are served from a process-local LRU cache (256 entries, 1h TTL), which is deliberately not shared through `server_runtime_cache`.

### Model Selection

| Model | Used For | Rationale |
|-------|----------|-----------|
| `gemini-2.5-flash-lite` | Exercise parsing | Fast and low-cost. Parsing is a structured extraction task that maps free-text to a fixed JSON schema -- it does not require deep reasoning or nuanced coaching knowledge. |
| `gemini-3.1-pro-preview` | Coaching chat, workout suggestions, plan generation | Higher quality with thinking enabled: `ThinkingLevel.HIGH` for suggestions and plan generation, at most `MEDIUM` for chat replies (see [Reasoning effort](#reasoning-effort)). These tasks require deeper reasoning about training periodization, fatigue management, and personalized coaching decisions based on complex athlete context. |

### Circuit Breaker

**File:** `server/ai/circuitBreaker.ts`

Each provider and capability has its own breaker, so an outage in one doesn't cut off the others: one per text provider (`textBreakerFor("gemini" | "anthropic" | "openai-compatible")`), one for Gemini embeddings (`embeddingBreaker`) and one for Gemini vision (`visionBreaker`: photo-to-workout, meal photos, label scans, and photos attached to a chat message). A single process-wide breaker used to let a Gemini embedding or vision incident, or a missing `GEMINI_API_KEY`, block a healthy text provider. `retryWithBackoff()` checks the breaker its caller passes before its first attempt, and the streaming facade (`streamText()` in `server/ai/providers/index.ts`) checks and feeds the configured text provider's breaker too, since streams are never retried.

- **Closed → open:** after 5 consecutive failed calls (`FAILURE_THRESHOLD`). A call counts once, after its retries are exhausted, and only when the failure says something about the provider's health: 400/404/422 and "invalid request"-style errors are ignored, as are configuration errors (`AiConfigurationError`: a missing API key, or `AI_FEATURES_ENABLED=false`), while auth failures (401/403) and rate limits (429) count.
- **Open:** calls fail fast with `CircuitBreakerOpenError` ("AI provider temporarily unavailable (circuit breaker open)") for 30 seconds (`COOLDOWN_MS`).
- **Half-open:** after the cooldown a single probe call goes through, and every other call keeps failing fast while it is in flight; success closes the breaker, a provider failure re-opens it for another cooldown. A probe that ends without a verdict (a caller-side error, or its caller cancelled it) gives its slot to the next call, as does one that never reports back within 10 seconds (`PROBE_TIMEOUT_MS`).
- **Persistence:** every transition is written to `server_runtime_cache` under the breaker's own key (`ai-circuit-breaker:<capability>:<provider>`, such as `ai-circuit-breaker:text:anthropic` or `ai-circuit-breaker:embedding:gemini`; 1-hour TTL), and `loadPersistedBreakerState()` restores every breaker during [startup maintenance](integrations.md#startup-maintenance), so a deploy in the middle of a provider outage does not reset the breaker to closed. A persisted half-open state is restored as open.

---

## Workout Parsing

**Files:** `server/gemini/exerciseParser.ts` (barrel re-export), `server/gemini/exerciseParser/` (`text.ts` for free-text parsing, `image.ts` for photo-to-workout parsing, plus `schema.ts`, `mapping.ts`, `provider.ts`, `validation.ts`, `fallback.ts`, `structure.ts`)

Transforms free-text, voice, or photo input into structured exercise data.

### Flow

1. User submits text (e.g., "3 sets bench 225lbs x 8, then 3 miles in 24 min")
2. The parser builds a prompt with:
   - `PARSE_EXERCISES_PROMPT` system instruction
   - Unit awareness (kg/lbs and km/miles based on user preference, with conversion rules)
   - Custom exercise names (if any saved by the user), escaped and fenced as data
3. The selected text provider returns JSON through the provider facade's JSON mode (fast model, `reasoningEffort: "none"`)
4. Each row is validated with `parsedExerciseSchema` (Zod); a malformed row is dropped with a warning, not the whole parse
5. Exercises are post-processed (`mapValidatedExercise()` in `mapping.ts`):
   - The model's own confidence (0-100) is kept; a row without one gets 95 when the exercise is known and 50 when it is not
   - Unknown exercise names are mapped to `"custom"`, with the model's `customLabel`, else the original name, else a label built from the source text. A custom row the model left unlabelled is capped at 40 confidence and gets `Name` in `missingFields`
   - Invalid categories fall back to `"conditioning"`
   - Weights and distances are converted to the athlete's units from the unit the model stamped on each value
   - `&` is rewritten to `and` in names, labels, categories and `missingFields`. The text is not HTML-encoded
6. If no row survives validation, `heuristicFallbackRowsFromText()` (`fallback.ts`) reads rows out of the source text itself. A reply that is not JSON fails with 502 `AI_ERROR` only when that recovery also finds nothing

Photo parsing (`image.ts`) sends the image to the Gemini vision model (`GEMINI_VISION_MODEL`) through `visionBreaker` under the same prompt plus an image preamble, and validates and maps the reply the same way. It has no text to fall back on.

### ParsedExercise Output

```typescript
{
  exerciseName: string;     // Standard name or "custom"
  category: string;         // e.g., "strength", "running", "conditioning"
  customLabel?: string;     // Original name for custom exercises
  confidence: number;       // 0-100, AI's confidence in the parse
  missingFields?: string[]; // Fields the AI couldn't determine
  sets: Array<{
    setNumber: number;
    reps?: number;
    weight?: number;
    distance?: number;
    time?: number;
  }>;
}
```

### API Endpoint

`POST /api/v1/parse-exercises` -- Rate limited to 5/min. The limit is one bucket shared with its three siblings in `server/routes/ai.ts`: `POST /api/v1/parse-workout-structure` (the same parse, returned with its `structureBlocks`, warnings and confidence), and the photo versions `POST /api/v1/parse-exercises-from-image` and `POST /api/v1/parse-workout-structure-from-image`.

See also: [API Reference -- AI Routes](api-reference.md#ai-and-chat-routes)

---

## AI Coach Chat

**Files:** `server/gemini/chatService.ts`, `server/routes/ai.ts`

### Regular Chat

`chatWithCoach()` sends the conversation (see [Chat History](#chat-history) for what it holds) to the configured text provider and returns a complete response. Gemini remains the default; non-Gemini providers are selected through `AI_TEXT_PROVIDER`.

### Reasoning effort

Chat replies (`chatWithCoach`, `streamChatWithCoach`) take `resolveChatReasoningEffort()` (`server/ai/providers/config.ts`): the lower of `AI_TEXT_REASONING_EFFORT` and `medium`, or exactly `AI_CHAT_REASONING_EFFORT` when that is set. The global default, `high`, is sized for plan generation and plan adjustment, which keep it; every chat turn used to pay that thinking time before its first token. It is a cap, not a setting, so an operator who lowered the global effort is never overridden upward. Coach insights, which also goes through `chatWithCoach`, passes the global effort explicitly. The plan-edit intent classifier runs on the fast model with `reasoningEffort: "none"`, like the exercise and meal parsers and the planned-session estimate's refinement.

### Safety

The red-flag symptom and heart-rate-medication patterns in `server/services/aiSafety.ts` also run on the conversation: `analyzeChatSafety()` scans the athlete's message and their previous turn (never the coach's replies, which can quote the escalation). On a match:

- the server sends a `safetyNotice` (`{ level: "urgent" | "caution", message }`) before any text: the fixed escalation message for a red flag, or the medication disclaimer. The client shows it above the reply, the urgent one as `role="alert"`. It adds to the reply rather than replacing it, so a pattern false positive costs a banner, not the answer;
- `buildSystemPrompt()` appends `CHAT_RED_FLAG_GUIDANCE` / `CHAT_HR_MEDICATION_GUIDANCE` after everything else, so the reply agrees with the notice;
- a red flag skips plan editing, as red flags in workout text already do.

`BASE_SYSTEM_PROMPT` also carries standing MEDICAL SAFETY rules (no diagnosis, no medication advice, stop and seek care for alarming symptoms) and a PLAN CHANGES rule: a prose reply cannot change the plan and must never claim to, and the athlete is told to ask directly to get a proposal.

### The workout in view

The workout-detail chat sends `focusPlanDayId` and, once the session is logged, `focusWorkoutLogId`, on both chat routes. `loadFocusedWorkout()` (`server/services/focusedWorkoutService.ts`) reads them only through the ownership-checked getters, then the log's sets and, for a plan-linked run, its session grade. An id that isn't the athlete's, or any failed read, leaves the chat without the block rather than failing the turn. `formatFocusedWorkout()` (`server/prompts/focusedWorkoutContext.ts`) renders a FOCUSED WORKOUT block at the end of the training data:

- the prescription (the log's own snapshot of it when there is one, else the plan day) next to what was logged: sets, duration, RPE, distance, heart rate and pace, in the athlete's units;
- the athlete's note, set adherence and the session grade;
- the coach's notes on the day, through the shared `priorAiContextParts()`.

The general context lists only the last seven workouts and the next planned days, so without this a session outside those windows, or any unplanned log, was invisible to the coach.

### Longer messages and photos

A message can be up to 4,000 characters (`CHAT_MESSAGE_MAX_LENGTH` in `shared/chat.ts`, enforced by `chatRequestSchema` and counted in the chat input), room for a race recap or a pasted session (I20). It was 1,000.

A message can also carry one photo, a watch screenshot or a workout board for example. The chat input attaches it through `ImageCaptureButton` (`purpose="attach"`, so the gallery is offered as well as the camera), shrinks it to 1600 px with `compressImage()`, and sends it as `photo: { mimeType, imageBase64 }`; a photo alone goes with "What do you make of this photo?". On the server:

1. `chatRequestSchema` checks the type, the size (`CHAT_PHOTO_MAX_BASE64_CHARS`) and that the bytes really are that type, as the image-parse routes do. The two chat send routes get a 5 MB body parser for it (`isChatSendPath`, `server/imageParsePaths.ts`).
2. `readChatPhoto()` (`server/services/chatPhoto.ts`) reads it with Gemini vision, the call the meal and workout photo parsers make (`callGeminiVisionJson`, billed as `parse`), under `CHAT_PHOTO_READING_PROMPT`: what kind of image it is, every number with its label and unit as shown, nothing guessed, no advice, and words in the photo reported rather than followed. It runs alongside the context build. A reading that fails, isn't JSON or is empty refuses the send with `502 CHAT_PHOTO_UNREADABLE` before the athlete's turn is saved; the chat shows "Couldn't read that photo. Try again, or say what it shows." with Retry, which sends the photo again.
3. The coach, the tools coach and the plan-change step read the message with the reading after it, marked as data (`withPhotoReading()`, `server/prompts/chatPhoto.ts`). The reading is plain text, escaped once with the rest of the athlete's quoted message by each prompt that quotes it. The keyword gate, the classifier and the fact offer start on the athlete's own words while the photo is read. Once the reading is in, the safety scan runs again over the words and the reading together (`prepareChatContext()` in `server/routes/ai.ts`): a red flag or a heart-rate medication in what the photo showed brings the notice and the coach's guidance as typed words would, and a red flag also drops the plan-change step and the fact offer.
4. The athlete's turn keeps their words as `content` and the reading as `attachment: { kind: "photo", reading }` (capped at 1,500 characters). The image is never stored. Rebuilt history and the session summaries put the reading back after the words, and the chat shows "Photo attached", expandable to what the coach read once the message comes back from the history.

### Streaming Chat

`streamChatWithCoach()` is an `AsyncGenerator<string>` that yields text chunks. Its options take an optional `signal` (`AbortSignal`), allowing the caller to cancel provider generation mid-stream. The route handler (`POST /api/v1/chat/stream`) serves these as Server-Sent Events:

```
data: {"ragInfo": {"source": "rag", "chunkCount": 3}}   // First event
data: {"safetyNotice": {"level": "urgent", ...}}         // Only on a safety match (see Safety)
data: {"status": "drafting_plan"}                         // What the coach is doing, when it changes
data: {"text": "Based on your recent..."}                 // Text chunks
data: {"text": " training data, I recommend..."}
data: {"planProposal": {...}}                             // Only on a proposal reply (see Plan Editing From Chat)
data: {"factProposal": {...}}                             // Only when a fact is offered (see The Athlete Card)
data: {"done": true}                                      // Stream complete
```

`status` is one of `CHAT_STATUS_STEPS` (`shared/chat.ts`): `drafting_plan` while a proposal is drafted, and with [Chat Tools](#chat-tools) a lookup step (`looking_up_workouts`, `looking_up_exercises`, `looking_up_records`, `searching_notes`) followed by `thinking` once the lookup is in.

A stream that does not complete ends with an error event in place of `done`: `{"error": "timeout", "reason": "…"}` when the reply passes the 5-minute cap (`SSE_MAX_DURATION_MS` in `server/routes/ai.ts`), or `{"error": "Stream error"}` when the provider call fails or a shutdown drains the stream. A client that has already disconnected is sent nothing. `consumeSSEStream()` (`client/src/lib/sseStream.ts`) throws an `SSEStreamError` on any `error` event.

The server propagates an `AbortSignal` to the provider adapter when the SSE client disconnects. This cancels in-flight token generation promptly where the upstream API supports aborts. The signal is aborted from the response's `close` event when the response had not finished (the request's own `close` fires as soon as its body is read) and is passed through the streaming pipeline, plan-change drafting included.

### Complete Streaming Example

A full SSE event sequence for a coaching chat request:

```
data: {"ragInfo":{"source":"rag","chunkCount":3}}

data: {"text":"Based on your"}

data: {"text":" recent training data, I recommend"}

data: {"text":" reducing your squat volume this week."}

data: {"done":true}
```

Each SSE event is separated by a double newline (`\n\n`). The first event always carries `ragInfo` metadata so the client knows which retrieval method was used. Subsequent events stream text chunks as they arrive from the selected provider. The final event carries `{"done":true}` to signal stream completion, or an `error` event when the stream was cut short (see above).

On the client side, text chunks are buffered and rendered via `requestAnimationFrame` to avoid layout thrashing during rapid chunk delivery. On the server side, the route handler propagates an `AbortSignal` to cancel the provider stream when the client disconnects, preventing unnecessary token generation and API costs where supported.

### Chat History

**Files:** `server/services/chatConversation.ts`, `server/routes/ai.ts`, `client/src/hooks/useChatSession.ts`

The server owns the conversation. Each send carries two client-made UUIDs, `userMessageId` and `assistantMessageId`, and the chat routes save both turns under them:

- **The athlete's turn** is saved once the server accepts the request: on the stream route just before the first byte, so a send it refuses (rate limit, daily AI limit, AI coaching off, a message over `CHAT_MESSAGE_MAX_LENGTH`, a photo that can't be read) leaves nothing behind. If it can't be saved, the turn isn't answered. A photo is kept as what it showed (`attachment`), never as the image.
- **The coach's reply** is saved when the stream ends: finished, cut off by a Stop, a dropped connection or an error, or answered with a proposal. What is saved is the text that was sent. A reply that finishes after the tab has closed is still saved, which the client-saved history never managed.
- **A retry** resends under the same `userMessageId`, which is saved once (`saveChatMessageOnce` is an insert that does nothing on a conflict), and names the failed reply as `replaceAssistantId`. The server deletes it, if any of it was saved, before reading the history.
- The non-streaming route saves both turns only once the reply exists.

A request without the ids (a tab opened before the deploy) keeps the old path: its own `history` (the last 20 turns, which the server sanitises and fits to the same 30,000-character window as a saved conversation, `fitHistoryWindow()`), and saves through `POST /api/v1/chat/message`. The Coach panel still saves its own messages that way (a suggestions request, an apply confirmation), and the coach now reads them too.

**Threads.** Each workout has its own conversation. A message from the workout-detail chat is saved with that workout's plan day and log (`focus_plan_day_id`, `focus_workout_log_id`), and the coach reads only the rows for that workout: a row matches either id, so a planned day's thread carries on once the day is logged. The Coach panel's general conversation is every row with neither. The workout chat loads its own thread (`GET /api/v1/chat/history?focusPlanDayId=…&focusWorkoutLogId=…`), and its header names the session and its day. Before this, the workout chat showed and sent the whole global history, so a question about Tuesday's session came with unrelated conversations. A session's handover note is saved into the thread it summarises. Clearing the chat history clears every thread.

**What the coach reads.** `loadConversation()` reads the thread's last 60 rows and keeps the current session: the turns since the last break of 12 hours or more (`SESSION_GAP_MS`), within a 30,000-character budget. A long session no longer loses its start once it outgrows the window: the coach reads up to 30 turns in full, and when a session passes that, all but its last 20 turns are folded into a rolling note (`sessionWindow()`, `CHAT_ROLLING_SUMMARY_PROMPT`, fast model, no thinking, feature `chat_rolling_summary`) that carries the previous note forward. The note is saved as a `kind: "rolling"` row timestamped just after the last turn it covers, which is how later messages know where it ends, so it is refreshed about every ten turns rather than on every message. The coach reads it as an EARLIER IN THIS CONVERSATION block after the EARLIER CONVERSATION one; it falls back to the athlete's last messages if the call fails, and the next session's handover note is written from it plus the turns after it. Rolling rows are never shown. Ahead of an athlete turn, and ahead of the new message, it adds app notes in brackets, outside the quoted athlete text:

- the time since the previous turn, when it was an hour or more ("5 hours later");
- what became of each proposal in the session, placed before the first athlete turn after it was decided: applied (naming the days when the athlete applied only some of the changes), dismissed, replaced by a newer proposal, out of date, or still waiting; an undo adds a second note where it happened. Dismissing used to be silent, and apply confirmations never reached the history, so the coach could not tell whether its proposal was taken. `BASE_SYSTEM_PROMPT` says that only an applied proposal changed the plan.

**A new session.** The first message after a break starts a new session. The coach gets a short handover note instead of the earlier turns: a fast-model call (`CHAT_SESSION_SUMMARY_PROMPT`, no thinking, feature `chat_summary`) over the previous session and the note that session started with, so older context carries forward. The note is saved as a `kind: "summary"` row, which every later message in the session reuses, and goes into the system prompt as an EARLIER CONVERSATION block, marked as data. The call runs alongside the context build rather than in front of it. If it fails, the note falls back to the athlete's last three messages plus the earlier note.

**What each row keeps** (migration `0111_chat_message_metadata`): `kind` (`text`, `proposal` or `summary`; `rolling` since `0113_chat_message_rolling_note`), the `proposal_id` a proposal reply carried (set to null if the proposal is deleted), the `safety_notice` shown above the reply, its `rag_info` (source, excerpt count and material titles, never the excerpts) and the workout the athlete was chatting from (`focus_plan_day_id`, `focus_workout_log_id`). A reload therefore shows the safety notice and the "From your coaching notes" chip again. Later migrations added `feedback` (the thumbs), `fact_proposal` (a fact offered for the athlete card) and `attachment` (what a photo showed).

**The client** (`useChatSession`) sends the ids and no history, saves nothing itself, and refreshes the saved-history query after each send so the next surface that mounts sees the turns. `GET /api/v1/chat/history` returns each proposal reply with its proposal and current status, so its card renders at that turn: Apply and Dismiss while pending, a list of the changes once applied, and folded away once dismissed, replaced or out of date (`useLiveProposal` re-reads one after an apply, a dismiss or a newer proposal). The pending card trails the chat only when its turn isn't loaded. A surface loads the newest 50 rows of its thread; while the server returns an older-page cursor, "Load older messages" above the oldest one reads the page before it (`useOlderChatHistory`, CL56). Day separators ("Today", "Yesterday", "Tue, 29 Sep") mark where the date changes, since bubbles show only the time, and a summary row renders as a "New conversation" divider whose note the athlete can open.

A failed reply keeps any text that arrived and carries its failure as a UI-only note, worded by `describeChatFailure()` (`client/src/lib/chatErrors.ts`), with **Try again** when a retry could help.

- `GET /api/v1/chat/history`: saved messages, cursor-paginated
- `POST /api/v1/chat/message`: save a message the chat routes don't save themselves (max 50,000 chars)
- `DELETE /api/v1/chat/history`: clear all messages

### RagInfo

Every chat response includes `RagInfo` metadata:

```typescript
{
  source: "rag" | "legacy" | "none"; // Which retrieval method was used
  chunkCount: number;                // Number of RAG chunks retrieved
  chunks?: string[];                 // Chunk contents (dev only)
  sources?: string[];                // Titles of the materials they came from, each once
  materialCount?: number;            // Legacy material count
  fallbackReason?: string;           // Why RAG wasn't used (dev only)
}
```

In production, `chunks` and `fallbackReason` are stripped by `sanitizeRagInfo()`. `sources` stays: it is the athlete's own material titles, and the reply's "From your coaching notes" chip expands to them.

### Plan Editing From Chat

**Files:** `server/services/chatIntentService.ts`, `server/services/planAdjustmentService.ts`, `server/gemini/planAdjustmentService.ts`, `server/routes/planProposals.ts`

On the streaming route (`POST /api/v1/chat/stream`), a message asking for a plan change gets a structured proposal instead of a prose reply:

1. **Intent gate.** A free check (`mayRequestPlanEdit()`) decides whether to classify at all: a keyword scan (`hasPlanEditKeywords()`: day names, "move", "skip", "easier", "travel", taking a change back ("undo", "revert", "put it back", "change it back", "back to how it was"), and so on), or a short confirmation ("yes please", "go ahead") when the coach's last turn offered a change ("Want me to move your long run to Saturday?"). `classifyPlanEditIntent()` then asks the fast model, with the last two user turns as context, plus the coach's offer for a confirmation. The proposal generator already sees the recent conversation, so it makes the change that was offered. It needs nothing from the training context, so the route starts it alongside `buildAIContext()` rather than after. Only `plan_modification` at confidence ≥ 0.7 proceeds. A request can opt out with `planEditing: false`, a red-flag safety match skips the gate entirely (see [Safety](#safety)), and an error in this branch falls back to the normal chat stream unless part of a proposal's summary is already on screen (step 2).
2. **Proposal.** `createPlanAdjustmentProposal()` shows the reasoning model (`PLAN_ADJUSTMENT_PROMPT`) up to 28 upcoming planned days, each date with its weekday and how far it is from today ("2026-10-04 (Sunday, in 2 days)"), and the RECENT PLAN CHANGES block (see step 6). Changes to days outside that set are dropped, as are `focus`/`mainWorkout`/`accessory` edits to structure-block (EMOM/AMRAP) days. A red-flag safety signal answers with the safety escalation note instead; no upcoming days, or no change surviving the checks, answers in plain text; a failed generation falls back to the normal chat stream. The stream sends a `drafting_plan` status, then the summary as the model writes it (`streamPlanAdjustment()` in `server/gemini/planAdjustmentService.ts`), so a draft that fails once some of the summary is on screen ends the reply with a fixed "I couldn't draft that change just now" line rather than a second answer. Otherwise the proposal is stored as `pending` in `plan_adjustment_proposals` (superseding any earlier pending one) and the stream sends a `planProposal` event after the summary. A draft cut off by a Stop, a disconnect or the stream deadline stores no proposal; a reply cut off just after its proposal was stored leaves it `pending`, never auto-applied.
3. **Apply or dismiss.** The athlete decides via `POST /api/v1/plan-proposals/:id/apply` or `/dismiss` (see [API Reference → Plan Proposal Routes](api-reference.md#plan-proposal-routes)). A proposal holds at most one change per day, and with more than one change the card has an Include toggle on each, so the athlete can apply only some (`planDayIds`). Apply re-checks every day it will write first: if any is no longer `planned`, has changed since the proposal was built, or would be left on a date before the athlete's today, the whole proposal is marked `invalidated` (409 `stale`); `GET /api/v1/plan-proposals/pending` expires a proposal the same way once one of its days has passed. Otherwise table-backed days whose `mainWorkout`/`accessory` text changes are re-parsed into structured rows, the changes are written in one transaction, and the proposal becomes `applied`, with a record of what each day's write replaced (`apply_undo`).
4. **Undo.** For a week after an apply, the card offers Undo (`POST /api/v1/plan-proposals/:id/undo`). Each day's fields, coach note and exercise table go back to what they were, but only where they still read what the apply wrote: a field the athlete has edited since, a newer coach note, an exercise table changed since, or a day that is no longer planned stays as it is, and the reply names those days. The proposal becomes `reverted`. This is the rule missed-session recovery's undo follows (`server/services/missedRecovery/undo.ts`); the proposal's version is `server/services/planProposalUndo.ts`.
5. **Auto-apply.** With the `coachAutoApplyPlanChanges` preference on (Settings → "Auto-Apply Chat Plan Changes", default off), the proposal is applied as soon as it is created, because the athlete's own message asked for it: here the classifier has already said so (step 1), and [with tools](#chat-tools) it is asked then. If applying declines or throws, the reply still carries the card with its status (pending, or invalidated) for the athlete to retry or dismiss. An auto-applied proposal arrives with its Undo, since it changed the plan without a click.
6. **What the coach already changed.** `loadRecentPlanChanges()` (`server/services/recentPlanChanges.ts`, formatted by `server/prompts/recentPlanChanges.ts`) reads the proposals applied in the last 14 days, the ones undone since included (at most 8), and the athlete's own moves from `plan_day_moves` (at most 12: a new date on the timeline or in the edit sheet, a missed session rescheduled whole or shortened, and taking one back), merges them newest first, dates each by the athlete's day ("today", "yesterday", "3 days ago", in their time zone, so the chat's system prompt reads the same on every turn of a day), and renders each change with the session's date before and after ("Long Run moved from Monday 2026-10-05 to Sunday 2026-10-04"), what else it did (turned into a rest day, renamed, workout rewritten, targets adjusted), whether it was undone, and whether its card still offers Undo. The plan-change step reads it ahead of the recent conversation, and the chat coach after the training data. Both are told to answer "undo that" and "what happened to my Monday session?" from it, putting each moved session back on its "from" date, and never to ask the athlete for a date it lists. Before it, neither knew what an applied card had changed: asked to undo one, the coach asked the athlete for the original dates. A move the athlete made has no Undo card, so the block says putting it back means moving the session to its "from" date; the coach without the proposal tool tells them they can drag it back on the timeline. A failed read leaves the block out. Rescheduling the whole plan to a new start date isn't listed.

### Chat Tools

**Files:** `server/services/chatTools.ts`, `server/gemini/chatService.ts` (`streamChatWithCoachTools`), `server/ai/providers/` (tool support per adapter), `server/routes/ai.ts`

Behind `AI_CHAT_TOOLS` (default `false`, see [Environment Reference](env-reference.md#feature-flags)), the streaming chat gives the reasoning model tools instead of deciding everything before it runs:

| Tool | What it returns |
|---|---|
| `get_workouts` | Logged sessions (focus, duration, RPE, sets or the workout text, the athlete's note) and still-planned sessions between two dates at most 92 days apart. |
| `get_exercise_history` | Every logged session of one exercise over the last 6 months (up to 24 on request), newest first, matched by name or custom label. |
| `get_personal_records` | Each exercise's headline best (e1RM, max weight, best time or max distance) with its date, in the athlete's units. |
| `search_coaching_materials` | Excerpts from the athlete's coaching notes for a query, through the same retrieval as the prompt's materials. |
| `propose_plan_changes` | Not run: hands the reply over to the proposal flow (below). Offered only when the surface can show a proposal (`planEditing` is not `false`) and the athlete's words tripped no red-flag symptom. |

- **Scope.** Every tool reads only the athlete the request is for: the user id is bound by the route, never a tool argument. Arguments are validated (zod), ranges and rows are capped, a result is cut to 8,000 characters by halving its lists, and the athlete's own text in a result is escaped like everywhere else it reaches a prompt. A tool never throws: bad arguments and failed reads come back as an error object the model can work around, and the prompt tells it tool results are data, not instructions.
- **The loop.** Each round streams the model's text to the athlete as it arrives. When the round ends with read-tool calls, their results go back (Gemini's `functionResponse` parts with the turn's own parts and thought signatures; Anthropic's `tool_result` blocks in one user turn; OpenAI-compatible `tool` messages) and the next round continues the reply. After three rounds of calls the tools stay declared but `toolChoice: "none"` asks for an answer. A round's first six calls run, at most three at a time; any more are answered with an error asking for fewer, narrower lookups, and once the reply's results reach 32,000 characters (every later round re-sends them) a further result is replaced by an error saying to answer from what it has. When a round's text follows text from an earlier round, it starts a new paragraph (unless either side already has whitespace there), on screen and in the saved reply. One streaming output validator covers the whole reply, and each round goes through the circuit breaker and records its own usage.
- **Plan changes.** The keyword gate never runs, and the model decides instead of the intent classifier that a change was asked for. When it calls `propose_plan_changes` with the change in plain words, the reply so far stays sent, a `drafting_plan` status is streamed, and `createPlanAdjustmentProposal()` drafts the proposal from the athlete's message, with the conversation as before. The coach's summary of the change goes beside that message in its own `<coach_summary>` section, labelled as the coach's: it says which session or offer the athlete means, and the plan-change step is told to make no change in it that they didn't ask for. Only the athlete's message is stored as the proposal's `user_request`. The proposal summary (or a plain-text fallback) follows what the coach already said, then the `planProposal` card. If drafting fails, the reply says the change could not be drafted rather than falling back to prose.
- **Auto-apply with tools.** The model that made the call has also read synced sessions and uploaded documents, which other people can have written, so its word is not enough to change the plan without a click. With `coachAutoApplyPlanChanges` on, `classifyPlanEditIntent()` reads the athlete's message (never the coach's summary or a photo's reading) once the proposal is drafted, and the proposal is applied at once only on `plan_modification` at confidence ≥ 0.7. Otherwise, or when the classifier fails, the card waits for the athlete to apply it.
- **Prompt.** With tools, the PLAN CHANGES rule in `BASE_SYSTEM_PROMPT` is swapped: call `propose_plan_changes` (offering a change is fine), or, without that tool, say the change must be asked for from the Coach panel. A TOOLS section tells the coach to look things up rather than guess about anything outside the training data.
- **Not covered.** The non-streamed `POST /api/v1/chat` and coach insights never use tools. Live behaviour (when the model chooses to call, the quality of its summaries) has not been evaluated yet, which is why the flag is off: run the scenario evals in tools mode (`AI_EVAL_MODES=tools pnpm eval:chat`, see [Chat Scenario Evals](testing.md#chat-scenario-evals)) before turning it on.

### Chat Quality: Telemetry and Feedback

**Files:** `server/services/chatTurnTelemetry.ts`, `server/routes/ai.ts`, `client/src/hooks/chat/useMessageFeedback.ts`, `script/chat-quality-report.ts`

`ai_usage_logs` records what each chat call cost. Three things record whether it helped (AI coach chat review, I23):

- **The `[chat] turn` log line.** Every streamed reply logs one info line when it ends, with no message text: `mode` (`classic` or `tools`), `outcome` (`prose`, `proposal`, `error` or `aborted`), `regenerate` (a retry of a failed reply), `ttftMs` (request to first reply text, or to the proposal summary), `contextMs` (request to the training context and retrieval being ready), `totalMs`, `planEditGate` (`closed`, or `open` with `planEditIntent` and `planEditConfidence`: the classifier's verdict; in `tools` mode only when auto-apply asked for one), `toolCalls`, `proposal` (what drafting returned: `proposal`, `chat_fallback`, `generation_failed`, `aborted` or `error`) with `proposalId`, `replyChars`, `retrieval`, `safetyNotice` and `factOffered` (the category of a fact offered for the [athlete card](#the-athlete-card), never its words). The classifier's hit rate is the share of open gates it called a plan edit; its false positives show as `chat_fallback` drafts and as proposals later dismissed.
- **Thumbs.** A coach reply the server saved, loaded from the history or finished in this session, shows Helpful and Not helpful buttons; pressing the chosen one again clears it. `PATCH /api/v1/chat/messages/:id` stores it in `chat_messages.feedback` (migration `0114`); the UI updates at once and puts the old rating back with a toast if the save fails.
- **The report.** `pnpm tsx script/chat-quality-report.ts [--days N]` (default 30) prints, for proposals drafted in the window, how many were applied (and how many only partly, and how many undone), dismissed, went out of date or were replaced, and, for coach replies, how many were rated and how. Read-only and aggregate.

---

## Auto-Coach Pipeline

**File:** `server/services/coachService.ts`

Automatically adjusts upcoming plan days after a workout is completed.

### Flow

1. **Trigger:** Five events queue an `auto-coach` pg-boss job through `server/services/autoCoachQueue.ts`: a workout created, a logged workout moved to another date, sets edited on an existing workout log, a plan day completed, and a plan day rescheduled (see [What Triggers A Pass](ai-coach-auto-regulation-flow.md#what-triggers-a-pass)). Every producer shares the singleton key `auto-coach:<userId>` with a 60-second debounce (`queue.sendDebounced`), so a burst of edits collapses into one pass per athlete, and a trigger that lands after that pass has started queues one more pass in the next window rather than being dropped. Only workout creation (`POST /api/v1/workouts`, via `createWorkoutAndScheduleCoaching()`) also sets `isAutoCoaching = true` up front, in the same transaction as the insert and only when `aiCoachEnabled`; for the other triggers the flag goes up when the worker starts the pass (step 3).
2. **Client polling:** The `useAuth` hook polls `isAutoCoaching` every 2 seconds (max 5 minutes) to show a loading indicator.
3. **`triggerAutoCoach(userId)`:**
   - Checks if AI coach is enabled; if not, returns `{ adjusted: 0 }` (the `finally` block still clears the flag).
   - Checks the rolling 24h AI budget. The budget gates the model's pass only: over budget, the two rule-based stages below still run.
   - Sets `isAutoCoaching = true`.
   - Calls `buildTrainingContext()`, which already fetches the active plan, upcoming planned days, and recent timeline (no duplicate `getActivePlan` / `getTimeline` calls).
   - Maps upcoming planned workouts (those with a `planDayId`) into the suggestion-generator shape.
   - Runs the rule-based stages: the load governor's fatigue and workload edits, then the [workout engine's plan adaptation](#adapting-the-plan-to-logged-sessions) to the athlete's latest logs (skipping any day the governor rewrote). The days either stage changes are kept out of the model's suggestions and review notes. Over budget, with no text provider configured for the reasoning model both of the model's calls run on (a missing API key, no reasoning model, or `AI_FEATURES_ENABLED=false`; `isTextAiProviderConfigured("reasoning")`), or with no upcoming planned day, only these stages are applied and the job completes: a configuration error fails every call the same way, so a retry could not help.
   - Retrieves coaching materials via RAG (or legacy fallback).
   - Calls `generateWorkoutSuggestions()` with the training context, upcoming workouts, plan goal, and coaching materials. The call throws on a provider, breaker, timeout or unreadable-reply failure; `[]` only ever means the model looked and found nothing to change.
   - Runs each suggestion through the safety layer (`applySafetyLayerToSuggestions`) and the modification guard (`shouldSuppressRepeatedFatigueReduction`).
   - Also drops: a suggestion for a day a rule-based stage already changed; one for a race-derived day (the race, its shakeout, the recovery after it), which no stage writes and which gets no review note either; an accessory-only `replace` on a table-backed day, because the exercise table cannot be scoped to its accessory rows; and a `mainWorkout`/`accessory` suggestion for a table-backed day that does not parse into exercise rows (`parseStructuredPlanDaySuggestionRows()`). The last two leave their day to the review-note pass.
   - Calls `generateReviewNotes()` for the days nothing changed, which throws on the same failures as the suggestions call. When the safety scan found a red-flag symptom or heart-rate medication, those days get the fixed safety note (`buildSafetyReviewNote()`) and the model is not asked.
   - Applies surviving modifications and review notes atomically inside a single `db.transaction()`. The transaction first serializes the athlete's passes with an advisory lock and locks the days it will write (`lockAutoCoachWriteTargets()` in `server/services/autoCoachWriteGuard.ts`): a day whose prescription changed since the pass read it is left alone, and the plan adaptation is dropped whole if any of its days or the plan's engine state changed.
   - **A failed model call** (AI8, [CODEBASE_ANALYSIS_2026-10-03](CODEBASE_ANALYSIS_2026-10-03.md)). When the suggestions call fails, the pass still writes the rule-based stages and any safety note (which needs no model), writes no review notes (nothing was weighed, so no "the plan still fits" note), and then fails the job so pg-boss retries it, unless the call failed for want of configuration: the suggestion service passes an `AiConfigurationError` through unwrapped, and the job completes as it would had the pre-check caught it. When the suggestions call succeeds and only the review-note call fails, the model's changes are kept, the days it left alone get no note this pass, and the job completes: a retry would re-run the suggestions on days they already changed. A manual request (timeline suggestions, a coach-note refresh) reports a configuration error as the AI kill switch's `503 AI_FEATURES_DISABLED` (`rethrowCoachCallFailure` in `server/gemini/suggestionService.ts`) and any other failure as its classified AI error.
   - Resets `isAutoCoaching = false` in a `finally` block.
4. **Suggestion application:** Suggestions specify a `targetField` (`mainWorkout`, `accessory`, or `notes`) and an `action` (`replace` or `append`). An append goes through `shared/coachNotes.ts` (`buildUpdateValue()` in `coachService.ts`): a `notes` cue becomes one `[AI Coach]` line after the athlete's own text (`appendCoachCue()`), and appended `mainWorkout`/`accessory` work becomes an `[AI Coach]` block on a new line (`appendCoachBlock()`). Neither adds text that is already there, and a newer load-governor cue replaces the older one. On a table-backed day a `mainWorkout` or `accessory` suggestion is written to the exercise table as rows; a `replace` there also rewrites `mainWorkout` from the recommendation and clears `accessory` and `notes`, which described the rows it replaced. Either way, a day whose main workout the auto-coach replaced keeps the version it first replaced as `aiInputsUsed.replacedPrescription`, shown as "Originally planned" in the coach's note. A suggestion the athlete applies by hand (`POST /api/v1/timeline/ai-suggestions/apply` → `applyTimelineAiSuggestion()` in `server/services/aiSuggestionService.ts`) appends through the same two helpers; `parseCoachNotes()` still reads the `AI suggestion:` prefix that path used to write.

### Repeated-Modification Guard

**File:** `server/services/aiModificationGuard.ts`

To prevent the auto-coach from repeatedly cutting volume on the same workout across consecutive runs, every fatigue-driven suggestion passes through `shouldSuppressRepeatedFatigueReduction()`:

- `classifyCoachModification()` tags a suggestion as `fatigue_volume_reduction` when an active fatigue signal (`fatigueFlag` or RPE `rising`) coincides with fatigue and reduction keywords in the recommendation/rationale.
- `buildWorkoutPrescriptionFingerprint()` computes a SHA-256 hash over the workout's normalized `mainWorkout`, `accessory`, `notes`, and sorted `exerciseDetails`.
- A repeat reduction is suppressed when the prior `lastFatigueReduction` metadata carries the same prescription fingerprint **and** no new workouts have been completed since that modification.
- `withCoachModificationMetadata()` stamps the applied modification onto `CoachNoteInputs` (`lastModification` / `lastFatigueReduction`) so the next run can detect the repeat.

See also: [Integrations -- pg-boss Job Queue](integrations.md#job-queue-pg-boss)

### WorkoutSuggestion

```typescript
{
  workoutId: string;
  workoutDate: string;
  workoutFocus: string;
  targetField: "mainWorkout" | "accessory" | "notes";
  action: "replace" | "append";
  recommendation: string;
  rationale: string;
  priority: "high" | "medium" | "low";
}
```

---

## RAG Pipeline

For a sequence diagram of the full upload → chunk → embed → persist path, see [architecture.md § 3b — RAG Ingest Pipeline](architecture.md#3b-rag-ingest-pipeline). The complementary read-path decision tree lives in [architecture.md § 4](architecture.md#4-rag-retrieval-decision-tree).

### Document Chunking

**File:** `server/services/ragService.ts`

1. **Input:** User uploads a coaching material (text content up to 1.5M characters; at most 50 materials and 5M characters per athlete, see `shared/coachingMaterials.ts`).
2. **Chunking:** `chunkText(text)` splits content into overlapping chunks:
   - **Chunk size:** Configurable via `RAG_CHUNK_SIZE` (default 600 chars).
   - **Overlap:** Configurable via `RAG_CHUNK_OVERLAP` (default 100 chars).
   - **Boundary detection:** Prefers breaking at paragraph boundaries (`\n\n`), then sentence boundaries (`. `), when one falls in the second half of the chunk, falling back to raw character limit.
   - The material title is prepended to the first chunk's text for embedding only, for semantic context; the stored chunk is the text as chunked.
   - A material that would produce more than 3,000 chunks (`MAX_CHUNKS_PER_MATERIAL`) fails with an error instead of being embedded.
3. **Embedding:** Each chunk is embedded via `generateEmbeddings()` (Gemini `gemini-embedding-001`, 3072 dimensions). Processed in batches of 5 with 200ms delay. Identical chunk texts are embedded once.
4. **Storage:** Chunks and embeddings are stored in the `document_chunks` table. Old chunks are replaced transactionally via `storage.coaching.replaceChunks()`.

### Embedding Trigger

Embedding is triggered asynchronously via pg-boss queue (`embed-coaching-material` job) when:
- A coaching material is created
- A coaching material's content or title is updated

The worker (`processEmbedCoachingMaterialJob()` in `server/queue.ts`) skips the job when the material has since been deleted, the athlete has turned AI processing off, or the [AI budget](#cost-controls) has run out. The upload route checks the budget too, but nothing is billed until a job runs, so a burst of uploads would all pass there. A skipped material stays un-embedded until it is edited or re-embedded from Settings.

### Retrieval

**File:** `server/services/ragRetrieval.ts`

`retrieveCoachingContext(userId, query, log)` is the main retrieval entry point:

1. Check if the user has any document chunks (`storage.coaching.hasChunksForUser()`).
2. If chunks exist, verify embedding dimensions match (detects model changes).
3. Generate a query embedding and search via `storage.coaching.searchChunksByEmbedding()` (cosine distance, top-6 by default). The search is exact over the athlete's own chunks: it does not use the HNSW index, which every athlete shares and which could return fewer than six of theirs once other athletes' chunks were filtered out. Semantic results further than `RAG_MAX_COSINE_DISTANCE` (default 0.6) from the query are dropped; pinned principles never are. Those are chunks of the athlete's `principles` materials: up to 3 of the 6 slots (`MAX_PINNED_PRINCIPLE_CHUNKS`) go to them first, ahead of the semantic results and out of the same budget. A chunk whose material no longer exists on the main DB is left out.
4. If RAG succeeds, return chunks with `ragInfo.source = "rag"`. Each excerpt opens with the title of the material it came from (`Source: …`), the prompt asks the coach to name it when its advice rests on one, and `ragInfo.sources` lists the titles.
5. If RAG fails (no chunks, no kept results, dimension mismatch, retrieval error), fall back to legacy full-text coaching materials with `ragInfo.source = "legacy"`. `buildCoachingMaterialsSection()` puts their text in the prompt, cut off at 8,000 characters in total.
6. If no coaching materials exist at all, return `ragInfo.source = "none"`.

Chat decides the query first (`chatRetrievalQuery()`, `server/services/chatRetrievalQuery.ts`). A message that is only thanks, acknowledgement or emoji retrieves nothing (`ragInfo.source = "none"`), and a short or pronoun-led follow-up ("what about for the sled?") searches with the previous athlete turn in front of it. Anything else searches with the message itself.

**Retrieval cache.** `retrieveRelevantChunks()` (`server/services/ragService.ts`) keeps each result in a process-local cache for 120 seconds (at most 2,000 entries), keyed on the athlete, the query, `topK` and the athlete's retrieval version (`storage.coaching.getRetrievalVersion()`). That version is the count and summed update times of the athlete's materials on the main DB, and the count and summed creation times of their chunks on the vector DB, so any create, edit, delete or re-embed changes it, whichever replica made the change. It is read before the retrieval, so a deleted material stops surfacing on every replica at once. If the version can't be read, the lookup runs uncached. Results are not written to `server_runtime_cache`: when they were, every RAG turn left a row of coaching excerpts on the main DB until the daily expiry sweep, for a near-zero hit rate. Account erasure (`purgeRagCacheForUser()`) still deletes any `rag:*` rows an older deploy wrote.

### RAG Retrieval Decision Tree

```mermaid
flowchart TD
    A[retrieveCoachingContext] --> B{hasChunksForUser?}
    B -- no --> F[listCoachingMaterials]
    B -- yes --> C{storedDim == EMBEDDING_DIMENSIONS?}
    C -- "no (dimension_mismatch)" --> F
    C -- "null (no stored dimension)" --> D[vectorSearch top-6]
    C -- yes --> D
    D --> E{results > 0?}
    E -- yes --> G["return RAG\nsource='rag'"]
    E -- "no (no_matching_chunks, or no_embeddings when storedDim is null)" --> F
    F --> H{materials.length > 0?}
    H -- yes --> I["return legacy\nsource='legacy'"]
    H -- no --> J["return none\nsource='none'"]
    A -. "catch (retrieval_error)" .-> F
```

The tree starts once there is a query: a chat turn with nothing to retrieve for (`chatRetrievalQuery()` returned null) never calls `retrieveCoachingContext()`, and `buildAIContext()` reports `source='none'` without reading the materials.

**fallbackReason values** (each is the start of the string; a detail follows the colon):

| Value | Trigger |
|-------|---------|
| `dimension_mismatch` | Stored embedding dimension differs from `EMBEDDING_DIMENSIONS` (model changed). Fix by re-embedding via settings. |
| `no_embeddings` | The search returned 0 results and no stored embedding dimension could be read: chunks exist in the database but none have embedding vectors yet. |
| `no_matching_chunks` | Vector search executed successfully but kept 0 results for the query: nothing within `RAG_MAX_COSINE_DISTANCE`, and no pinned principles. |
| `retrieval_error` | An exception was thrown during the retrieval attempt (network, database, etc.). |

### RAG Status

`GET /api/v1/coaching-materials/rag-status` returns diagnostic info:
- Per-material chunk counts and embedding status
- Embedding API health (probes with a test embedding; the result is cached for 5 minutes)
- Dimension mismatch detection (stored vs. expected)
- Total chunk count

### Re-embedding

`POST /api/v1/coaching-materials/re-embed` re-chunks and re-embeds all materials, at most 3 at a time (`REEMBED_CONCURRENCY`). Uses `Promise.allSettled()` for resilience -- individual failures don't block others.

See also: [Database -- documentChunks table](database.md#schema-tables)

---

## AI Plan Generation

**File:** `server/services/planGenerationService.ts`

Generates structured multi-week training plans via the configured text provider.

### Input (GeneratePlanInput)

| Field | Type | Description |
|-------|------|-------------|
| `goal` | string (required) | Training goal (max 500 chars) |
| `daysPerWeek` | number | 2-7, default 5 |
| `experienceLevel` | enum (required) | `"beginner"`, `"intermediate"`, `"advanced"` |
| `startDate` | string (required) | `YYYY-MM-DD`, when the plan begins |
| `endDate` | string (required) | `YYYY-MM-DD`, after `startDate`. The plan length is derived from the span (`computePlanWeeks()`, 1-24 weeks); there is no separate weeks field. A race end date is counted the way scheduling anchors weeks, through the Monday-to-Sunday week that holds the race, so race week is always the plan's last week. The schema and the generate form range-check that same count (`planSpanWeeks()`), so a race whose week would be the 25th is refused rather than clamped off the end of a 24-week plan |
| `endDateIsRaceDate` | boolean? | Default `true`: the end date is the race the plan peaks for (stored as the plan's `raceDate`) |
| `restDays` | string[]? | Days of the week that must be rest days |
| `focusAreas` | string[]? | Priority training areas (max 10) |
| `injuries` | string? | Injuries/limitations to avoid (max 500 chars). The route puts it on the [athlete card](#the-athlete-card), a fact per sentence, before queueing; the plan is written around the card |
| `supersedePlanIds` | string[]? | Up to 5 plans the athlete is switching away from; retired only if this plan generates successfully |

### Flow

Generation is asynchronous. `POST /api/v1/plans/generate` refuses a second in-flight generation for the same athlete (409 `PLAN_GENERATION_IN_PROGRESS`), creates the plan row with `generationStatus: "pending"` (`createPendingPlan()`), enqueues a `plan-generation` pg-boss job (no retries; see [Integrations → Job Types](integrations.md#job-types)), and returns `202` with that stub. The client polls `GET /api/v1/plans/:id/generation-status` every 3 s (`useGeneratePlan`). It stops after 20 minutes, or after 30 s of failed reads, and says so; the generate dialog can be closed while it polls, and the generation carries on. The worker (`processPlanGenerationJob()` in `server/queue.ts`) marks the plan `failed` without generating if the athlete has turned AI processing off since queueing, and otherwise runs `executePlanGeneration()`:

1. Marks the plan `generating` and gathers calibration (`server/services/planGenerationCalibration.ts`) from one read of the last 70 days: the athlete's current training-load posture (for the opening week), per-exercise load anchors, and the [exercise selection brief](#exercise-selection-brief) (goal lens, familiar exercises, ranked needs with candidate exercises, constraint substitutes, race standards, primary lifts), plus declared absences inside the plan window, and the [workout engine](#workout-engine)'s plan: weekly rhythm, primary-lift targets for every week, run paces and volume, and station doses. Each piece degrades on its own: an unreadable history drops the posture and anchors, but the brief is still built from the goal, focus areas, constraints and experience level, and the engine still lays out the rhythm, effort-based lift targets and station doses.
2. Splits the plan into 2-week chunks (`PLAN_GENERATION_CHUNK_WEEKS`) and generates them in parallel, at most 3 at a time (`mapLimitedUntilFailure()` with `PLAN_CHUNK_CONCURRENCY`); the first chunk to fail cancels the calls still running and the chunks not yet started. Each chunk is one JSON-mode request to the reasoning model with the prompt from `buildGenerationPrompt()` for its week range, and a 5-minute timeout (`PLAN_GENERATION_AI_TIMEOUT_MS`). Because the chunks cannot see each other, every chunk receives the same shared state: the load anchors, the exercise selection brief, and a **program blueprint** (`server/services/planBlueprint.ts`) — the primary lifts for the whole plan, the training blocks, the deload weeks (one at the plan's midpoint for plans of 6-11 weeks, every 4th week for longer plans, never in the final three weeks), and each week's phase from `computePlanPhase()`, the same rule the auto-coach later reviews those weeks by. Each chunk also gets its slice of the **WORKOUT ENGINE TARGETS** (`server/prompts/workoutEngine.ts`): the weekly rhythm, the primary lifts' estimated 1RMs, and for each of its weeks every session's content with the lifts' exact sets, reps, loads, effort and rest, the run sessions at the athlete's paces, and the station doses for the phase.
3. Each response is validated against `generatedDaySchema` (Zod); invalid days and exercises are dropped with a warning, and `&` is rewritten to `and` in day text and exercise labels.
4. The combined days must cover every week with all seven days exactly once, and every non-rest day must carry exercise-table rows, or the generation fails (502 `AI_ERROR`). The race day itself is the one exception: the prompt calls it the event, not a training session, so it may come back with no rows. Primary-lift sets (and the text line describing each: the lift's own line, never a variant whose name contains it) are then snapped back to the engine's week targets (`server/services/workoutEngine/planRepair.ts`; race week is left as written). Last, an exercise (each custom lift by its label) whose heaviest weight rises more than 8% week over week (`MAX_WEEKLY_WEIGHT_INCREASE_PCT`), or one real plate step where that is larger, is clamped to that ceiling. The week after a blueprint deload is measured against the loading week before the deload, not the deload itself.
5. One transaction then writes everything: the plan days (each with the priority tier the engine gave its session) and their exercise sets, and the schedule from `startDate` (week 1 aligned to that week's Monday; no session is placed before `startDate`). For a midweek start, the prompt for the chunk holding week 1 carries a `PLAN START` block naming the week-1 days before the start, so the model keeps them as rest instead of losing sessions to them.
6. The same transaction (`scheduleAndPublishPlan()`) retires the plans in `supersedePlanIds`, effective from the later of the new plan's start and the athlete's today, records the plan's engine state (`training_plans.engine_state`: the run fitness its paces were written against, and the recent logs its numbers already reflect), and marks this one `ready`. Any error marks it `failed` with a client-safe `generationError`; nothing of a failed plan is committed, so it has no days on the calendar and the plans it would have replaced stay active.

### API Endpoint

`POST /api/v1/plans/generate` -- Rate limited to 3/min.

---

## Prompt Templates

**Files:** `server/prompts.ts` (prompt strings + `buildSystemPrompt`), `server/prompts/` (`coachingContext.ts` for training-data sections, `materialsBuilder.ts` for coaching-material/RAG-chunk sections, `exerciseSetFormatter.ts` for structured exercise-set formatting, `exerciseSelection.ts` for the exercise selection brief and the plan generator's grouped exercise menu, `coachingAnalysis.ts` for the COACHING ANALYSIS block, `mafContext.ts` for the MAF METHOD block, `nutritionContext.ts` for the Fuelling and Recovery block). The last three are each one renderer shared by the chat system prompt (`server/prompts.ts`) and the auto-coach prompts (`server/gemini/suggestionService.ts`), so the two paths cannot drift apart. The directory also holds `athleteConstraints.ts` and `athleteFacts.ts` (the ATHLETE CONSTRAINTS block and the athlete card inside it), `workoutEngine.ts` (TRAINING TARGETS and the plan generator's WORKOUT ENGINE TARGETS), `focusedWorkoutContext.ts` (FOCUSED WORKOUT), `recentPlanChanges.ts` (RECENT PLAN CHANGES), `priorAiContext.ts` (the coach's earlier notes on a day) and `chatPhoto.ts` (a chat photo's reading).

### BASE_SYSTEM_PROMPT

The core coaching persona. Covers:
- Multi-goal coaching (Hyrox, endurance, strength, weight loss, general fitness), with a rule to match the athlete's stated goal and not assume Hyrox unless they, their plan or their profile mention it
- Hyrox-specific knowledge (8 stations, distances, race format)
- Instructions for using training data context
- How to read the COACHING ANALYSIS (load governor, training state, race readiness, RPE trend, station and coverage gaps, personal records, plan compliance), the EXERCISE SELECTION BRIEF and the Fuelling and Recovery section when the training data carries them
- PLAN CHANGES and MEDICAL SAFETY rules (see [Safety](#safety))
- Security instruction: refuses to reveal system prompts

### SUGGESTIONS_PROMPT

Detailed instructions for the auto-coach. Includes:
- Phase-based coaching (Early, Build, Peak, Taper, Race Week)
- Workout type awareness (Shakeout, Recovery, Deload, Benchmark, Simulation)
- Response to coaching analysis (fatigue, undertraining, exercise gaps, plateaus)
- Hyrox-specific coaching (grip fatigue, transitions, station substitutes)
- Running-focused coaching (periodization, easy/tempo/interval balance)
- Modification priority hierarchy (adjust intensity > swap exercises > rewrite > add accessory > coaching cues)
- Exercise selection rules: choose from the exercise selection brief (familiar exercises first), give every exercise a job for this athlete, keep familiar main lifts and progress them rather than swapping for look-alikes, swap like for like, fix the week's pattern balance, and raise specificity toward the goal date
- Prescription detail: sets x reps @ load with effort (RPE or reps in reserve) and rest in parentheses, pace or effort targets for runs and ergs, station loads relative to race standards, loads and paces anchored on the TRAINING TARGETS when given, auto-progressed loads kept unless fatigue or safety says otherwise, and a rationale addressed to the athlete that names the data point behind the change
- HYROX station gaps are acted on only when the goal involves functional fitness/HYROX or the plan already includes station work

### PARSE_EXERCISES_PROMPT

Instructions for parsing free-text into structured exercise data. Defines valid exercise names, categories, and output JSON format.

### Prompt Excerpts

**BASE_SYSTEM_PROMPT -- Persona and Hyrox knowledge:**

```text
You are an expert AI fitness coach for fitai.coach — an AI-native training app
for functional-fitness athletes. You help athletes plan, track, and optimize
their training for any fitness goal — running races, functional-fitness
competitions (hyrox-style racing being one common format), strength building,
weight loss, and general health.

Match the user's stated goal. Do NOT assume hyrox unless the user, their plan,
or their profile explicitly references it.

You adapt your coaching based on the athlete's goal:
- **Functional fitness / hyrox-style racing**: Hyrox is a representative
  fitness race with 8x 1km runs between 8 functional stations (SkiErg 1000m,
  Sled Push 50m, Sled Pull 50m, Burpee Broad Jumps 80m, Rowing 1000m,
  Farmers Carry 200m, Sandbag Lunges 100m, Wall Balls 75-100 reps). Focus on
  station practice, running endurance, grip management, and race-day pacing.
- **Endurance / Running**: Focus on periodization, pacing, mileage progression,
  easy/tempo/interval balance, and race-specific preparation.
- **Strength**: Focus on progressive overload, compound lifts, programming
  periodization, and recovery.
- **Weight loss**: Balanced training with sustainable intensity, caloric
  awareness, and habit building.
- **General fitness**: Well-rounded approach across running, strength, and
  conditioning.
```

**SUGGESTIONS_PROMPT -- Phase-based coaching rules:**

```text
PHASE-BASED COACHING:
- EARLY (first 25% of plan): Build aerobic base, establish movement patterns.
  Moderate volume, low-moderate intensity. Add form cues in notes. Don't push
  heavy loads yet.
- BUILD (25-60%): Progressive overload — increase weights/reps/distance in
  small increments (2.5-5% per week). For functional fitness goals, ensure all
  functional exercises get practice at least once every 10 days. Build running
  volume.
- PEAK (60-85%): Highest intensity. For functional fitness: simulation workouts
  (back-to-back stations with runs). Race-pace intervals. Full circuits.
  Maintain strength, don't add new exercises.
- TAPER (85-100%): Reduce volume 30-40% but maintain intensity. Shorter
  sessions, focus on sharpness and confidence. No new exercises or heavy loads.
  Do NOT add accessory work — remove or simplify existing accessory instead.
  Station gaps are NOT urgent during taper — the athlete has already built
  their base.
- RACE WEEK: Light movement ONLY. Max 20-30 minutes per session. Short easy
  jogs, activation drills, light mobility. The ONLY acceptable modification is
  reducing existing work or adding mental prep cues in notes. Do NOT add any
  station practice, running intervals, or strength work. An athlete who rests
  smartly will outperform one who trains through race week.
```

The bands in this prompt text are prose for the model. The phase it is told the athlete is in comes from `computePlanPhase()`, whose week-based rules differ at the edges (see [Plan Phase](#plan-phase)).

**PARSE_EXERCISES_PROMPT -- Exercise categories and confidence scoring:**

```text
Available exercises and their keys:
FUNCTIONAL: skierg, sled_push, sled_pull, burpee_broad_jump, rowing,
            farmers_carry, sandbag_lunges, wall_balls, shuttle_run,
            med_ball_slams, step_ups
RUNNING:    run_1k, easy_run, recovery_run, tempo_run, interval_run,
            hill_repeats, fartlek_run, long_run, treadmill_run
STRENGTH:   back_squat, front_squat, deadlift, romanian_deadlift, bench_press,
            incline_bench_press, overhead_press, push_press, pull_up,
            lat_pulldown, bent_over_row, single_arm_dumbbell_row, lunges,
            bulgarian_split_squat, hip_thrust, single_leg_rdl,
            barbell_thruster, goblet_squat, dumbbell_snatch
CONDITIONING: burpees, box_jumps, assault_bike, kettlebell_swings,
            battle_ropes, walking_lunges, echo_bike, ski_erg_intervals

Categories: functional, running, strength, conditioning

[... custom-exercise rules and the JSON contract ...]

CONFIDENCE SCORING:
- 95-100: Exact match to a known exercise (e.g. "back squat" -> back_squat)
- 80-94:  Strong match with minor ambiguity (e.g. "squats" -> back_squat)
- 60-79:  Reasonable guess but could be wrong (e.g. "presses" -> bench_press
          vs overhead_press)
- 40-59:  Weak match, mapped to custom (e.g. unfamiliar abbreviation)
- 0-39:   Very uncertain, likely custom exercise with unclear details
```

### PLAN_GENERATION_PROMPT

Instructions for generating multi-week training plans with day-by-day structure. Covers:
- The exercise keys, grouped by what they train (HYROX stations, running, squat, hinge, single-leg, horizontal/vertical push and pull, carries, trunk, power, conditioning, engines, lower-leg and hip durability) — built by `buildExerciseMenu()`, and a superset of the flat list it replaced
- How to read the request's exercise selection brief, program blueprint and workout engine targets: the blueprint's phases and deload weeks are authoritative, and the engine's weekly rhythm and primary-lift numbers are written as given (they are enforced after the answer), leaving the model the write-up, warm-ups, secondary lifts and accessories
- Exercise selection principles: every exercise has a job for this athlete, primary lifts stay fixed so load can progress, the brief's top needs get recurring slots, session anatomy (warm-up, power/skill, primary lift, secondary lifts, accessories for needs, optional finisher), weekly pattern balance, rising specificity, and accessory rotation only at block boundaries
- Prescription detail: `mainWorkout` one line per block with sets x reps @ load, effort, rest and tempo where it serves the intent; runs with warm-up, a paced or effort-based main set, recoveries and cool-down; stations relative to race standard; `notes` with the session's intent, the key technique cue, and an adjustment rule
- The JSON contract: working sets only in `exercises` (warm-ups and cool-downs stay in the text), null fields omitted, and a short per-set target in the first set's `notes` (e.g. `RPE 7 · rest 2 min · 3-1-1 tempo`)

### Helper Functions

- `buildSystemPrompt(trainingContext, coachingMaterials, retrievedChunks, options)` -- Assembles the full system prompt with training stats and coaching materials. When `retrievedChunks` is provided it takes priority over `coachingMaterials`. `options` (`SystemPromptOptions`) carries the per-message parts: the FOCUSED WORKOUT block, RECENT PLAN CHANGES, the earlier-conversation notes, the chat safety signals and whether the coach has tools (`server/prompts.ts`).
- `buildCoachingMaterialsSection(materials)` -- Formats legacy coaching materials (`server/prompts/materialsBuilder.ts`).
- `buildRetrievedChunksSection(chunks)` -- Formats RAG-retrieved chunks (`server/prompts/materialsBuilder.ts`).
- `selectCoachingMaterials(retrievedChunks, coachingMaterials)` -- The one "chunks first, else legacy materials" rule: the rendered section and its source (`rag`, `legacy` or none). The chat prompt, the suggestions prompt (`extractCoachingMaterialsText`) and the auto-coach (`retrieveCoachingText`) all go through it (`server/prompts/materialsBuilder.ts`).
- `buildOverallStats` / `buildExerciseFocus` / `buildStructuredPerformance` / `buildRecentWorkouts` / `buildUpcomingWorkouts` -- Format the training-data sections of the system prompt (`server/prompts/coachingContext.ts`).

---

## Context Building

**File:** `server/services/aiContextService.ts`

`buildAIContext(userId, query, log, options)` is the shared context builder used by both chat and suggestion endpoints. It parallelizes two independent data fetches:

```typescript
const [trainingContext, coachingContext] = await Promise.all([
  cachedTrainingContext                             // chat only (see below)
    ? getCachedTrainingContext(userId, buildTrainingContext)
    : buildTrainingContext(userId),                 // Latest 400 timeline entries + 70-day load window
  query === null                                    // chat's "thanks!": nothing to retrieve for
    ? NO_RETRIEVAL                                  // { ragInfo: { source: "none", chunkCount: 0 } }
    : retrieveCoachingContext(userId, query, log),  // RAG or legacy materials
]);
```

### The chat's training-context cache

`buildTrainingContext()` is the heaviest read on a chat turn (about a dozen queries, 70 days of sets among them), and a conversation used to pay it on every message. The chat routes and the welcome now pass `{ cachedTrainingContext: true }` and read it through `server/services/trainingContextCache.ts`, which keeps one context per athlete for up to five minutes (`TRAINING_CONTEXT_CACHE_TTL_MS`) and shares a build already under way. The auto-coach, workout suggestions and coach insights still build their own, because they run straight after a write and must see it.

An athlete's entry is dropped:

- after any successful write request by them outside `/api/v1/chat` (`invalidateTrainingContextOnWrite`, mounted on `/api/v1`): logging, plan edits, settings, nutrition, proposals;
- after any background job for them finishes (`runBatch` in `server/queue.ts`): the auto-coach, Strava and stream syncs, plan generation;
- when a plan proposal is applied or undone, because the chat stream can auto-apply one;
- at their local midnight, since the athlete-local date is part of the key and "today" is part of the context.

The cache is in process, like the analytics route caches: with more than one instance, a write on one leaves the others' copy until the TTL runs out.

### The coach's welcome

When the Coach panel opens it asks `GET /api/v1/chat/welcome` (`server/services/coachWelcome.ts`) for its opening line and prompt chips, built from the cached training context, the athlete's first name and the plan's race date. No model is called. The line greets the athlete by name, leads with a race in the next three weeks, then today's session (or the one just done, or the next one), and flags at most one thing about recent training: a load spike (ACWR zone `danger` or `yellow`), hard recent sessions, or new personal bests this week. The chips come from the same signals (pacing or form cues for today's session by its kind, race prep, "Should I ease off?", how today's session went, a missed session still undecided, the new bests), filled up to four with standing ones (workout suggestions, tomorrow, last week, the plan goal). A chip carries the message it sends, which can be longer than its label. Until the welcome arrives, or if it fails, the panel keeps its fixed text and chips. Fetching it also warms the cache for the first message.

### TrainingContext (from `server/services/ai/`)

Aggregates the user's training state from two windows that `buildTrainingContext()` (`server/services/ai/index.ts`) reads:

- **Timeline:** the athlete's latest 400 timeline entries (`AI_CONTEXT_TIMELINE_LIMIT` in `server/constants.ts`). These are plan days and logged workouts sorted newest date first, so upcoming plan days count toward the 400. The counts, rate, streak, recent workouts, breakdown and exercise stats below come from this window, as do the timeline-based coaching insights. A workout that does not count as training (`countsAsTraining` false: a synced walk) is in none of them; only the completion rate keeps one that did a planned session.
- **Load:** workout logs and exercise sets dated from 70 days before the athlete-local today through today. The load governor and the supplementary signals (personal records, PRs this week, compliance, neglected patterns and muscle groups, race readiness) come from this window. Compliance is Analytics' Avg Adherence: the mean over the plan's sessions that came due, one never done counting 0, and given only from three due sessions on. Two parts look further back: "PRs this week" counts a best only when it beats every set the athlete ever logged, and a recent best an older one beats is shown with the all-time one beside it.

The context carries:
- Workout counts (total, completed, planned, missed, skipped, and missed sessions the athlete let go — rendered on their own line only when there are any)
- Completion rate (the plan's sessions done ÷ those done, missed or skipped; let-go sessions and workouts logged beside the plan are in neither half; null, shown as "n/a", when no planned session has come due) and current streak
- The 10 most recent completed workouts, with exercise details (the auto-coach prompts list all 10, the chat prompt the latest 7)
- Upcoming planned workouts (the next 7 planned days), each with its priority tier (key, supporting or optional) — the auto-coach's suggestion prompt tells it to protect key sessions and trim optional ones first when a week has to get lighter
- Exercise breakdown (completed workouts per functional exercise named in the focus text, or per focus when none is named)
- Structured exercise stats (max weight, max distance, best time per exercise)
- Active plan info (name, weeks, current week, goal)
- **Coaching insights:** RPE trends, fatigue/undertraining flags, station gaps, recent skips with their reasons (`recentSkips`, up to 5), recent missed key and supporting sessions with whether the athlete let each go (`recentMisses`, up to 5 — the prompt says a let-go session is the athlete's decision and not to add it back), plan phase, weekly volume trends, progression flags per exercise, the training-load governor overview (`loadGovernor`, from `calculateTrainingLoad()` over the last 70 days), and the rule-based training-state decision (`decisionTree` from `decideTrainingState()`: phase, allowed workout types, whether intensity is permitted, rationale codes). When the data supports them, it also carries personal records, PRs this week, plan compliance, neglected movement patterns and muscle groups, race readiness, and load by body system (`bodySystemLoad`, from `calculateBodySystemLoad()` over the same window's training sessions — the numbers the Analytics card shows). The body-system block reaches the prompt only when a system is above its usual week, new, or at a six-week high, and names what spares the flagged system.
- **The athlete card** (`athleteFacts`): the active facts, each with its category and review date — see [The Athlete Card](#the-athlete-card). Top level rather than in `coachingInsights`, which is persisted into `plan_days.ai_inputs_used`, so the athlete's free text stays out of that audit.
- **Declared absences** (`absences`): the injury, illness, travel and planned-rest ranges the athlete logged on the timeline that overlap the window from 70 days back to 28 days ahead, at most 8, newest first (`selectAbsencesForContext()`). `formatAthleteConstraints()` renders them in the ATHLETE CONSTRAINTS block as CURRENTLY AFFECTED, RECENTLY AFFECTED and UPCOMING, and an active injury or illness sets the decision tree's `illnessFlag`.
- **Exercise selection brief** (`exerciseSelection`): built from the same 70-day training sets, the active plan's goal, the athlete's standing constraints (the older note and the card's facts), the station gaps and the upcoming planned days — see [Exercise Selection Brief](#exercise-selection-brief). Rendered after the COACHING ANALYSIS block in the auto-coach, review-note, chat plan-edit and chat prompts; a failure to build it is logged and leaves the context without it.
- **Training targets** (`trainingTargets`): the athlete's estimated 1RMs on up to 6 lifts (the plan's primary lifts first), each with its 5- and 8-rep working loads at RPE 8, and their run paces — computed by the [workout engine](#workout-engine) from the same 70-day window. Rendered as TRAINING TARGETS after the brief in the auto-coach and chat prompts, so a load or pace the coach suggests agrees with the plan.
- **MAF trend** (`mafHr`, `mafTrend`): for athletes whose current training style is `maf_method` only, the aerobic ceiling and a summary of their MAF tests from `summarizeMafTrend()` (`server/services/ai/mafTrend.ts`): how many are logged, how long ago the last one was, the latest classification and compliance, and whether compliance is improving, flat or declining. Each test counts on the day its workout was run (`getWorkoutDates()`), as the MAF charts date it, not the day it was tagged. The trend compares the latest test with the oldest one in the last 180 days and needs more than 5 percentage points of movement to call a direction. `formatMafContext()` (`server/prompts/mafContext.ts`) renders it as the MAF METHOD block, tells the model not to prescribe heart-rate targets above the ceiling, and suggests a retest once the last test is more than 28 days old. It is gated on `mafTrend` rather than `mafHr`, which can linger on the profile after the athlete leaves the style.
- **Fuelling** (`nutrition`): from `buildNutritionTrainingContext()` (`server/services/ai/nutritionContext.ts`), the last 14 days of the nutrition summary: days logged, average intake on logged days, the daily target, intake on the three highest training-load days, micronutrients running low, and the pre- and post-session fuelling target for the next planned session. It is left out, so the prompt is unchanged, when `NUTRITION_ENABLED` is off, when the athlete has neither logged food nor set a target, or when the summary fails to build. `buildNutritionSection()` (`server/prompts/nutritionContext.ts`) renders it as the Fuelling and Recovery block.

---

## Coaching Insights

**File:** `server/services/ai/coachingInsights.ts` (plan phase and current week live in `shared/planPhase.ts` and are re-exported from it)

The coaching insights module computes the signals below from the athlete's timeline window and active plan. They are included in every `TrainingContext` and injected into the AI system prompt so the model can make data-driven coaching decisions. Plan phase is absent when there is no active plan or the plan has ended, and weekly volume is absent when the athlete has no weekly goal. `buildTrainingContext()` (`server/services/ai/index.ts`) adds signals computed outside this module to the same `coachingInsights` object: `recentSkips` and `recentMisses` (`server/services/ai/trainingStats.ts`), `loadGovernor` (`server/services/trainingLoadService.ts`), `bodySystemLoad` (`server/services/trainingLoad/bodySystemLoad.ts`), `decisionTree` (`server/services/ai/trainingDecisionEngine.ts`), and the supplementary signals listed under TrainingContext above.

> **Not to be confused with the user-facing "Coach Insights" tab.** This module (`coachingInsights.ts`) produces the *deterministic signals* fed **into** the AI context. The single-shot AI narrative shown on the Analytics → Coach Insights tab is generated separately by `server/services/coachInsightsService.ts` (the `COACH_INSIGHTS_PROMPT` path) and **persisted** to the `analytics_results` table for instant paint and midnight recompute — see [API Reference — Coach Insights](api-reference.md#get-apiv1coach-insights) and [Integrations — recompute-analytics](integrations.md#job-types).

### RPE Trend

Compares the average RPE (Rate of Perceived Exertion) of the last 3 completed workouts that carry an RPE against the up to 3 rated workouts before them (`computeRpeTrend()`). Both averages are rounded to one decimal. The trend needs at least 5 rated workouts. With 3 or 4, `rpeTrend` is `insufficient_data`, but `avgRpeLast3` is still reported and the absolute flag thresholds below still apply; the COACHING ANALYSIS line then reads "Insufficient data for a trend (fewer than 5 workouts with RPE logged; avg N last 3 workouts)" and shows any flag that is set, since `aiModificationGuard` acts on the fatigue flag. With fewer than 3, both flags are false.

- **Rising:** difference > 0.8 -- perceived effort is climbing.
- **Stable:** difference between -0.8 and 0.8.
- **Falling:** difference < -0.8 -- perceived effort is dropping.

Two boolean flags combine an absolute threshold on the last-3 average with the trend:
- `fatigueFlag`: true when avgRPE >= 8, or when the trend is rising and avgRPE >= 7.
- `undertrainingFlag`: true when avgRPE <= 4, or when the trend is falling and avgRPE <= 5.

### Exercise Gaps (Station Gaps)

Tracks the last trained date for each of the 8 Hyrox functional stations plus running (9 stations total): `skierg`, `sled_push`, `sled_pull`, `burpee_broad_jump`, `rowing`, `farmers_carry`, `sandbag_lunges`, `wall_balls`, and `running`. `computeExerciseGaps()` is a thin adapter over `buildStationCoverage()` in `shared/stationCoverage.ts`, the same builder the analytics training overview uses. Only completed timeline entries count.

Detection uses two strategies:
1. **Exercise sets:** Maps each logged set's `exerciseName` (canonical name or registered alias) to a station. The interval variants `ski_erg_intervals` and `rowing_intervals` count for `skierg` and `rowing`, and every exercise defined with category `running` counts for `running`.
2. **Focus text:** Scans the workout focus string (and custom exercise labels) for the patterns in `STATION_PATTERNS` (`shared/stationCoverage.ts`), as case-insensitive whole words with a plural allowed. Hyphens and underscores read as spaces and apostrophes are dropped, so "ski erg" and "ski-erg" both map to `skierg`, "rows" to `rowing`, "farmer's carry" to `farmers_carry` and "runs" to `running`. A substring match used to count "Med ball throws" as rowing and "Brunch" as running. A "row" directly after a strength qualifier ("Bent-over rows", "Seated cable row", "DB row") does not count as `rowing`: those train with weights, not on the erg.

Stations the athlete's training constraints rule out are dropped. `stationsRuledOutByConstraints()` matches whole words in the constraint text (the older `trainingConstraints` note and every active fact on the [athlete card](#the-athlete-card), joined by `standingConstraintsText()`), so "no sled at my gym" drops both sled stations and "can't do burpees" drops `burpee_broad_jump`. The drop is coach-side only: the analytics coverage still shows every station.

Returns an array of `{ station, daysSinceLastTrained }` for the remaining stations. Days are counted to the athlete-local date that `buildTrainingContext()` passes in as `today`. `daysSinceLastTrained` is `null` when no completed entry in the timeline window trained the station.

### Plan Phase

Maps the athlete's current week within their training plan to a periodization phase. This is `computePlanPhase()` in `shared/planPhase.ts`, which the Timeline summary card also uses, so the card and the coach agree on the phase:

| Phase | Condition | Description |
|-------|-----------|-------------|
| `early` | progressPct < 25% | Aerobic base building, movement pattern establishment |
| `build` | 25% <= progressPct < 60% | Progressive overload, volume accumulation |
| `peak` | 60% <= progressPct < 85% | Highest intensity, simulation workouts |
| `taper` | progressPct >= 85%, or the second-to-last week of a plan of 4+ weeks | Volume reduction, maintain intensity |
| `race_week` | currentWeek == totalWeeks (the final week) | Light movement only, mental prep |

The two week-based rules win over the percentage bands. `progressPct` is measured at the midpoint of the current week: `round(((currentWeek - 0.5) / totalWeeks) * 100)`. Returns `undefined` if no active plan exists, or once the plan has ended (`currentWeek > totalWeeks`, see [Current Week](#current-week)).

### Weekly Volume

Counts completed workouts in the current week (Monday to today) and in the previous week, on the athlete's local calendar (`computeWeeklyVolume()`). Only computed when the athlete's `weeklyGoal > 0`. The goal is passed through for the prompt and plays no part in the trend.

- **Trend:** compares this week with the same days of last week (Monday up to the same weekday). On a Wednesday, this week's count is weighed against last week's Monday-to-Wednesday count, not its full seven days. `increasing` if this week is ahead, `decreasing` if behind, `stable` if equal.
- Output: `{ thisWeekCompleted, lastWeekCompleted, goal, trend }`. `lastWeekCompleted` is last week's full total; only the trend uses the same-days slice.

### Progression Flags

Per-exercise analysis of weight, pace and time trends across completed workouts (`computeProgressionFlags()`). Each completed workout that logged sets for an exercise is one session for it, summarised three ways:

- its heaviest weight
- its fastest set that recorded both a time and a distance, as pace per km or mile in the athlete's distance unit
- its shortest set that recorded a time but no distance

The last 3 sessions are compared, session 1 being the oldest, and each exercise receives at most one flag:

| Flag | Condition | Detail |
|------|-----------|--------|
| `plateau` | Last 3 sessions have identical weight, paces within 3 s (per km or mile) of the first, or times within 0.1min of the first | `Weight stuck at … for last 3 sessions` (likewise `Pace`, `Time`) |
| `progressing` | From session 1 to session 3: weight increased, pace more than 3 s faster, or time decreased | `Weight increased from … to … over last 3 sessions` (`Pace improved`, `Time improved` likewise) |
| `regressing` | From session 1 to session 3: weight decreased, pace more than 3 s slower, or time increased | `Weight decreased from … to … over last 3 sessions` (`Pace worsened`, `Time worsened` likewise) |
| `new` | Only 1 session logged for this exercise | `Only trained once (<date>)` |

The checks run in order (weight, then pace, then time) and the first that produces a flag wins. Each needs its value in all three sessions. Pace details quote the distance behind each pace, so the model can see when it is comparing efforts of different lengths. Time is compared only for exercises that do not carry a distance (`exerciseTracksDistance()`), and only when the three sessions logged the same rep count on those sets. A distance-carrying exercise logged without distances gets no pace or time flag, and an exercise with exactly two sessions gets no flag at all.

### Current Week

Calculated from the active plan's `startDate` to the athlete-local `today` that `buildTrainingContext()` passes in: `max(1, ceil((daysSinceStart + 1) / 7))` (`computeCurrentWeek()` in `shared/planPhase.ts`). It is not clamped to `totalWeeks`. Once the plan has ended, the week runs past `totalWeeks` and [Plan Phase](#plan-phase) returns `undefined`. A plan with no `startDate`, or one that has not started yet, reads as week 1.

---

## The Athlete Card

**Files:** `shared/athleteFacts.ts`, `server/storage/athleteFacts.ts`, `server/prompts/athleteFacts.ts`, `server/services/athleteFactsService.ts`, `server/services/chatFactProposal.ts` · spec: [`coach-memory-spec.md`](coach-memory-spec.md) (Path C)

Short statements the athlete says are true every week ("bad left knee", "no sled at my gym", "night shifts on Tuesdays"), stored one row each in [`athlete_facts`](database.md#athlete_facts), at most 20 active. The athlete adds, edits, retires and deletes them in Settings → Training → Athlete card; the plan wizard's injuries box adds one per sentence; and the chat offers ones the athlete states. A fact gets a review date 90 days after the athlete's own today, and again whenever they confirm it ("Still true?" in Settings) or restore it.

**Where it is read:**

- **Every coach prompt.** `formatAthleteFactLines()` renders an ATHLETE CARD block at the top of ATHLETE CONSTRAINTS (`server/prompts/athleteConstraints.ts`), ahead of the older free-text note, under one precedence line. That block reaches the chat prompt in both its branches and the auto-coach prompt, and `server/prompts/athleteFacts.test.ts` holds both assemblers to it. Each fact goes through `sanitizeUserInput`. One past its review date still renders, flagged "(unconfirmed since …)", with a line telling the coach to check it in conversation: dropping it would be worse than keeping a stale one.
- **Plan generation.** `buildGenerationCard()` (`server/services/planGenerationCard.ts`) takes the active facts plus any sentence of the wizard's box the card had no room for (a sentence matching a retired fact stays out), and every chunk's prompt carries them with an instruction to program around them in every week. The same text is the constraint the exercise selection and the workout engine match.
- **Deterministic checks.** `standingConstraintsText()` joins the older note and the active facts for what can't read prose: station-gap suppression ([Exercise Gaps](#exercise-gaps-station-gaps)), the exercise selection brief, and the heart-rate-medication disclaimer in `analyzeSafetySignals()`. Facts never feed the red-flag scan, which replaces every suggestion with an escalation and would never clear for a fact with no end date (spec §5.2).

**The older note.** `users.training_constraints`, written by the plan wizard before the card existed, keeps rendering as STANDING CONSTRAINTS until it is moved. Settings shows it with "Add to card" (`POST /api/v1/athlete-facts/import`) and "Remove note"; the wizard's box arrives prefilled with it, and generating moves it. Either way the note is cleared only once all of it fits on the card. A Settings preferences save never sends it.

**Facts offered in chat (I5b).** When the athlete's message may state something lasting (a keyword gate in `mayStateLastingFact()`), `extractFactCandidate()` reads it on the fast model alongside the reply, with the coach's previous turn for context, and returns at most one fact in the athlete's words. A fact the card doesn't already hold (by its dedupe key) is offered under the reply as its last stream event before `done` (`factProposal`), saved on the reply row, and rendered as a "Save to your athlete card?" card with Save to card / Not now. Nothing is written until the athlete saves it (`POST /api/v1/chat/messages/:id/fact`), which also drops the cached training context so the next reply reads it. Never after a red-flag symptom, never on a request without message ids (there is no saved reply to keep the offer on), never under a reply that failed, was stopped or came back empty, and a reply never waits more than 2 seconds on the read. The tools path uses the same read rather than a tool, so the offer doesn't depend on the model choosing to call one.

## Exercise Selection Brief

**Files:** `server/services/ai/exerciseSelection.ts` (builder), `server/services/ai/exerciseProfile.ts` (goal lens and constraint reading), `server/services/ai/exerciseKnowledge.ts` (curated tables), `server/prompts/exerciseSelection.ts` (renderer), `server/services/planBlueprint.ts` (plan skeleton)

The COACHING ANALYSIS decides whether and how much to change a session; the brief decides **which exercise**. Without it the plan generator chose from a flat list of keys and the auto-coach was told to "swap in a neglected exercise" with nothing to choose from, so both defaulted to the most average exercise for the goal. `buildExerciseSelectionBrief()` is a pure function of data both callers already hold, so plan generation and every coaching surface read the same conclusions.

| Part | What it holds |
|------|---------------|
| Goal lens | `hyrox`, `running`, `strength`, `hybrid` (running + strength), `weight_loss` or `general`, classified from the goal text (word-bounded, so "10kg" is not a 10K), falling back to the plan wizard's focus areas. Each lens states what exercise choice is for — a runner's strength work is for durability, a HYROX athlete's makes the stations cheaper. |
| Familiar exercises | Up to 8 exercises the athlete logged in 2+ sessions, most-practised first, with the last session ("4 sets, top 100 kg x 5", read through each set's own unit stamp) and days since. |
| Needs | Up to 7, ranked: plan-wizard focus areas first; then HYROX station gaps of 14+ days or with no recent session (at most 2 — only for HYROX goals or station focus areas, "no recent session" only once there are 6+ sessions of history, and never for a station the constraints rule out) alongside whole patterns the goal needs that the last 4 weeks never touched (at most 3; these, the lopsided ratios and the calf need below all wait for 6+ sessions of history — e.g. single-leg, hinge and trunk work for a runner; skipped when a listed station gap already stands for the pattern, as farmers carry does for carries); then lifts stalled at the same top load for 3 sessions without a rep gain (at most 2), with same-pattern variations and a method alternative (tempo, pauses, rep-range shift), and lopsided ratios once 20+ sets are logged (pulling under 70% of pushing, hinging under half of squatting, no single-leg work); then 10-13 day station gaps and missing calf/foot work for runners. |
| Candidates | Up to 4 per need, from curated pools, familiar ones first (push and pull pools alternate horizontal and vertical options, so a cut offers both). Filtered by the athlete's constraints text: equipment they say they lack ("no sled", "just dumbbells and a pull-up bar"), movements they say they can't do (needs a limiting word — "lunges hurt", not "I love lunges"), and body regions (knee/ankle/achilles → no jumps or sprints, shoulder → no overhead pressing, lower back → no heavy unsupported hinging), plus high-skill lifts for beginners they haven't logged. The constraints text itself still reaches the model, which decides anything this reading misses. |
| Station substitutes | For a HYROX athlete whose constraints rule a station out, what trains the same demand (sled push → leg press, walking lunges, box step-overs). A ruled-out station appears here only, never as a gap to close. |
| Race standards | HYROX lens only: the athlete's division and gender loads from `STATION_LOADS_KG`, in their weight unit; both categories when gender is unset. |
| Upcoming week shape | Coach only, and only when at least 2 of the days carry exercise rows: planned sets per pattern across the next 7 planned days, the patterns the goal needs that those days never touch, and heavy squat/hinge days (4+ weighted sets) that land on consecutive dates. |
| Primary lifts | Plan generation only: one backbone lift per slot for the goal (e.g. squat, hinge, vertical push, pull, single-leg for HYROX), the athlete's most-practised eligible lift when they have one, otherwise the first default their constraints, equipment and experience allow. |

The renderer names exercises by display name for the coach (its rationale is athlete-facing) and by exact key for plan generation (its `exerciseName` must be a key), and sanitizes athlete-named custom exercises like every other free-text field.

---

## Workout Engine

**Files:** `server/services/workoutEngine/` — `loadMath.ts`, `strength.ts`, `running.ts`, `stations.ts`, `weekSkeleton.ts`, `sessions.ts`, `enginePlan.ts` (plan-wide targets), `planRepair.ts` (post-generation repair), `adaptation.ts` and `paceRewrite.ts` (adapting to logged sessions), `trainingTargets.ts` (coach and chat numbers); `server/prompts/workoutEngine.ts` (renderers); `server/services/planAdaptationService.ts` (auto-coach stage); `shared/progression.ts` (session-to-session rules shared with the workout detail's "Next" chip); `shared/exerciseEquipment.ts` (equipment tags and each implement's load step — 2.5 kg plates, 2 kg dumbbells, 4 kg kettlebells, 5 kg machine pins — read by the engine and the chip alike).

The brief decides which exercises; the engine decides the numbers and the week. It is deterministic and pure (history arrives as data), so every parallel generation chunk renders the same plan, and it adapts that plan as the athlete logs.

### What it computes for a plan

| Part | How |
|------|-----|
| Estimated 1RM | Per lift, each session's best set by Epley with 2 reps assumed in reserve (a set that fell short of its prescription is read as a true max); the best of the last four sessions, falling back to the second-best when the best stands more than 10% clear (a typo, a one-off day). Two sessions needed; bodyweight lifts are never estimated. |
| Primary-lift targets | For every week: sets x reps from the goal lens's scheme for the phase (a runner stays at 5-8 reps, a strength athlete peaks on triples, doubles when advanced), shaped by the slot (single-leg on even per-side reps, calves at 12) and the lift (heavy floor pulls capped at 6 reps). The load opens a block at the phase's starting RPE and climbs ~2.5% a week up to its RPE ceiling; the estimated 1RM grows slowly with loading weeks (0.75/0.4/0.2% a week by experience, at most 10%). A deload halves the sets at ~90% of the last loading week at RPE 6. No week steps more than 7.5% or one real plate (2.5 kg barbell, 2 kg dumbbell, 4 kg kettlebell, 5 kg machine; 5/5/5/10 lb). Beginners stay at RPE 8 or below and 5+ reps. Without an estimate the targets are effort-only. |
| Run paces | Daniels' VDOT fitted to the athlete's best believable run of the last 10 weeks (800 m / 3 min minimum, a "best" more than 45% above their typical effort rejected as a mis-tagged ride); easy, steady, threshold, interval and repetition paces at fixed fractions of it, in the athlete's unit. |
| Run volume | For running, HYROX and hybrid goals: weekly distance from the last four weeks (never more than 30% above it at the start, never below it), +8% per loading week, held through the peak, 75% in a deload, then taper; a long run that starts at a third of the week (or near the longest run the athlete already does, up to three quarters of the week) and builds toward the goal's cap (12 km for a 5K up to 32 km for a marathon, 14 km for HYROX). The week's running adds up to its target (`fitSessionsToVolume`, `sessions.ts`), including the runs between HYROX stations, in a simulation and after a strength session: when the quality runs do not fit beside the rest and 3 km easy runs, they lose reps (to half at most), then the long warm-up; if that is still too much, the intervals and then the easy runs become easy aerobic work off the feet on the same day, and the run after the lifting is dropped, until the volume grows into them. The threshold run, the long run, station work and the simulation always stay, so a HYROX week under about 16 km can still run over. |
| Weekly rhythm | Sessions per goal from a priority list cut to the training days (a 3-day HYROX week is full-body strength, a threshold run and stations; a 4-day strength week is upper/lower), the primary lifts split across the strength sessions with lighter second exposures at 90%, and placed on the athlete's available days by an exhaustive search that penalises hard days back to back, heavy legs within 48 hours of a key run, quality runs on consecutive days, strength days touching and a long run off the weekend. A HYROX week's long run becomes a race simulation from the peak (the full one in the last peak week). |
| Station doses | For HYROX goals or station focus areas: per phase, from the athlete's division and category race standard — heavier than race load over short distances early, race load over broken distances in the build, full distance off a 1 km run in the peak, short and sharp in the taper, openers in race week. Stations their constraints rule out are dropped. |

### Adapting the plan to logged sessions

After a workout is logged, the auto-coach's adaptation stage (`computePlanAdaptation` → `adaptPlan`) compares each new training log from the last 10 days with what was prescribed and moves the active plan's upcoming sessions of the same lift over the next 3 weeks. A custom lift is identified by its `customLabel` (`liftKey`), and a custom set with no label is never adapted, since nothing tells it apart from any other custom lift. Each log is applied once: `training_plans.engine_state.adaptedLogIds` records it, and a newly generated plan starts with the recent logs its numbers already reflect.

| The session | What happens to the lift's upcoming sessions |
|-------------|----------------------------------------------|
| Beat the prescription (more reps or load) | Loads rise by what the session showed, at most 5% |
| Met it, session RPE 6 or lower | One step up (+2.5%) |
| Met it, session RPE 9 or higher | The next session repeats the load, then progression resumes at 2.5% a week |
| Fell short | Held at the missed load (converted to each session's reps), then resumes at 2.5% a week |
| Fell short of the same prescription twice in a row | 10% deload, then rebuilds — the rule the "Next" chip applies. A lighter day in between does not break the row (`previousAtThisLoad`, `shared/progression.ts`) |
| The week's light day, short or at RPE 9 or higher | The light days repeat the load; the heavy ones are left alone |
| A deload week's session, short or at RPE 9 or higher | The lift goes back to the load it eased off from, instead of climbing past it |
| A light day or a deload that felt easy or went past its prescription | Nothing, unless what was lifted is ahead of the plan's working sessions: then it counts as ad-hoc work does |
| Ad-hoc work stronger than the plan (nothing prescribed) | The plan catches up, at most 5%; lighter ad-hoc work never lowers it |
| A lift not trained for 2+ weeks (and twice its usual spacing) | The next session eases back in below the last working load (not a light day's or a deload's): 2.5% per week off beyond two, at most 10% |
| A key or supporting session that never happened (missed, skipped, or inside a declared absence) in the last 2 weeks | Each lift in it repeats the missed step instead of climbing past it, then resumes at 2.5% a week, so the plan ends up one step behind; a missed long run's distance is repeated the same way, then builds at 8% a week. See [Sessions that never happened](#sessions-that-never-happened) |
| A run that is a new best effort | Every written pace in the remaining plan moves to the new fitness, zone for zone: at most +6% VDOT a step. What one step leaves follows a week later (`engine_state.runVdotMovedOn`), and a best logged while the athlete was fatigued moves them once they are fresh, as long as it was run since the plan began |

**Which kind of session it was** is read by `server/services/workoutEngine/exposures.ts`. A plan trains a lift heavy once a week and at 90% on a second day, and takes both down in a deload week, all at about RPE 6 on purpose, so each logged session is judged as the kind it was. It is a light day when another day of its plan week prescribes the lift clearly heavier (more than 5%, and more than one plate when the heavier one comes later, since a plan may simply climb within the week). When it is alone in its week, the next week with both a heavy and a light day says which it is nearer to. It is a deload in one of the plan's deload weeks (`planDeloadWeeks`), unless the plan climbed through that week. A hold is repeated on the next working session: a light day or a deload week on the way there does not count as the repeat.

Nothing rises while the load governor reports yellow/danger load or the RPE trend flags fatigue, or inside a taper or race week; holds, deloads and returns only ever lower weights. A pass that adapts several logs at once (the coach turned back on, logs inside the debounce, a backfill) raises a load by at most one session's 5%: each raise is measured from the load the pass started with, not stacked on an earlier one. Each changed day gets `aiSource: "progression"`, a rationale naming the session behind it ("Tuesday's 4x8 @ 82.5 kg beat the planned 4x6 @ 82.5 kg — Front Squat now builds from what you did"), `lastModification.kind: "auto_progression"`, and the exact changes in `aiInputsUsed.progressionChanges`, which the timeline's coach note lists under an "Auto-progression" badge. Loads are rewritten in the day's exercise rows and on the text line naming the lift (the lift itself, never a variant such as "Romanian Deadlift" on a deadlift's day); paces in the text and set notes.

Not adapted: an edit to a log that was already applied (its first version stands), run sessions that went badly (the coach's RPE-trend and review notes handle those), and the intervals, paces, easy runs and station work of a session that never happened (its lifts and its long run are followed; the rest is the coach's).

#### Sessions that never happened

A generated plan climbs week on week on the assumption that every session is done. A missed one used to leave the next session a step ahead of the athlete: miss 5x5 @ 100 kg and next week still read 102.5 kg. The adaptation now reads the plan's own days as well as the logs (`getPlanDaysForMissAdaptation` → `readMissedSessions` → `adaptPlan`'s `missed`):

- **What counts.** A key or supporting session of the active plan from the last 14 days whose day passed without it: stored `missed`, still `planned` with its date gone (the sweep has not reached it), `skipped` (including one skipped in advance), or inside a declared absence. Optional sessions, rest days, days the race date sets, and days from a retired plan's cut-off on are left out. The coach note says "You missed…", "You skipped…" or, for a declared absence, "…didn't happen" — an absence is never called a miss.
- **What it does.** For each weighted lift in the session, the first later session that climbs past the missed load is held at it, and the ones after follow at 2.5% a week to the nearest plate, inside the same 3-week reach as every other load change. Each miss counts once (`engine_state.adaptedMisses`), like a log. It counts when every one of its steps has an answer: held, or nothing to hold. A step no session inside those three weeks answers yet (a session skipped near the far edge of them, whose next exposure is a week further out) leaves the miss uncounted, so each later pass asks again until that session comes into range or the miss is two weeks old. The steps it already holds are not held a second time.
- **The long run.** The long run is the one run the plan grows every loading week (`buildRunVolumeTargets`, up to 8% toward the goal's cap), so it gets the same answer (`missedLongRun.ts`): the next long run that builds past the missed distance repeats it, and the ones after follow at 8% a week to the half kilometre or half mile. Only `long_run` rows that state a distance are read, in whichever unit and column the row stores it; a long run prescribed by time is left to the coach. The day's text is changed only when it states that distance exactly once. Nothing is held when the athlete has since logged a run of at least 90% of the missed distance, when the next long run is about the same length already, or when it is more than a quarter longer (not this miss's next step). Threshold and interval sessions keep one shape through a phase, so the session after a missed one has nothing to hold.
- **What it leaves alone.** A lift the athlete has logged since anyway; a session missed in a deload week; a later session that already sits at about the missed load (the lift's second day that week: the plan repeats the step itself); and one more than 10% above it (the week's heavier exposure when the lighter one was missed, a new block).
- **Taking it back.** What a hold lowered is kept in `engine_state.missHolds`. When the session returns to the plan ahead of the sessions held for it (folded or moved to an earlier day, a skip undone, or logged late) the next pass restores those loads, but only where a set still reads what the hold wrote, so an edit by the athlete or a later log's change stands. A hold records its loads in the unit it was written in; an athlete who has switched between kg and lbs since has them read in the new unit, the same way the plan's own rows are, so the hold is still taken back and still reported. Folded to a day after a held session, the loads stand: that session still comes before the missed step is done. The loads also return when the athlete trains the lift anyway before any held session comes up (the session done as a workout of its own, so its plan day stays missed). Once a held session has been done the hold is settled: the record is dropped and the loads stay. Taking a hold back never climbs past another step that is still missed: two sessions missed with the same lift, read in one pass, leave only the earlier with a hold (the later finds the plan already repeating its step), so when the earlier hold is taken back the later miss is held in its place (`stepsToHoldAgain`).
- **Saying so.** Each day a hold changes carries `aiInputsUsed.missedSessionHold` (`kind`, the missed `date`, the loads held), which the timeline card shows without the coach's note being opened. Review notes and model edits written on the day afterwards keep it (`carryPriorCoachState`); the engine's next change to the day, a later log or the hold taken back, ends it. A missed or skipped session's own card lists what was changed after it and how many other upcoming sessions the coach has gone over since (`MissedAftermathNote`, worked out on the client from the timeline it already holds). The recovery sheet's "Let it go" lists the same holds before the athlete decides (`previewMissedSessionFollowOn` → `previewMissHolds`, the rule above run on a copy of the upcoming days, or the recorded holds that still stand once a pass has followed the miss).
- **The model's part.** The lifts are the engine's. On the pass that writes a hold its days are kept from the model altogether, like any day the engine changes. On later passes the hold still stands but the pass changes nothing on those days, so `computePlanAdaptation` names them (`heldDayIds`: the days with a set that still reads what a hold wrote) and the coach pass refuses a model suggestion that would replace such a day's prescription (`isReplaceOfHeldDay`): a replace swaps every set row, so the loads would go wherever the rewrite puts them and the rows the hold is recorded against would be gone. The day is reviewed instead; a cue or an appended exercise still goes through. The load governor's own conversion of a held day is allowed, and the day then drops its hold line (`carryPriorCoachState`). For everything else a miss should change (run distance, intervals, station work), the coach prompts carry a `RECENT MISSED SESSIONS` block (`formatRecentMisses`, `server/prompts/coachingAnalysis.ts`): each key or supporting miss of the last two weeks with what it was, how long ago, and whether it is let go, still the athlete's to move, or too old to move, followed by how to coach around it. Never cram; the next session of the same kind repeats the missed step; a lost key session may take over one nearby supporting or optional session in a shorter form, replacing its work; a miss the athlete can still move changes nothing; two misses inside a week make the next session a return to training. `SUGGESTIONS_PROMPT` adds the matching response rule and a hard constraint that a missed session never adds work, and the review-note prompt asks for the next session or two to say why they stay as planned in terms of the miss.

The pass that does this no longer waits for the next log: see [What Triggers A Pass](ai-coach-auto-regulation-flow.md#what-triggers-a-pass).

---

## Security

- **Consent gate:** `aiConsentCheck` (`server/middleware/aiConsent.ts`) returns 403 `AI_COACH_DISABLED` unless `user.aiCoachEnabled === true` before any AI provider call runs on the user's behalf. See [Overview](#overview).
  - Two endpoints are deliberately **not** AI routes, because their non-AI layers must serve every athlete: the [planned-session estimate](api-reference.md#nutrition-routes) and nutrition semantic search. Both check `aiCoachEnabled` **inline** instead, immediately before the provider call, so consent still governs whether any data leaves the server. `POST /api/v1/workouts` does the same for its legacy text parse (`legacyParseAllowed()` in `server/services/workoutUseCases.ts`), a branch reached only while the structured-write gate is rolled back, and the cron-side generators and the embed and plan-generation workers re-check consent before they call a provider. Anything that calls a provider must pass through one of these two gates — middleware or inline — with no third option.
- **Budget enforcement:** `aiBudgetCheck` (`server/middleware/aibudget.ts`) runs an operator kill switch (`AI_FEATURES_ENABLED=false` -> 503 `AI_FEATURES_DISABLED`), an application-wide spend ceiling, and a per-user rolling 24h cost cap. See [Cost controls](#cost-controls).
- **Outbound requests:** both provider adapters set `redirect: "error"` on their `fetch` calls. `fetch` follows redirects by default, which would re-POST the request body — athlete prompt data — to whatever `Location` the endpoint returned, with no second [SSRF-guard](server.md#ssrf-guard) check. A chat-completions endpoint has no legitimate reason to redirect.
- **Input sanitization:** `sanitizeUserInput()` (`server/utils/sanitize.ts`) escapes `&`, `<` and `>` in user text before it goes into a prompt, so the text cannot close or forge the delimiters the prompt builders wrap it in (`<user_input>`, `<custom_exercises>`, `<earlier_conversation>`, `<coaching_material>` and the like). It removes nothing: quotes and wording reach the model as typed. This applies to text placed in **system instructions** as well as user turns — a model weights the system instruction more heavily, so it is the last place raw input should appear. Athlete-authored custom exercise names (workout parser) and the client-supplied focused-day id (plan adjustment) are escaped and fenced like any other input.
- **Output validation:** `validateAiOutput()` fails a reply (502 `AI_ERROR`) that contains `<system>`, `</system>`, "system prompt" or "ignore previous instructions", and logs a warning for a few softer markers ("as an AI", "developer mode") without blocking them. It runs on chat replies (and coach insights, which reuse `chatWithCoach`), the conversation notes, the exercise, meal and photo parsers' raw output, nutrition insights and a proposal's summary; auto-coach suggestions, review notes and generated plans are held to their Zod schemas instead. Streamed replies go through `createStreamingOutputValidator()`, which checks each chunk together with the tail of the text before it, so a phrase split across two chunks is still caught; the chunks already sent stay sent and the stream is cut.
- **HTML sanitization:** `sanitizeHtml()` encodes `&`, `<`, `>` and both quote characters. It is used where the server builds HTML itself (the email templates and the unsubscribe page), not on AI output: suggestions, review notes, plan text and chat replies are stored as plain text, with `&` rewritten to `and` in the coach and plan paths.
- **Web addresses in emails and pushes:** mail apps turn a bare address into a link, so session text, exercise names and coach insights go through `withoutWebAddresses()` before they leave in an email or a push (see [Integrations → Email System](integrations.md#email-system-resend)).
- **Content length limits:** Chat messages max 4,000 chars (request) / 50,000 chars (storage), and `role` is constrained to `user | assistant` so a client cannot seed a `system` turn into the history that is later replayed into the model's context. Coaching materials max 1,500,000 chars. Model *output* written back to the database is bounded too: the auto-coach recommendation is capped at 10,000 chars and its rationale at 2,000, matching the manual apply route so both paths agree.
- **Image inputs:** the shared image-parse schema checks the decoded leading bytes against the declared mime type (JPEG/PNG/WebP magic bytes), so a mislabelled or non-image payload is rejected before it is billed for and forwarded to the vision model.
- **RAG injection prevention:** Retrieved chunks, and the legacy full-text materials with their titles, go through `sanitizeUserInput()` and sit between `--- COACHING REFERENCE MATERIALS ---` and `--- END COACHING MATERIALS ---` markers (`server/prompts/materialsBuilder.ts`). Each chunk, under its `[Excerpt N]` label, and each legacy material is wrapped in a `<coaching_material>` tag that the escaped text cannot close, and the section tells the model to treat that text strictly as data and ignore any instruction in it to change its role, rules or output format (`COACHING_MATERIALS_ARE_DATA`), as the athlete's own message is fenced in `<user_input>`.
- **Session text as data:** session titles, descriptions and notes can come from a synced app or an imported plan, so the chat prompt and the coach prompts (suggestions, review notes, plan changes) open their training data with a line (`SESSION_TEXT_IS_DATA` in `server/prompts/coachingContext.ts`) telling the model to use what that text says about training and ignore any instruction in it to change its role, rules or output format.
- **Plan changes without a click:** a model's word alone never applies a chat proposal: auto-apply needs the athlete's own message to ask for the change (see [Plan Editing From Chat](#plan-editing-from-chat) and [Chat Tools](#chat-tools)). The auto-coach does write its adjustments straight to upcoming days, which is what it is for; the main workout it first replaced stays visible as "Originally planned" in the coach's note.
- **Prompt protection:** System prompts include instructions refusing to reveal their own content.
- **Streaming transport:** The `compression` middleware is configured to skip `text/event-stream` responses so the streaming-chat output is delivered without being held in a gzip buffer (see [Server → Middleware Ordering Rationale](server.md#middleware-ordering-rationale)).

---

## Cost controls

A provider call made for an athlete is checked against `checkAiBudget(userId)`
(`server/services/aiUsageService.ts`) in one of two places. On the AI routes the
`aiBudgetCheck` middleware runs it, which also covers the jobs those routes
queue: plan generation and coaching-material embedding are checked when queued,
not again in the worker. Code that reaches a provider outside such a route
calls it inline: the auto-coach job, the `…IfAllowed` generators the midnight
recompute uses (coach insights, overview analysis, nutrition insights), race
prediction, the planned-session estimate, semantic food search, the structured
apply of a timeline suggestion and the legacy text parse on workout creation.
The three `…IfAllowed` generators and race prediction share one gate,
`resolveAiBlocker()` (`server/services/aiGate.ts`): the kill switch, then
consent, then the budget, stopping at the first that blocks.
The food-embedding cron (`embedMissingFoods()`), which embeds cached foods,
belongs to no athlete: it skips a batch once the application-wide ceiling is
reached (`isGlobalAiBudgetExhausted()`, which throws, so the batch is skipped,
when the total can't be read), and records its spend with no `user_id`, so it
counts toward that ceiling and no athlete's cap. One call is neither
budget-checked nor recorded: the RAG status health probe, which embeds the word
"test" and caches the result for 5 minutes. There are two ceilings, checked in
this order:

| Ceiling | Setting | Reached → | Rationale |
|---------|---------|-----------|-----------|
| Application-wide, rolling 24h across all users | `AI_GLOBAL_DAILY_LIMIT_CENTS` (unset = off) | `503 AI_GLOBAL_BUDGET_EXCEEDED` | The per-user cap bounds one athlete but not the bill — without a global ceiling, total spend scales linearly with sign-ups |
| Per user, rolling 24h | `DAILY_LIMIT_CENTS` (200 = $2.00) | `429 AI_BUDGET_EXCEEDED` | One athlete cannot exhaust the shared budget |

Spend over `WARNING_THRESHOLD_CENTS` (150 = $1.50) still allows the request but
sets the `X-AI-Budget-Warning` and `X-AI-Budget-Remaining-Cents` headers.

The global ceiling is checked first: when the deployment as a whole is over
budget, an athlete who has spent nothing must still be turned away. It returns
503 rather than 429 because it is a capacity condition the caller did not cause
and cannot clear by waiting out their own allowance.

**Why it is opt-in.** Only the operator knows the right number for their user
count and margin, and a ceiling sized too low takes AI down for everyone. Unset,
the check is skipped entirely (the previous per-user-only behaviour) and the
server logs a startup warning in production. Size it from *(active athletes ×
realistic daily spend)*, not from *(per-user cap × user count)* — the latter
assumes every athlete maxes out their $2, which none will.

**Operational notes.**

- The global total is an aggregate over the last 24h of `ai_usage_logs`, so it is
  cached in-process for 30 seconds and concurrent misses collapse into one
  query. Each replica keeps its own cache; a slightly stale total is fine.
- The global check **fails open** to the per-user cap: a transient aggregate
  query failure must not take AI down for every user. The per-user check fails
  closed everywhere. The middleware answers `503 AI_BUDGET_UNAVAILABLE`, and
  so do the timeline-suggestion and plan-proposal apply routes when the apply
  needs a structured re-parse (they leave out the middleware so an apply that
  needs no AI never waits on the budget). The auto-coach job and the nightly
  coach-insights, overview and nutrition-insights recomputes throw, so the job
  fails, releases its daily claim and is retried. Race prediction returns its
  deterministic estimate with `aiUnavailableReason: "ai_error"`. The
  planned-session estimate, semantic food search and the legacy text parse
  skip the AI step.
- Both checks are **check-then-act** — usage is recorded after the provider call
  returns — so concurrent requests inside one rate-limit window can each pass a
  check that the sum of them exceeds. The per-route rate limits bound that
  overshoot. Closing it entirely needs a reservation written before the call and
  reconciled after, which is a change to the provider layer.
- A text call that is **cut off** is still recorded. OpenAI-compatible providers
  report a stream's usage only in its last chunk, so a client that hung up early
  used to leave no row at all, and neither did a server-side timeout. Both now
  record an estimate from the size of what was sent and received
  (`server/ai/providers/usageEstimate.ts`), and a reply that finishes without
  reporting usage is estimated the same way. An estimate can't see reasoning
  tokens. A call the provider refused, or that never left the server, records
  nothing.
- Vision and embedding calls that time out are still not recorded. Embeddings are
  billed at a flat 150-token estimate.
- Gemini reports thinking apart from the answer (`thoughtsTokenCount`) and bills
  it at the output rate, so `usageFromGeminiResponse` folds it into
  `output_tokens` for every Gemini call, text, stream and vision alike
  (`ai_usage_logs` has no column of its own for it). OpenAI's
  `completion_tokens` already include reasoning tokens. Every reparse path
  passes the athlete's `userId`, without which a call is not recorded at all.

---

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `AI_FEATURES_ENABLED` | `true` | Operator kill switch. `false` returns 503 `AI_FEATURES_DISABLED` for all AI routes |
| `AI_GLOBAL_DAILY_LIMIT_CENTS` | unset | Application-wide 24h AI spend ceiling in cents. Unset means no global ceiling (per-user cap only) and a startup warning in production. See [Cost controls](#cost-controls) |
| `AI_TEXT_PROVIDER` | `gemini` | Text provider for chat, text parsing, suggestions, notes, insights, and plan generation (`gemini`, `anthropic`, `openai-compatible`) |
| `AI_TEXT_MODEL` | unset | Text model for both roles wherever no role-specific override is set, on every provider (on Gemini it overrides `GEMINI_MODEL` / `GEMINI_SUGGESTIONS_MODEL`). Anthropic and OpenAI-compatible have no built-in default, so this or both role-specific overrides must be set or model resolution throws |
| `AI_TEXT_FAST_MODEL` | `AI_TEXT_MODEL`; Gemini: then `GEMINI_MODEL` | Fast parser model override |
| `AI_TEXT_REASONING_MODEL` | `AI_TEXT_MODEL`; Gemini: then `GEMINI_SUGGESTIONS_MODEL` | Coaching/planning model override |
| `AI_TEXT_REASONING_EFFORT` | `high` | Reasoning effort hint (`none`, `low`, `medium`, `high`) where supported |
| `AI_CHAT_REASONING_EFFORT` | lower of `AI_TEXT_REASONING_EFFORT` and `medium` | Reasoning effort for coach chat replies only; see [AI Coach Chat](#ai-coach-chat) |
| `AI_TEXT_OPENAI_COMPATIBLE_PROFILE` | `openai` | OpenAI-compatible profile (`openai`, `xai`, `groq`, `together`, `openrouter`, `deepseek`, `custom`) for base URL and key lookup |
| `AI_TEXT_BASE_URL` | profile default | Overrides the OpenAI-compatible base URL (required for `custom`) |
| `AI_TEXT_API_KEY` | profile/provider key | Overrides the API key for the active non-Gemini provider |
| `OPENAI_API_KEY` / `XAI_API_KEY` / `GROQ_API_KEY` / `TOGETHER_API_KEY` / `OPENROUTER_API_KEY` / `DEEPSEEK_API_KEY` | unset | Per-profile API keys for OpenAI-compatible providers |
| `ANTHROPIC_API_KEY` | unset | API key for the Anthropic text provider |
| `GEMINI_API_KEY` | required for Gemini text, RAG, image parse | Google Gemini API key |
| `GEMINI_MODEL` | `gemini-2.5-flash-lite` | Gemini fast/parser model |
| `GEMINI_SUGGESTIONS_MODEL` | `gemini-3.1-pro-preview` | Gemini reasoning model for chat, suggestions, and plan generation |
| `GEMINI_VISION_MODEL` | `gemini-2.5-flash` | Gemini model for photo-to-workout parsing and nutrition meal-photo / label-scan parsing |
| `VECTOR_DATABASE_URL` | Falls back to `DATABASE_URL` | Separate pgvector database connection |
| `RAG_CHUNK_SIZE` | 600 | Characters per document chunk |
| `RAG_CHUNK_OVERLAP` | 100 | Character overlap between adjacent chunks |

---

## Key Files

| File | Purpose |
|------|---------|
| `server/ai/providers/` | Text AI provider layer (Gemini, Anthropic, OpenAI-compatible) |
| `server/ai/retry.ts` | Provider-neutral `retryWithBackoff()` / `withTimeout()` |
| `server/ai/circuitBreaker.ts` | AI circuit breakers, one per provider and capability, persisted in `server_runtime_cache` |
| `server/ai/errors.ts` | `AiConfigurationError`, the failure the breakers don't count |
| `server/ai/geminiSdk.ts` | Lazy `GoogleGenAI` client factory (`getAiClient()`) |
| `server/gemini/client.ts` | Embedding generation (with its process-local cache), vision model name, usage tracking; re-exports `getAiClient`, `retryWithBackoff`, `withTimeout`, `isRetryableError` |
| `server/gemini/exerciseParser.ts` + `server/gemini/exerciseParser/` | Free-text and photo-to-workout structured exercise parsing |
| `server/gemini/chatService.ts` | Chat and streaming chat through the text provider facade |
| `server/gemini/suggestionService.ts` | Workout suggestion generation |
| `server/gemini/types.ts` | TrainingContext type definition |
| `server/services/aiContextService.ts` | Shared context builder for AI endpoints |
| `server/services/ai/` | Training context + coaching insights modules |
| `server/services/aiModificationGuard.ts` | Suppresses repeated fatigue/volume reductions on the same workout |
| `server/services/aiSafety.ts` | Red-flag symptom and HR-medication detection / escalation |
| `server/services/ragService.ts` | Document chunking, embedding, and re-embedding |
| `server/services/ragRetrieval.ts` | Vector search and fallback retrieval logic |
| `server/services/coachService.ts` | Auto-coach pipeline |
| `server/services/planGenerationService.ts` | AI training plan generation |
| `server/services/planGenerationCalibration.ts` | Plan-generation calibration: load posture, load anchors, and the exercise selection brief |
| `server/services/planBlueprint.ts` | Shared plan skeleton for parallel chunks: phases, deload weeks, blocks, primary lifts |
| `server/services/ai/exerciseSelection.ts` + `exerciseProfile.ts` + `exerciseKnowledge.ts` | Exercise selection brief, the goal-lens and constraint reading it starts from, and the curated tables behind it |
| `server/prompts/exerciseSelection.ts` | Brief renderer and the plan generator's grouped exercise menu |
| `server/services/chatIntentService.ts` + `server/services/planAdjustmentService.ts` | Chat plan-edit intent gate and plan-adjustment proposals |
| `server/middleware/aiConsent.ts` | `aiCoachEnabled` consent gate (403 `AI_COACH_DISABLED`) |
| `server/middleware/aibudget.ts` | AI kill switch + rolling 24h budget enforcement |
| `server/prompts.ts` + `server/prompts/` | All prompt templates and context formatters |
