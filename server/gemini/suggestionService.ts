import type { CoachNoteInputs, PlanDayPriority, WorkoutSuggestion } from "@shared/schema";
import { getStoredDistanceUnit } from "@shared/unitConversion";
import { formatMinutes, minutes } from "@shared/units";
import { z } from "zod";

import { AiConfigurationError } from "../ai/errors";
import { generateJsonText } from "../ai/providers";
import { AppError, classifyAiError, ErrorCode } from "../errors";
import { logger } from "../logger";
import { SUGGESTIONS_PROMPT } from "../prompts";
import { formatAthleteConstraints } from "../prompts/athleteConstraints";
import { formatCoachingAnalysis } from "../prompts/coachingAnalysis";
import { formatCompletionRate, relativeDayLabel, SESSION_TEXT_IS_DATA } from "../prompts/coachingContext";
import { formatExerciseSelectionBrief } from "../prompts/exerciseSelection";
import {
  formatExerciseSetsForPrompt,
  type PromptExerciseSet,
} from "../prompts/exerciseSetFormatter";
import { formatMafContext } from "../prompts/mafContext";
import { buildNutritionSection } from "../prompts/nutritionContext";
import { priorAiContextParts } from "../prompts/priorAiContext";
import { formatTrainingTargets } from "../prompts/workoutEngine";
import { ampersandsToAnd, formatZodIssues, sanitizeForLog, sanitizeUserInput } from "../utils/sanitize";
import type { TrainingContext } from "./types";

export interface SuggestionPromptOptions {
  promptPrefix?: string;
  promptSuffix?: string;
  systemInstructionAppendix?: string;
}

export interface UpcomingWorkout {
  id: string;
  date: string;
  focus: string;
  mainWorkout: string;
  accessory?: string;
  notes?: string;
  exerciseDetails?: PromptExerciseSet[];
  aiSource?: "rag" | "legacy" | "review" | "load_governor" | "progression" | null;
  aiRationale?: string | null;
  aiNoteUpdatedAt?: string | Date | null;
  aiInputsUsed?: CoachNoteInputs | null;
  /** Key, supporting or optional — how much the session matters to the plan. */
  priority?: PlanDayPriority | null;
  /** Set by the race date (race, shakeout, recovery): shown, never rewritten (AI29). */
  raceDerived?: boolean;
}

export type { WorkoutSuggestion };

export const workoutSuggestionSchema = z.object({
  workoutId: z.string(),
  workoutDate: z.string(),
  workoutFocus: z.string(),
  targetField: z.enum(["mainWorkout", "accessory", "notes"]),
  action: z.enum(["replace", "append"]),
  // Bounded to match the manual apply route (applyTimelineSuggestionSchema in
  // shared/schema/types/coachRequests.ts). Without a max, the queue path wrote unbounded model
  // output straight into plan_days while the manual path capped it — the same
  // content reaching the same column under two different rules.
  recommendation: z.string().max(10_000),
  rationale: z.string().max(2_000),
  priority: z.enum(["high", "medium", "low"]),
});

/**
 * The two coach calls below used to catch every failure — provider, breaker,
 * timeout, an unreadable reply — and return `[]`. That is also the model's own
 * answer "nothing to change", so during an outage the auto-coach wrote "the
 * plan still fits" notes it never evaluated, the job completed with no retry,
 * and a manual request got a 200 with nothing in it. A failed call now throws
 * an AppError, or the AiConfigurationError itself when this deployment cannot
 * make the call at all; `[]` only ever means the model looked and found
 * nothing. AI8 (CODEBASE_ANALYSIS_2026-10-03)
 */
function coachCallFailure(error: unknown, label: string): AppError | AiConfigurationError {
  // Already classified: an unreadable reply, logged where it was read.
  if (error instanceof AppError) return error;
  // The label is one of this file's two fixed call names, no user data.
  // bearer:disable javascript_lang_logger_leak
  logger.error({ err: error }, `[gemini] ${label} error:`);
  // No key, no model for the role, AI switched off: every retry fails the same
  // way. Passed on as it is, so the auto-coach can tell it from an outage and
  // complete instead of retrying; a request reports it through
  // rethrowCoachCallFailure.
  if (error instanceof AiConfigurationError) return error;
  const classified = classifyAiError(error);
  return new AppError(classified.code, classified.message, classified.status);
}

