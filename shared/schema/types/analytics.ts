// Analytics — Training Overview types
import type { PlanDayPriority, PlanDayRecovery, PlanDaySkipReason } from "../enums";
import type { HeatMapMuscle, MovementPattern, MuscleHeatMapBodyRegion } from "../exercises";
import type { RagInfo } from "./ai";
import type { SessionGradeChip, WeeklyReviewGradeSummary } from "./sessionGrades";
import type { PersonalRecordMetric } from "./workouts";

export interface WeeklySummary {
  weekStart: string; // YYYY-MM-DD (Monday)
  workoutCount: number;
  totalDuration: number; // minutes
  avgRpe: number | null;
  categoryBreakdown: Record<string, number>;
  // Denominators, carried so period-level aggregates can pool rather than
  // average averages. `totalDuration` only sums the workouts that RECORDED a
  // duration, so dividing it by `workoutCount` halves the answer for an athlete
  // who records inconsistently (audit H8); and a period RPE built as the plain
  // mean of `avgRpe` lets a one-session week outweigh a six-session one
  // (audit H9). Weeks with no training are present with zero counts.
  workoutsWithDuration: number;
  rpeCount: number;
  /**
   * The week's RUNNING distance, in canonical metres.
   *
   * Running only — not every distance-carrying set. Summing all of them would
   * fold 4x50 m of sled push and a sandbag carry into "mileage", which is not
   * what the word means and not a number anyone could act on. Ergs are excluded
   * for the same reason in reverse: 5 km on a rower is real work but it is not
   * 5 km of running, and averaging the two hides both.
   *
   * Read from the SETS, not from `workout_logs.distance_meters`: that column is
   * only populated on device imports, so a manually logged "5 km easy" would
   * silently not count. Every set carries its own unit stamp, so each is read
   * through `storedDistanceToMetersStamped` into metres before summing — a
   * history written partly in feet still totals correctly.
   */
  runningMeters: number;
}

export type LoadGovernorAcwrZone =
  | "insufficient_data"
  | "undertraining"
  | "sweet_spot"
  | "yellow"
  | "danger";

export type LoadGovernorVector =
  | "posterior_chain"
  | "anterior_chain"
  | "unilateral_stability"
  | "elastic_tendon";

// Foster training-monotony band. "high_risk" (>2.0) is a strong overtraining /
// illness predictor; "elevated" (1.5–2.0) is an early warning.
// "unknown" is NOT a safe reading — it means the week carried no load at all, so
// monotony (mean ÷ SD) is genuinely undefined. It is deliberately separate from
// "ok" so a missing measurement can never be styled or reasoned about as a
// healthy one. See docs/CALCULATION_AUDIT_2026-08-20.md C1.
export type TrainingMonotonyZone = "unknown" | "ok" | "elevated" | "high_risk";

// Karvonen %HRR heart-rate zones (Z1 recovery → Z5 VO2max/anaerobic). Derived
// from resting/max HR on the same HRR axis the load model already uses.
export type HrZone = "z1" | "z2" | "z3" | "z4" | "z5";

export interface HrZoneBoundary {
  zone: HrZone;
  /** Inclusive lower bpm edge (Z1 == resting HR). */
  minHr: number;
  /** Upper bpm edge (Z5 == max HR). */
  maxHr: number;
  /** %HRR lower edge for the zone (0, .6, .7, .8, .9). */
  minHrr: number;
}

export interface TrainingLoadTrendPoint {
  date: string;
  utss: number;
  acwr: number | null;
  zone: LoadGovernorAcwrZone;
  /** Training Stress Balance (chronic − acute EWMA), "Form". Null before the first log and until the 14-day history gate opens. */
  tsb: number | null;
  /** Foster monotony (mean ÷ SD of trailing 7-day UTSS). Null when SD is 0. */
  monotony: number | null;
  /** Foster strain (weekly UTSS × monotony). Null when monotony is null. */
  strain: number | null;
  /** Display-only objective internal load (hrTSS, 100-pt scale). Null without HR. */
  hrTss: number | null;
  /** Karvonen %HRR zone of the day's most intense HR session. Null without HR.
   *  Per-session label (averages only), NOT time-in-zone. */
  hrZone: HrZone | null;
  /** Display-only objective external load (power TSS, estimated from avg power).
   *  Null without power + FTP. */
  tss: number | null;
  /** Acute fatigue: 7-day EWMA of UTSS. Null before the first log. */
  acuteEwma: number | null;
  /** Chronic fitness: 28-day EWMA of UTSS. Null before the first log. */
  chronicEwma: number | null;
}

