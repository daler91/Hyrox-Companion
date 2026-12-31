import type { OverviewChartKey, PersonalRecord, RacePredictionResponse, SessionGradesResponse, TimelineEntry, TrainingOverview, TrainingSummary, WeeklyReview, WorkoutSessionGradeResponse } from "@shared/schema";

import type { TimelinePage } from "../timelineCache";
import { rawRequest, typedRequest } from "./client";
import type { RagInfo } from "./coaching";

export interface Suggestion {
  workoutId: string;
  date: string;
  focus: string;
  targetField: "mainWorkout" | "accessory" | "notes";
  action: "replace" | "append";
  recommendation: string;
  rationale: string;
  priority: "high" | "medium" | "low";
}

export interface ApplySuggestionPayload extends Suggestion {
  aiSource?: RagInfo["source"] | null;
}

export type ApplySuggestionResult =
  | { applied: true; structured: boolean }
  | {
      applied: false;
      structured: false;
      reason:
        | "ai_budget_exceeded"
        | "ai_disabled"
        | "structured_parse_failed"
        | "structured_partial_replace";
      message: string;
    };

export type AnalyticsExportFormat = "csv" | "json";

/**
 * Race prediction as returned to the client. Extends the shared response with a
 * `stale` flag the server sets when a workout was logged after the stored
 * prediction was generated.
 */
export type RacePredictionView = RacePredictionResponse & { stale?: boolean };

/**
 * Overview AI chart analysis as returned to the client. `sections` is null when
 * the athlete has never generated it — the GET surfaces the stored result (or
 * this empty sentinel) without spending AI. `stale` flags that a workout was
 * logged after the analysis was generated.
 */
export interface OverviewAnalysisResponse {
  sections: Partial<Record<OverviewChartKey, string>> | null;
  generatedAt?: string;
  stale?: boolean;
}

export const analytics = {
  /** "Did the session do its job?" for a plan (the active one by default). */
  getSessionGrades: (planId?: string) => {
    const query = planId ? `?planId=${encodeURIComponent(planId)}` : "";
    return typedRequest<SessionGradesResponse>("GET", `/api/v1/session-grades${query}`);
  },

  getWorkoutSessionGrade: (workoutId: string) =>
    typedRequest<WorkoutSessionGradeResponse>(
      "GET",
      `/api/v1/workouts/${encodeURIComponent(workoutId)}/session-grade`,
    ),

  getPersonalRecords: (dateParams?: string) =>
    typedRequest<Record<string, PersonalRecord>>("GET", `/api/v1/personal-records${dateParams || ""}`),

  getExerciseAnalytics: (dateParams?: string) =>
    typedRequest<Record<string, unknown>>("GET", `/api/v1/exercise-analytics${dateParams || ""}`),

  getTrainingOverview: (dateParams?: string) =>
    typedRequest<TrainingOverview>("GET", `/api/v1/training-overview${dateParams ?? ""}`),

  /** The home summary card's bounded payload (P4). */
  getTrainingSummary: () => typedRequest<TrainingSummary>("GET", "/api/v1/training-overview/summary"),

  // Fetch the LAST stored Overview chart analysis (no AI spend) so each chart's
  // explanation paints instantly on open. Returns `{ sections: null }` when the
  // athlete has never generated it for this `range` (the Analytics page's own
  // "30" / "90" / ... / "all" value, so it reads what the charts read; AI31).
  getOverviewAnalysis: (range: string) =>
    typedRequest<OverviewAnalysisResponse>(
      "GET",
      `/api/v1/overview-analysis?range=${encodeURIComponent(range)}`,
    ),

  // Regenerate (and persist) the per-chart analysis for `range`. Builds the
  // training overview and uses a reasoning AI model server-side; matches the
  // race-prediction / suggestions budget so it doesn't time out.
  regenerateOverviewAnalysis: (range: string) =>
    typedRequest<OverviewAnalysisResponse>(
      "POST",
      `/api/v1/overview-analysis?range=${encodeURIComponent(range)}`,
      {},
      { timeoutMs: 90_000 },
    ),

  // The stored prediction, instantly (no AI spend). An athlete with none yet
  // gets their first one generated, which may invoke a reasoning AI model
  // server-side: allow well past the default 15s timeout.
  getRacePrediction: () =>
    typedRequest<RacePredictionView>("GET", "/api/v1/race-prediction", undefined, { timeoutMs: 90_000 }),

  // Regenerate (and persist) the prediction: the manual refresh button.
  regenerateRacePrediction: () =>
    typedRequest<RacePredictionView>("POST", "/api/v1/race-prediction", {}, { timeoutMs: 90_000 }),

  exportData: (format: AnalyticsExportFormat) =>
    rawRequest("GET", `/api/v1/export?format=${format}`),

  /**
   * The athlete's Monday→Sunday week. `week` may be ANY date inside the wanted
   * week — the server anchors it — and omitting it returns the most recently
   * completed week.
   */
  getWeeklyReview: (week?: string) =>
    typedRequest<WeeklyReview>(
      "GET",
      week ? `/api/v1/weekly-review?week=${week}` : "/api/v1/weekly-review",
    ),

  /** Set (or clear, with null) the athlete's intent for `week`. */
  setWeeklyReviewIntent: (week: string, intent: string | null) =>
    typedRequest<{ weekStart: string; intent: string | null }>(
      "POST",
      "/api/v1/weekly-review/intent",
      { week, intent },
    ),
} as const;

function timelineUrl(planId?: string | null, before?: string | null): string {
  const params = new URLSearchParams();
  if (planId) params.set("planId", planId);
  if (before) params.set("before", before);
  const query = params.toString();
  return query ? `/api/v1/timeline?${query}` : "/api/v1/timeline";
}

export const timeline = {
  /**
   * One cursor page (P3). The body is a plain entry array; the exclusive
   * `before` bound for the next older page travels in `X-Next-Cursor`.
   */
  getPage: async (planId?: string | null, before?: string | null): Promise<TimelinePage> => {
    const res = await rawRequest("GET", timelineUrl(planId, before));
    const entries = (await res.json()) as TimelineEntry[];
    return { entries, nextCursor: res.headers.get("X-Next-Cursor") };
  },

  getSuggestions: () =>
    typedRequest<{ suggestions: Suggestion[]; ragInfo?: RagInfo; message?: string }>("POST", "/api/v1/timeline/ai-suggestions", {}, {
      // Suggestions build full training + RAG context and use a reasoning
      // AI model; responses often exceed the default 15s timeout.
      timeoutMs: 90_000,
    }),

  applySuggestion: (payload: ApplySuggestionPayload) =>
    typedRequest<ApplySuggestionResult>(
      "POST",
      "/api/v1/timeline/ai-suggestions/apply",
      payload,
      {
        // Table-backed suggestions may need a parse pass before rows are written.
        timeoutMs: 90_000,
      },
    ),
} as const;