/**
 * Rethrow a coach call's failure for a request handler to report. An
 * AiConfigurationError becomes the 503 the AI kill switch answers with
 * (aiBudgetCheck), not an unclassified 500; anything else is already an
 * AppError and goes as it is. AI8 (CODEBASE_ANALYSIS_2026-10-03)
 */
export function rethrowCoachCallFailure(error: unknown): never {
  if (error instanceof AiConfigurationError) {
    throw new AppError(ErrorCode.AI_FEATURES_DISABLED, "AI features are temporarily disabled.", 503);
  }
  throw error;
}

function unreadableReply(): AppError {
  return new AppError(ErrorCode.AI_ERROR, "The AI coach's reply couldn't be read. Please try again.", 502);
}

/**
 * The reply as the JSON array both prompts ask for. Unparseable, empty or any
 * other shape is a failed call, not an empty answer (AI8).
 */
function parseReplyArray(text: string, label: string): unknown[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (parseErr) {
    // A fixed call name and the reply's length; the reply itself is never logged.
    // bearer:disable javascript_lang_logger_leak
    logger.error({ err: parseErr, responseLength: text.length }, `[gemini] ${label} JSON.parse failed.`);
    throw unreadableReply();
  }
  if (!Array.isArray(raw)) {
    // A fixed call name and the reply's length; the reply itself is never logged.
    // bearer:disable javascript_lang_logger_leak
    logger.error({ responseLength: text.length }, `[gemini] ${label} reply is not a JSON array.`);
    throw unreadableReply();
  }
  return raw;
}

/**
 * The reply's items that pass `schema`, each mapped by `toResult`; the rest
 * are logged and dropped. Shared by the suggestion and review-note replies,
 * whose loops were the same but for the schema and the mapping (C-suggestion,
 * REFACTORING_REVIEW 2026-09-23).
 */
function validateReplyItems<T, R>(
  text: string,
  label: string,
  schema: z.ZodType<T>,
  toResult: (item: T) => R,
  dropMessage: string,
): R[] {
  const rawArray = parseReplyArray(text, label);
  const validated: R[] = [];
  for (const item of rawArray) {
    const result = schema.safeParse(item);
    if (result.success) {
      validated.push(toResult(result.data));
    } else {
      // Zod's issues and a sanitized 200-character preview of the model's invalid output.
      // bearer:disable javascript_lang_logger_leak
      logger.warn(
        // The item is model output shaped by the athlete's own text, so it goes
        // through the log-injection boundary rather than straight into the line.
        { issues: formatZodIssues(result.error.issues), item: previewForLog(item) },
        dropMessage,
      );
    }
  }
  return validated;
}

export function parseAndValidateSuggestions(text: string): WorkoutSuggestion[] {
  return validateReplyItems(
    text,
    "suggestions",
    workoutSuggestionSchema,
    // Swap `&` for "and" so "A & B" renders as "A and B". We intentionally
    // do NOT HTML-encode — these strings are rendered as React text (e.g.
    // CoachTakePanel's `{rationale}`), which already escapes HTML safely.
    // Pre-encoding here was leaking `&#39;` into the UI as literal chars.
    (item) => ({
      ...item,
      recommendation: ampersandsToAnd(item.recommendation),
      rationale: ampersandsToAnd(item.rationale),
      workoutFocus: ampersandsToAnd(item.workoutFocus),
    }),
    "[gemini] Dropping invalid suggestion:",
  );
}

/** Mirrors MAX_EXERCISE_FOCUS_ENTRIES in prompts/coachingContext.ts. */
const MAX_EXERCISE_FREQUENCY_ENTRIES = 20;


/**
 * A short, control-character-free preview of a rejected model item, for working
 * out why the schema refused it.
 *
 * This used to be `JSON.stringify(item).slice(0, 200)` logged raw. The content
 * is the model's coaching text about the athlete — `recommendation`,
 * `rationale`, `workoutFocus`, a review `note` — so an unsanitized dump both
 * put that text in the logs verbatim and let a newline in it forge a log
 * record. Mirrors `summarizeMalformedRow`'s `rawPreview` in the exercise
 * parser, which had already been hardened this way.
 */