export interface TrainingLoadRestriction {
  id: string;
  label: string;
  severity: "info" | "caution" | "danger";
  expiresOn: string | null;
  vector?: LoadGovernorVector;
  rationale: string;
}

/**
 * The athlete's load now. Until something is logged today, the averages, ratio,
 * zone, Form, monotony and strain are yesterday's closing values.
 */
export interface TrainingLoadOverview {
  currentUtss: number;
  /** Acute fatigue: 7-day EWMA of UTSS. */
  acuteAvg: number;
  /** Chronic fitness: 28-day EWMA of UTSS. */
  chronicAvg: number;
  acwr: number | null;
  zone: LoadGovernorAcwrZone;
  /** Training Stress Balance / "Form" (chronicAvg − acuteAvg). Null before the first log and until the 14-day history gate opens. */
  tsb: number | null;
  /** Foster monotony for the trailing 7 days. Null when SD is 0. */
  monotony: number | null;
  /** Foster strain (weekly UTSS × monotony). Null when monotony is null. */
  strain: number | null;
  monotonyZone: TrainingMonotonyZone;
  /** Display-only objective internal load (hrTSS) for the current day. */
  hrTss: number | null;
  /** Current-day Karvonen %HRR zone (most intense HR session). Null without HR. */
  hrZone: HrZone | null;
  /** Display-only objective external load (power TSS, estimated) for the current day. */
  tss: number | null;
  /** Karvonen %HRR zone bpm boundaries (Z1–Z5) for this athlete (estimated
   *  rest/max fallbacks applied). For the zone legend. */
  hrZones: HrZoneBoundary[];
  /** Estimated LTHR (bpm) anchoring hrTSS (~0.88×HRmax). Null without a
   *  measured max HR or an age, when `hrZones` is empty too
   *  (C10, CODEBASE_ANALYSIS_2026-10-03). */
  estimatedLthr: number | null;
  /** True when power TSS is estimated (NP≈avgWatts; no power stream available). */
  powerTssEstimated: boolean;
  flaggedVectors: LoadGovernorVector[];
  activeRestrictions: TrainingLoadRestriction[];
  downshiftRationale: string | null;
  trend: TrainingLoadTrendPoint[];
}

// Load by body system.
//
// UTSS answers "how much training?" with one number, and one number cannot say
// WHERE the load landed: a week of heavy sleds and lunges can hold UTSS flat
// while the legs take a six-week high. This model starts from the session's
// own effort, session RPE × minutes (Foster's sRPE, in arbitrary units),
// splits it across four systems by what the session contained, and compares
// each system only with its own history. It is a parallel view and never feeds
// UTSS or the governor. See server/services/trainingLoad/bodySystemLoad.ts.

export type BodySystem = "aerobic" | "running_impact" | "leg_muscle" | "upper_pull";

/**
 * How this week's load in one system compares with the athlete's usual week
 * for that system (the mean of the up-to-four full weeks before it).
 *
 * The ratio bands are the sRPE ACWR bands the load governor also reads
 * (0.8 / 1.3 / 1.5), which were first derived on session-RPE loads.
 */
export type BodySystemLoadStatus =
  /** Fewer than two full weeks of history before this one: no usual week yet. */
  | "insufficient_data"
  /** Too little load in this system, this week and usually, to compare. */
  | "minimal"
  /** A real week of load against almost none in the previous four weeks. */
  | "new"
  /** Under 0.8× the usual week. */
  | "low"
  /** 0.8–1.3× the usual week. */
  | "normal"
  /** 1.3–1.5× the usual week. */
  | "high"
  /** Over 1.5× the usual week. */
  | "very_high";

/** One rolling 7-day block. The newest ends on the overview's `asOf` date. */
export interface BodySystemWeek {
  /** First day of the block, YYYY-MM-DD. */
  start: string;
  /** Last day of the block, inclusive. */
  end: string;
}

export interface BodySystemLoadSummary {
  system: BodySystem;
  /** Load over the newest block (the last 7 days), in RPE × minutes. */
  current: number;
  /** The usual week: mean of the full blocks among the four before the newest. Null until two exist. */
  baseline: number | null;
  /** current ÷ baseline. Null without a baseline, or when the baseline is too small to divide by. */
  ratio: number | null;
  status: BodySystemLoadStatus;
  /**
   * The newest block is heavier than each of the five before it, and at least
   * 20% above the usual week. Needs all six blocks inside the athlete's history.
   */
  sixWeekHigh: boolean;
  /** Heaviest of the five blocks before the newest. Null until all six lie inside the athlete's history. */
  previousPeak: number | null;
  /**
   * One total per block in `BodySystemLoadOverview.weeks`, oldest first. Null
   * for a block that ends before the athlete's first logged session. A block
   * the first session falls inside is a real but partial week: it is shown,
   * and left out of the baseline and the six-week comparison.
   */
  weekly: Array<number | null>;
}

export interface BodySystemLoadOverview {
  /** The date the newest block ends on. */
  asOf: string;
  /** The six rolling 7-day blocks, oldest first. */
  weeks: BodySystemWeek[];
  /** Always all four systems, in BODY_SYSTEMS order. */
  systems: BodySystemLoadSummary[];
  /** Sessions logged across the six blocks. */
  sessionCount: number;
  /** Of those, sessions whose effort (no RPE) or duration was estimated rather than logged. */
  estimatedSessions: number;
  /** Sessions whose load could not be placed on any system (nothing recognisable was logged). */
  unattributedSessions: number;
  /** Sessions with neither a duration nor any exercises, so no load could be computed at all. */
  unscoredSessions: number;
  /**
   * Where this week's load diverges between systems, in one sentence
   * (`describeBodySystemDivergence`), or null when no system stands out.
   */
  divergence: string | null;
}

export interface MovementPatternCoverage {
  pattern: MovementPattern;
  label: string;
  sessionCount: number;
  totalSets: number;
  lastTrained: string | null;
  daysSince: number | null;
}

export interface MuscleGroupCoverage {
  muscle: HeatMapMuscle;
  label: string;
  bodyRegion: MuscleHeatMapBodyRegion;
  sessionCount: number;
  totalSets: number;
  lastTrained: string | null;
  daysSince: number | null;
}

/**
 * Compact aggregate stats that the Analytics Overview tab surfaces as four
 * delta-indicator cards. Computed for both the currently-visible date range
 * and the equal-length window immediately before it, so the client can
 * render "↑ X% vs previous period" without a second round-trip.
 */
export interface OverviewStats {
  /** Total number of logged workouts in the period. */
  totalWorkouts: number;
  /** Average workouts per calendar week across the period (one decimal). */
  avgPerWeek: number;
  /** Sum of all workout durations (minutes). */
  totalDuration: number;
  /**
   * Average duration per workout (minutes, rounded). Zero when there were
   * no durations recorded.
   */
  avgDuration: number;
  /** Mean of the per-week avgRpe values that had at least one RPE entry. */
  avgRpe: number | null;
  /** Running distance across the period, in canonical metres. See
   *  WeeklySummary.runningMeters for what is and is not counted. */
  totalRunningMeters: number;
  /** Mean adherence % across workouts that have compliance snapshots. */
  avgCompliancePct: number | null;
}