function previewForLog(item: unknown): string {
  try {
    return sanitizeForLog(JSON.stringify(item) ?? String(item)).slice(0, 200);
  } catch {
    return sanitizeForLog(String(item)).slice(0, 200);
  }
}

function formatExerciseFrequency(breakdown: Record<string, number>): string {
  const entries = Object.entries(breakdown);
  if (entries.length === 0) return "";
  return (
    "\nExercise frequency:\n" +
    entries
      .slice(0, MAX_EXERCISE_FREQUENCY_ENTRIES)
      // Athlete-authored focus text when it matches no known exercise, so
      // it is sanitized like every other free-text field on these lines.
      .map(([exercise, count]) => `- ${sanitizeUserInput(exercise)}: ${count}x`)
      .join("\n") +
    "\n"
  );
}

function formatExerciseStatLine(
  exercise: string,
  units: { weightUnit: string; distanceUnit: string },
  stats: {
    count: number;
    maxWeight?: number;
    maxDistance?: number;
    bestTime?: number;
    avgReps?: number;
  },
): string {
  // A custom exercise is keyed `custom:<label>`, the athlete's own text.
  const parts = [`- ${sanitizeUserInput(exercise.replace(/^custom:/, ""))}: trained ${stats.count}x`];
  // Stored weight and distance follow the athlete's preference, not kg and
  // metres (docs/adr-units.md; audit H16, M8).
  if (stats.maxWeight) parts.push(`max weight: ${stats.maxWeight} ${units.weightUnit}`);
  if (stats.maxDistance) parts.push(`max distance: ${stats.maxDistance}${getStoredDistanceUnit(units.distanceUnit)}`);
  if (stats.bestTime) parts.push(`best time: ${formatMinutes(minutes(stats.bestTime))}`);
  if (stats.avgReps) parts.push(`avg reps: ${stats.avgReps}`);
  return parts.join(", ");
}

function formatPerformanceStats(
  stats: TrainingContext["structuredExerciseStats"],
  units: { weightUnit: string; distanceUnit: string },
): string {
  if (!stats || Object.keys(stats).length === 0) return "";
  return (
    "\nExercise performance stats:\n" +
    Object.entries(stats)
      .map(([ex, s]) => formatExerciseStatLine(ex, units, s))
      .join("\n") +
    "\n"
  );
}

function formatRecentWorkout(
  workout: TrainingContext["recentWorkouts"][0],
  trainingContext: TrainingContext,
): string {
  const exerciseSummary = formatExerciseSetsForPrompt(workout.exerciseDetails, {
    weightUnit: trainingContext.weightUnit,
    distanceUnit: trainingContext.distanceUnit,
  });
  const workoutDetails = exerciseSummary ? `Exercises: ${exerciseSummary}` : sanitizeUserInput(workout.mainWorkout);
  let line = `- ${workout.date}${relativeDayLabel(workout.date, trainingContext.currentDate)}: ${sanitizeUserInput(workout.focus)} - ${workoutDetails}`;
  const meta: string[] = [];
  if (workout.rpe != null) meta.push(`RPE: ${workout.rpe}`);
  if (workout.duration != null) meta.push(`Duration: ${formatMinutes(minutes(workout.duration))}`);
  if (meta.length > 0) line += ` (${meta.join(", ")})`;
  if (workout.athleteNote?.trim()) line += ` | Athlete note: ${sanitizeUserInput(workout.athleteNote.trim())}`;
  return line;
}

function formatRecentWorkouts(trainingContext: TrainingContext): string {
  const workouts = trainingContext.recentWorkouts;
  if (workouts.length === 0) return "";
  return (
    "\nRecent completed workouts:\n" +
    workouts
      .slice(0, 10)
      .map((workout) => formatRecentWorkout(workout, trainingContext))
      .join("\n") +
    "\n"
  );
}

function formatPriorAiContext(workout: UpcomingWorkout): string {
  const prior = priorAiContextParts(workout);
  return prior.length > 0 ? `, ${prior.join(", ")}` : "";
}