export interface TrainingOverview {
  weeklySummaries: WeeklySummary[];
  workoutDates: string[];
  categoryTotals: Record<string, { count: number; totalSets: number }>;
  stationCoverage: Array<{ station: string; lastTrained: string | null; daysSince: number | null }>;
  movementPatternCoverage: MovementPatternCoverage[];
  muscleGroupCoverage: MuscleGroupCoverage[];
  currentStreak: number;
  weeklyCompletedWorkouts: number;
  weeklyGoal: number;
  /** Current-period aggregate stats used for delta comparisons. */
  currentStats: OverviewStats;
  /**
   * Aggregate stats for the equal-length window immediately before the
   * current period. Omitted when the user picked "All time" (no prior
   * window exists) or when the query didn't include a lower bound.
   */
  previousStats?: OverviewStats;
  trainingLoad: TrainingLoadOverview;
  /**
   * Load by body system over the same trailing window as `trainingLoad`.
   * Optional because a response cached by the PWA before this field existed
   * can still be served; the server always sends it.
   */
  bodySystemLoad?: BodySystemLoadOverview;
}

/**
 * The home summary card's payload (P4): only the numbers the card renders,
 * computed from bounded reads instead of the all-time training overview.
 * Streak comes from the distinct completed dates, the weekly count from this
 * week's logs, and the station radar from a trailing lookback window; a
 * station last trained before that window reports `lastTrained: null`.
 */
export interface TrainingSummary {
  currentStreak: number;
  weeklyCompletedWorkouts: number;
  weeklyGoal: number;
  stationCoverage: Array<{ station: string; lastTrained: string | null; daysSince: number | null }>;
  /** Days of history the station coverage was built from. */
  coverageLookbackDays: number;
}

// Analytics — Overview AI chart analysis
//
// A single AI call produces one plain-language reading per Overview-tab chart,
// keyed so each chart card can render its own "What this means for you" inline.
// Stored per user as the `overview_analysis` analytics_results feature and
// painted instantly on open, mirroring Coach Insights / Race Predictor.

/** One key per explainable chart card on the Analytics → Overview tab. */
export type OverviewChartKey =
  | "trainingLoad"
  | "bodySystems"
  | "formMonotony"
  | "objectiveLoad"
  | "weeklyWorkouts"
  | "rpeDuration"
  | "consistency";

export interface OverviewAnalysisResult {
  /**
   * Per-chart explanation text (short Markdown). Only the charts that actually
   * had enough data to render get a section — absent keys render nothing.
   */
  sections: Partial<Record<OverviewChartKey, string>>;
  ragInfo?: RagInfo;
  generatedAt: string;
  /**
   * The Overview range the readings cover: the last N days ending on the
   * athlete's today, or null for all time. Absent on a result stored before
   * analyses had a range; that one read the whole history, and is shown on
   * any range until the nightly refresh replaces it.
   * AI31 (CODEBASE_ANALYSIS_2026-10-03)
   */
  rangeDays?: number | null;
}

// Analytics — Race Predictor (predicted HYROX finish time)

export type RacePredictionConfidence = "low" | "medium" | "high";
/** Where a segment estimate came from: the athlete's logged splits, the
 *  division/gender benchmark, or a blend of the two. */
export type RacePredictionBasis = "logged" | "benchmark" | "blended";
/** Why the AI estimate was not used (deterministic fallback returned instead). */
export type RacePredictionAiUnavailableReason =
  | "ai_disabled"
  | "ai_consent_off"
  | "ai_budget_exceeded"
  | "ai_error";

export interface RaceSegmentPrediction {
  /** 1-based race order (1..16). */
  index: number;
  kind: "run" | "station";
  /** Canonical exercise key (e.g. "skierg", "run_1k"). */
  exerciseName: string;
  label: string;
  estimatedSeconds: number;
  basis: RacePredictionBasis;
  confidence: RacePredictionConfidence;
  /** Number of logged sets that informed this segment (0 when benchmark-only). */
  sampleSize: number;
}

/** Where the athlete's predicted finish would rank within the real field. */
export interface RacePredictionPercentile {
  /** Percent of the cohort the predicted finish would beat (1..99). */
  fasterThanPct: number;
  /** Human label for the cohort, e.g. "Open Men 40-44" or "Open Men (all ages)". */
  cohortLabel: string;
  /** Number of real results the rank was computed against. */
  cohortSize: number;
  /** Whether ranked against an age-specific cohort or division×gender. */
  basis: "age_group" | "division_gender";
}

/** Race-day readiness band derived from current Training Stress Balance (Form).
 *  "peaked"/"fresh" = rested, "fatigued"/"very_fatigued" = carrying load. */
export type RaceReadinessStatus =
  | "insufficient_data"
  | "peaked"
  | "fresh"
  | "neutral"
  | "fatigued"
  | "very_fatigued";

export interface RaceReadiness {
  /** Current Training Stress Balance (chronic − acute EWMA), rounded. Null when history is insufficient. */
  tsb: number | null;
  status: RaceReadinessStatus;
  /** Short, athlete-facing taper / race-peaking guidance derived from TSB. */
  guidance: string;
}

export interface RacePredictionResponse {
  totalFinishSeconds: number;
  segments: RaceSegmentPrediction[];
  /** Modeled total transition (roxzone) time included in the finish, in seconds. */
  transitionSeconds: number;
  /** True when the AI estimation layer produced this prediction. */
  aiUsed: boolean;
  aiUnavailableReason?: RacePredictionAiUnavailableReason | null;
  overallConfidence: RacePredictionConfidence;
  /** AI narrative (markdown). Null on the deterministic fallback path. */
  narrative: string | null;
  division: "open" | "pro";
  gender: "male" | "female" | "prefer_not_to_say" | null;
  /** True when gender was withheld and a neutral standard was assumed. */
  genderAssumed: boolean;
  /** Canonical age band used for benchmarks/ranking, or null when all-ages. */
  ageGroup: string | null;
  /** True when the athlete's specific age group was not applied (unknown or too thin). */
  ageGroupAssumed: boolean;
  /** Where the finish ranks vs the real field, or null when no cohort applies. */
  percentile: RacePredictionPercentile | null;
  /** Current training-form readiness + taper guidance (TSB-derived). Optional so
   *  older cached predictions without it still deserialize. */
  raceReadiness?: RaceReadiness | null;
  dataCompleteness: {
    stationsWithData: number;
    totalStations: number;
    hasRunData: boolean;
  };
  /** ISO timestamp the prediction was generated. */
  generatedAt: string;
}

// Analytics — Weekly Review
//
// The wire shape behind `GET /api/v1/weekly-review`. Everything is scoped to a
// single Monday→Sunday week in the athlete's own timezone (see
// `server/services/weeklyProgress.ts` and docs/weekly-review-spec.md §1).

/** One session logged inside the week, plan-linked or ad-hoc. */
export interface WeeklyReviewSession {
  workoutLogId: string;
  date: string;
  focus: string;
  durationMin: number | null;
  rpe: number | null;
  source: string;
  /** Null for an ad-hoc session that was never on the plan. */
  planDayId: string | null;
  /**
   * Adherence snapshot, present only where the session was logged against a
   * prescription. `addedSetCount`/`removedSetCount` are the coaching signal —
   * what the athlete actually changed — not just how close they landed.
   */
  compliancePct: number | null;
  matchedSetCount: number | null;
  addedSetCount: number | null;
  removedSetCount: number | null;
  /**
   * Whether the run did what its plan day was for ("did the session do its
   * job?"). Absent where the review was built without grades (the weekly
   * email), null for a session that is not a graded run.
   */
  grade?: SessionGradeChip | null;
}