/**
 * How to read the Priority field on each upcoming workout. The athlete marks
 * sessions (or the plan does) so that when a week has to give, it gives in
 * the right place — a coach trimming the long run while the optional easy
 * spin survives has the tiers backwards.
 */
const PRIORITY_TIER_GUIDANCE =
  "Priority tiers: key sessions carry the plan — protect them. When a week has to get lighter, trim optional sessions first, then supporting ones, and only then key ones.";

/**
 * A day the race date sets (the race, the shakeout before it, recovery after)
 * is listed so the coach plans around it, but the app shows it from the race
 * date and never saves a change to it. AI29 (CODEBASE_ANALYSIS_2026-10-03)
 */
const RACE_DERIVED_LABEL = ", Fixed: set by the race date, never modify";

function formatUpcomingWorkout(workout: UpcomingWorkout, trainingContext: TrainingContext): string {
  const exerciseSummary = formatExerciseSetsForPrompt(workout.exerciseDetails, {
    weightUnit: trainingContext.weightUnit,
    distanceUnit: trainingContext.distanceUnit,
  });
  const priorAiContext = formatPriorAiContext(workout);
  const dateLabel = `${workout.date}${relativeDayLabel(workout.date, trainingContext.currentDate)}`;
  const priority = workout.priority ? `, Priority: ${workout.priority}` : "";
  const tags = `${priority}${workout.raceDerived ? RACE_DERIVED_LABEL : ""}`;
  if (exerciseSummary) {
    return `ID: ${workout.id}, Date: ${dateLabel}${tags}, Focus: ${sanitizeUserInput(workout.focus)}, Exercises: ${exerciseSummary}${priorAiContext}`;
  }
  let line = `ID: ${workout.id}, Date: ${dateLabel}${tags}, Focus: ${sanitizeUserInput(workout.focus)}, Main: ${sanitizeUserInput(workout.mainWorkout)}`;
  if (workout.accessory) line += `, Accessory: ${sanitizeUserInput(workout.accessory)}`;
  if (workout.notes) line += `, Notes: ${sanitizeUserInput(workout.notes)}`;
  line += priorAiContext;
  return line;
}

/**
 * Assemble the shared athlete/plan data sections used by both the
 * modification and review-note prompts. Kept separate from the
 * trailing closing instruction so each flow can steer the model
 * toward its own output schema without conflicting guidance
 * (review-note prompt kept getting zero-suggestion hints before
 * this was split out).
 */
export function buildPromptDataSections(
  trainingContext: TrainingContext,
  upcomingWorkouts: UpcomingWorkout[],
  planGoal?: string,
  coachingMaterials?: string,
): string[] {
  const header = [
    `--- ATHLETE'S TRAINING DATA ---`,
    SESSION_TEXT_IS_DATA,
    ...(trainingContext.currentDate
      ? [`Today's date: ${trainingContext.currentDate}${relativeDayLabel(trainingContext.currentDate)}. Use this as "today"; the workout dates below carry their weekday and how far they are from it.`]
      : []),
    ...(planGoal ? [`Athlete's goal: ${sanitizeUserInput(planGoal)}`] : []),
    `Completion rate: ${formatCompletionRate(trainingContext)}`,
    `Current streak: ${trainingContext.currentStreak} days`,
    `Completed workouts: ${trainingContext.completedWorkouts}`,
    ...(trainingContext.weeklyGoal
      ? [`Weekly goal: ${trainingContext.weeklyGoal} workouts/week`]
      : []),
  ];

  const sections = [
    ...header,
    // Immediately after the header, ahead of the history: this is the path that
    // rewrites upcoming sessions, so a declared injury has to be in front of
    // the model before it decides what next week looks like.
    formatAthleteConstraints(trainingContext),
    formatMafContext(trainingContext),
    formatExerciseFrequency(trainingContext.exerciseBreakdown),
    formatPerformanceStats(trainingContext.structuredExerciseStats, {
      weightUnit: trainingContext.weightUnit,
      distanceUnit: trainingContext.distanceUnit,
    }),
    formatRecentWorkouts(trainingContext),
  ];

  if (trainingContext.coachingInsights) {
    sections.push(formatCoachingAnalysis(trainingContext.coachingInsights, planGoal));
  }

  // After the analysis on purpose: the analysis says whether and how much to
  // change a session, the brief says which exercise to change it to.
  const selectionSection = formatExerciseSelectionBrief(trainingContext.exerciseSelection, "coach");
  if (selectionSection) sections.push(selectionSection);
  // And the brief says which exercise; the targets say how heavy and how fast.
  const targetsSection = formatTrainingTargets(trainingContext.trainingTargets);
  if (targetsSection) sections.push(targetsSection);

  const nutritionSection = buildNutritionSection(trainingContext);
  if (nutritionSection) sections.push(nutritionSection);

  sections.push(
    `--- UPCOMING WORKOUTS ---`,
    ...(upcomingWorkouts.some((workout) => workout.priority) ? [PRIORITY_TIER_GUIDANCE] : []),
    upcomingWorkouts.map((workout) => formatUpcomingWorkout(workout, trainingContext)).join("\n"),
    ...(coachingMaterials ? [coachingMaterials] : []),
  );

  return sections;
}