/** A plan day in the week that did NOT become a logged session. */
export interface WeeklyReviewPlannedDay {
  planDayId: string;
  date: string;
  focus: string;
  status: "planned" | "missed" | "skipped";
  /** Why it was skipped, when the athlete volunteered it. */
  skipReason: PlanDaySkipReason | null;
  /** Key, supporting or optional; null for a rest day. */
  priority: PlanDayPriority | null;
  /**
   * `let_go` when the athlete decided to let this missed session go — the
   * row reads "Let go" instead of "Missed". Null otherwise; a session that was
   * folded or shortened has moved, so it is listed on its new day.
   */
  recovery: PlanDayRecovery | null;
  planName: string | null;
  /**
   * The day sits inside a declared absence (injury/illness/travel/rest) that
   * is what kept it out of "missed" — same rule as the timeline's badge
   * (`isExcusedFromMissed`). `status` stays the stored value; this flag says
   * how to read it.
   */
  excused: boolean;
}

/**
 * The week's counts.
 *
 * `sessionsLogged` and `plannedCompleted` are deliberately separate numbers
 * rather than one completion rate: sessions are counted from `workout_logs`
 * and plan days from `plan_days`, so an athlete who trains off-plan can log
 * more sessions than they had scheduled. A single rate over those two sources
 * exceeds 100% in that case (docs/weekly-review-spec.md §6.1).
 */
export interface WeeklyReviewCounts {
  /** Sessions logged in the week, whether or not they were planned. */
  sessionsLogged: number;
  /** Plan days scheduled in the week, in any status. */
  sessionsPlanned: number;
  /** Plan days that reached `completed`. Never exceeds `sessionsPlanned`. */
  plannedCompleted: number;
  missed: number;
  skipped: number;
  /** Still `planned` — the in-progress week, or a past week not yet swept. */
  outstanding: number;
  /**
   * Days a declared absence held out of `missed` (`isExcusedFromMissed`).
   * These leave `missed` and `outstanding` entirely — a week the athlete spent
   * injured must not be scored as a week of failures they already explained.
   */
  excused: number;
  /**
   * Missed days the athlete let go (missed-session recovery). Out of `missed`:
   * dropping a session on purpose is adjusting the plan, not falling short of
   * it. An excused day is counted as excused, even if it was also let go.
   */
  letGo: number;
  totalDurationMin: number;
  avgRpe: number | null;
}

/** Change against the week before. Null where one side has nothing to compare. */
export interface WeeklyReviewDeltas {
  sessionsLogged: number;
  totalDurationMin: number;
  avgRpe: number | null;
}

/** An all-time best first achieved inside the week. */
export interface WeeklyReviewPersonalRecord {
  exerciseName: string;
  customLabel: string | null;
  category: string;
  metric: PersonalRecordMetric;
  value: number;
  date: string;
  workoutLogId: string;
}

/** An injury/illness/travel/rest range overlapping the week. */
export interface WeeklyReviewAnnotation {
  id: string;
  type: string;
  startDate: string;
  endDate: string;
  note: string | null;
}

export interface WeeklyReview {
  /** Monday, YYYY-MM-DD. */
  weekStart: string;
  /** Sunday, inclusive. */
  weekEnd: string;
  /** The timezone the week was resolved in — UTC when the athlete's is unusable. */
  timezone: string;
  /** True when the week is still running, so totals read as "so far". */
  isCurrentWeek: boolean;
  /** The athlete's sessions-per-week target (`users.weeklyGoal`). */
  weeklyGoal: number;
  /** False when the plan held no sessions this week (rest days are not sessions) — no completion framing applies. */
  hasPlan: boolean;
  current: WeeklyReviewCounts;
  previous: WeeklyReviewCounts;
  deltas: WeeklyReviewDeltas;
  sessions: WeeklyReviewSession[];
  plannedDays: WeeklyReviewPlannedDay[];
  personalRecords: WeeklyReviewPersonalRecord[];
  annotations: WeeklyReviewAnnotation[];
  /** What the athlete said they wanted from this week. Null until they write one. */
  intent: string | null;
  /**
   * The intent they set for the week before, shown back at the top of this
   * review. Recall is the whole value — nothing scores the week against it.
   */
  previousIntent: string | null;
  /** The week's graded runs in one line; null when the week had none. Absent without grades. */
  gradeSummary?: WeeklyReviewGradeSummary | null;
}