/** The arguments both coach prompts, and both coach calls, take. */
type CoachPromptArgs = [
  trainingContext: TrainingContext,
  upcomingWorkouts: UpcomingWorkout[],
  planGoal?: string,
  coachingMaterials?: string,
  promptOptions?: SuggestionPromptOptions,
];

/**
 * The data sections, then the flow's closing instruction, then the caller's
 * suffix, with its prefix on top. The suggestion and review-note prompts
 * differed only in the closing instruction (C-suggestion, REFACTORING_REVIEW
 * 2026-09-23).
 */
function buildCoachPrompt(
  closingInstruction: string,
  ...[trainingContext, upcomingWorkouts, planGoal, coachingMaterials, promptOptions]: CoachPromptArgs
): string {
  const sections = buildPromptDataSections(
    trainingContext,
    upcomingWorkouts,
    planGoal,
    coachingMaterials,
  );
  sections.push(
    closingInstruction,
    ...(promptOptions?.promptSuffix ? [promptOptions.promptSuffix] : []),
  );
  if (promptOptions?.promptPrefix) sections.unshift(promptOptions.promptPrefix);
  return sections.filter(Boolean).join("\n");
}

const SUGGESTIONS_CLOSING_INSTRUCTION = `Analyze the coaching analysis and athlete data above. Evaluate each future workout as currently written, including any prior AI review or modification context. Make modifications that actively improve this athlete's training. Return [] when the current plan already fits the athlete, including when a workout was already reduced for the same fatigue episode and no new completed workouts change the evidence.`;

const REVIEW_NOTES_CLOSING_INSTRUCTION = `Write exactly one review note per upcoming workout ID listed above. Do NOT propose a modification, do NOT return suggestions, and do NOT return an empty array. Return a JSON array of objects with exactly two fields: { "workoutId": string, "note": string }.`;

export function buildSuggestionsPrompt(...args: CoachPromptArgs): string {
  return buildCoachPrompt(SUGGESTIONS_CLOSING_INSTRUCTION, ...args);
}

function buildReviewNotesPrompt(...args: CoachPromptArgs): string {
  return buildCoachPrompt(REVIEW_NOTES_CLOSING_INSTRUCTION, ...args);
}

// ---------------------------------------------------------------------------
// Review notes — "why the coach left this day alone"
// ---------------------------------------------------------------------------

export const reviewNoteSchema = z.object({
  workoutId: z.string(),
  note: z.string(),
});

export type ReviewNote = z.infer<typeof reviewNoteSchema>;

const REVIEW_NOTES_SYSTEM_PROMPT = `You are an elite functional fitness coach with deep knowledge of hyrox-style racing, running, and strength training. Write short reassurance notes to the athlete for upcoming workouts you reviewed but decided to leave as-is.

Your job is to write one note per upcoming workout ID, explaining in 1-2 sentences why the current plan still fits them given their data. Reference at least one specific signal you were given (RPE trend, plan phase, station gaps, training state, load governor / Form / monotony, race readiness, recent personal records, plan compliance, coverage gaps, the exercise selection brief, recent workouts, plan goal, or coaching materials). When the session already serves one of the brief's needs or progresses one of the athlete's familiar lifts, say which — "this keeps your back squat moving from last week's 100 kg" beats "this session builds strength". Do not prescribe a new workout — these are review notes only.

When a RECENT MISSED SESSIONS section is present, the athlete should be able to tell the coach noticed: on the next session or two after a miss, say that it stays as planned and why in terms of the miss — "You missed Tuesday's intervals; Thursday's easy run stays as it is so the week keeps one hard day" — rather than reassuring as if nothing had happened. Never scold, and do not mention a miss on sessions further out.

Return a JSON array of objects: [{ "workoutId": string, "note": string }, ...]. One entry per upcoming workout ID supplied. Keep each note under 280 characters. Do not include any other fields.`;

export function parseAndValidateReviewNotes(text: string): ReviewNote[] {
  return validateReplyItems(
    text,
    "review-notes",
    reviewNoteSchema,
    (note) => ({
      workoutId: note.workoutId,
      // Plain text — rendered via React, no HTML encoding needed.
      note: ampersandsToAnd(note.note).slice(0, 400),
    }),
    "[gemini] Dropping invalid review note:",
  );
}

interface CoachCall<T> {
  /** The call's fixed name: its usage label, feature and log prefix. */
  label: "suggestions" | "review-notes";
  systemPrompt: string;
  buildPrompt: (...args: CoachPromptArgs) => string;
  parse: (text: string) => T[];
}

/**
 * One coach call: no upcoming workouts is no call, otherwise the flow's prompt
 * to the reasoning model and its reply parsed; any failure goes through
 * coachCallFailure. The suggestion and review-note calls were written out
 * twice (C-suggestion, REFACTORING_REVIEW 2026-09-23).
 */
async function runCoachCall<T>(
  call: CoachCall<T>,
  trainingContext: TrainingContext,
  upcomingWorkouts: UpcomingWorkout[],
  planGoal: string | undefined,
  coachingMaterials: string | undefined,
  userId: string | undefined,
  promptOptions: SuggestionPromptOptions | undefined,
): Promise<T[]> {
  try {
    if (upcomingWorkouts.length === 0) return [];

    const prompt = call.buildPrompt(
      trainingContext,
      upcomingWorkouts,
      planGoal,
      coachingMaterials,
      promptOptions,
    );

    const response = await generateJsonText({
      systemInstruction: [call.systemPrompt, promptOptions?.systemInstructionAppendix]
        .filter(Boolean)
        .join("\n\n"),
      messages: [{ role: "user", content: prompt }],
      modelRole: "reasoning",
      label: call.label,
      feature: call.label,
      userId,
    });

    return call.parse(response.text);
  } catch (error) {
    throw coachCallFailure(error, call.label);
  }
}

export function generateReviewNotes(
  trainingContext: TrainingContext,
  upcomingWorkouts: UpcomingWorkout[],
  planGoal?: string,
  coachingMaterials?: string,
  userId?: string,
  promptOptions?: SuggestionPromptOptions,
): Promise<ReviewNote[]> {
  return runCoachCall(
    {
      label: "review-notes",
      systemPrompt: REVIEW_NOTES_SYSTEM_PROMPT,
      buildPrompt: buildReviewNotesPrompt,
      parse: parseAndValidateReviewNotes,
    },
    trainingContext,
    upcomingWorkouts,
    planGoal,
    coachingMaterials,
    userId,
    promptOptions,
  );
}

export function generateWorkoutSuggestions(
  trainingContext: TrainingContext,
  upcomingWorkouts: UpcomingWorkout[],
  planGoal?: string,
  coachingMaterials?: string,
  userId?: string,
  promptOptions?: SuggestionPromptOptions,
): Promise<WorkoutSuggestion[]> {
  return runCoachCall(
    {
      label: "suggestions",
      systemPrompt: SUGGESTIONS_PROMPT,
      buildPrompt: buildSuggestionsPrompt,
      parse: parseAndValidateSuggestions,
    },
    trainingContext,
    upcomingWorkouts,
    planGoal,
    coachingMaterials,
    userId,
    promptOptions,
  );
}
