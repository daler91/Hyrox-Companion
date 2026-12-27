import type {
  AthleteFactCategory,
  BodySystemLoadOverview,
  CoachNoteInputs,
  PlanDayPriority,
  PlanDaySkipReason,
  RaceReadiness,
  TimelineAnnotationType,
  TrainingLoadOverview,
} from "@shared/schema";

import type { PromptExerciseSet } from "../prompts/exerciseSetFormatter";
import type { ExerciseSelectionBrief } from "../services/ai/exerciseSelection";
import type { TrainingTargets } from "../services/workoutEngine/trainingTargets";

/**
 * A dated absence the athlete declared on their timeline, near enough to the
 * present that the coach should reason about it.
 */
export interface CoachAbsence {
  startDate: string;
  endDate: string;
  type: TimelineAnnotationType;
  note?: string | null;
  /** The range covers the athlete's today — they are in it right now. */
  active: boolean;
  /** `injury` or `illness`, as opposed to the circumstantial travel/rest. */
  medical: boolean;
}

/**
 * A fact from the athlete card (coach-memory spec, Path C) as the coach reads
 * it: the athlete's own words, what it is about, and when they are next
 * asked whether it is still true.
 */
export interface CoachAthleteFact {
  fact: string;
  category: AthleteFactCategory;
  reviewOn: string;
}

/**
 * Compact summary of an athlete's MAF test history for the coaching context.
 * Surfaced only for MAF-method athletes. The trend is compliance/cadence-based
 * (how well recent tests held the MAF ceiling, and how recently the athlete
 * tested) — pace-at-fixed-HR isn't included because logged runs don't yet
 * carry distance.
 */
export interface MafTrendSummary {
  /** Total MAF tests the athlete has logged. */
  testCount: number;
  /** Whole days since the most recent MAF test, or null when none logged. */
  lastTestDaysAgo: number | null;
  /** Compliance classification of the most recent test, or null. */
  latestClassification: "compliant" | "mostly_compliant" | "over_ceiling" | null;
  /** Compliance percentage of the most recent test (0-100), or null. */
  latestCompliancePct: number | null;
  /** Direction of the compliance trend across logged tests. */
  complianceTrend: "improving" | "flat" | "declining" | "insufficient_data";
}

/**
 * Compact summary of an athlete's recent fuelling vs training load + targets,
 * injected into the coach chat and auto-suggestions context. Present only when
 * the nutrition feature is enabled AND the athlete has logged food or set a
 * target; absent otherwise so the prompt is unchanged for non-nutrition users.
 */
export interface NutritionCoachContext {
  /** Length of the look-back window in days. */
  windowDays: number;
  /** Days in the window with any food logged. */
  loggedDaysCount: number;
  avgCalories: number;
  avgProteinG: number;
  avgCarbG: number;
  avgFatG: number;
  /** The athlete's current daily target, when one is set. */
  target?: {
    calories: number | null;
    proteinG: number | null;
    carbG: number | null;
    fatG: number | null;
  };
  /**
   * Up to 3 highest training-load days with that day's intake (to spot
   * under-fuelling), null when no food was logged that day.
   */
  highLoadDays: Array<{
    date: string;
    utss: number;
    intake: { calories: number; proteinG: number } | null;
  }>;
  /** `microDate`'s tracked micronutrients below 50% of reference intake, formatted e.g. "Iron 32%". */
  lowMicros: string[];
  /** The day the micros were judged on: the latest complete logged day. Absent when there is none. */
  microDate?: string;
  /**
   * Pre/post fuelling target for the next upcoming planned session (Phase 3b),
   * from the athlete's saved expected duration/RPE or an estimate derived from
   * the planned exercise table. Absent when there is no upcoming planned day.
   */
  nextSessionFuelling?: {
    date: string;
    focus: string;
    /** Effective inputs fed to the calculator (null = calculator assumed a default). */
    durationMin: number | null;
    rpe: number | null;
    /** True when duration/RPE came from the exercise-table estimate, not athlete-set values. */
    estimated: boolean;
    preCarbG: number;
    postCarbG: number;
    postProteinG: number;
  };
}

export interface TrainingContext {
  totalWorkouts: number;
  completedWorkouts: number;
  plannedWorkouts: number;
  missedWorkouts: number;
  skippedWorkouts: number;
  /**
   * Missed sessions the athlete then let go (missed-session recovery). Not in
   * `missedWorkouts` or `completionRate`: a decision about the plan, not a
   * lapse. Optional so contexts built without it read as none.
   */
  letGoWorkouts?: number;
  /**
   * Of the plan's sessions that came due, the whole percent done. Workouts
   * logged beside the plan are in `completedWorkouts` and not in this. Null when
   * no planned session has come due, which is no rate rather than 0%.
   */
  completionRate: number | null;
  currentStreak: number;
  /**
   * The athlete's local calendar date ("YYYY-MM-DD") at context-build time,
   * resolved against their saved timezone. Anchors the coach's notion of
   * "today"/"tomorrow" so it doesn't infer the date from workout data and land
   * a day behind for far-offset users.
   */
  currentDate?: string;
  /**
   * The athlete's standing constraints in their own words — the injuries and
   * limitations captured by the plan wizard and editable in Settings. Always
   * true until they clear it, unlike the dated `absences` below.
   */
  trainingConstraints?: string | null;
  /**
   * The athlete card: the active facts the athlete told us are true every
   * week. Top level rather than inside coachingInsights (coach-memory spec §4):
   * the zero-workout chat prompt has to render it too, and coachingInsights is
   * flattened into the persisted ai_inputs_used audit, where athlete free text
   * doesn't belong.
   */
  athleteFacts?: CoachAthleteFact[];
  /**
   * Declared absences overlapping the window the coach reasons about. Dated,
   * and they expire on their own; a healed injury stops being mentioned without
   * the athlete having to remember to delete it.
   */
  absences?: CoachAbsence[];
  /** Persisted MAF aerobic heart-rate ceiling (bpm) from the user profile, when set. */
  mafHr?: number | null;
  /** MAF test history/trend summary; present only for MAF-method athletes. */
  mafTrend?: MafTrendSummary;
  weeklyGoal?: number;
  /**
   * The athlete's units, with an unset preference already resolved to the
   * column defaults (kg, km) by buildTrainingContext. Required, so a prompt
   * renderer never has to guess (docs/adr-units.md rule 4, tech debt #50).
   */
  weightUnit: string;
  distanceUnit: string;
  /** Recent fuelling vs training load + targets; present only when the nutrition feature is on and the athlete has logged food or set a target. */
  nutrition?: NutritionCoachContext;
  /**
   * What the athlete's own history says about exercise choice — familiar
   * lifts, ranked needs with candidate exercises, constraint substitutes, and
   * the shape of the coming week. Built by buildTrainingContext from data it
   * already loads; see server/services/ai/exerciseSelection.ts.
   */
  exerciseSelection?: ExerciseSelectionBrief;
  /**
   * The athlete's current estimated 1RMs and run paces, from the workout
   * engine (server/services/workoutEngine/trainingTargets.ts).
   */
  trainingTargets?: TrainingTargets;
  recentWorkouts: Array<{
    date: string;
    focus: string;
    mainWorkout: string;
    status: string;
    rpe?: number | null;
    duration?: number | null;
    athleteNote?: string | null;
    exerciseDetails?: PromptExerciseSet[];
  }>;
  upcomingWorkouts?: Array<{
    planDayId?: string;
    date: string;
    focus: string;
    mainWorkout: string;
    accessory?: string | null;
    notes?: string | null;
    exerciseDetails?: PromptExerciseSet[];
    aiSource?: "rag" | "legacy" | "review" | "load_governor" | "progression" | null;
    aiRationale?: string | null;
    aiNoteUpdatedAt?: string | Date | null;
    aiInputsUsed?: CoachNoteInputs | null;
    /** Key, supporting or optional — how much the session matters to the plan. */
    priority?: PlanDayPriority | null;
    /** Set by the race date (race, shakeout, recovery): shown, never rewritten (AI29). */
    raceDerived?: boolean;
  }>;
  exerciseBreakdown: Record<string, number>;
  structuredExerciseStats?: Record<
    string,
    {
      count: number;
      maxWeight?: number;
      maxDistance?: number;
      bestTime?: number;
      avgReps?: number;
    }
  >;
  activePlan?: {
    name: string;
    totalWeeks: number;
    currentWeek?: number;
    goal?: string | null;
  };
  coachingInsights?: {
    rpeTrend: "rising" | "stable" | "falling" | "insufficient_data";
    avgRpeLast3?: number;
    avgRpePrior3?: number;
    fatigueFlag: boolean;
    undertrainingFlag: boolean;
    stationGaps: Array<{
      station: string;
      daysSinceLastTrained: number | null;
    }>;
    planPhase?: {
      currentWeek: number;
      totalWeeks: number;
      phaseLabel: "early" | "build" | "peak" | "taper" | "race_week";
      progressPct: number;
      remainingPhases: Array<"early" | "build" | "peak" | "taper" | "race_week">;
    };
    weeklyVolume?: {
      thisWeekCompleted: number;
      lastWeekCompleted: number;
      goal: number;
      trend: "increasing" | "stable" | "decreasing";
    };
    /**
     * Recent skips whose reason the athlete volunteered, newest first, capped.
     * The reasons are a CHECK-constrained enum, not free text, so carrying
     * them here cannot leak athlete prose into the persisted
     * `ai_inputs_used` audit that hand-flattens this object.
     */
    recentSkips?: Array<{
      date: string;
      focus: string;
      reason: PlanDaySkipReason;
    }>;
    /**
     * Missed sessions of the last two weeks that mattered (key or supporting),
     * newest first, capped, with what the athlete decided about each — let it
     * go, or not decided yet. Folded and shortened ones have moved and are
     * upcoming.
     */
    recentMisses?: Array<{
      date: string;
      focus: string;
      priority: PlanDayPriority;
      decision: "let_go" | "undecided";
      /**
       * The athlete can still move it themselves: undecided and inside the
       * recovery window (the timeline's `recoverable`). Otherwise it is
       * settled, and the plan carries on without it.
       */
      movable?: boolean;
      /** Days before the athlete's today it was missed on. */
      daysAgo?: number;
      /**
       * What the session was, as its plan day wrote it. Athlete-editable free
       * text: sanitize it before it reaches a prompt, as `focus`.
       */
      mainWorkout?: string;
    }>;
    // Canonical training-load summary (shared with the analytics tab). Kept as a
    // direct reference so the coaching prompt context never drifts from the
    // source-of-truth shape in shared/schema.
    loadGovernor?: TrainingLoadOverview;
    /**
     * Load by body system: session RPE × minutes split into aerobic, running
     * impact, leg muscle and upper-body pull, each against its own usual week.
     * The same model the Analytics card renders, over the same training
     * sessions. Present when any system carries load; the prompt block
     * self-suppresses unless one stands out.
     */
    bodySystemLoad?: BodySystemLoadOverview;
    progressionFlags: Array<{
      /** Catalogue key, or the athlete's own label for a custom exercise. */
      exercise: string;
      flag: "plateau" | "progressing" | "regressing" | "new";
      detail: string;
    }>;
    decisionTree?: {
      currentPhase: "reset_repair" | "aerobic_base" | "bridge" | "performance";
      allowedWorkoutTypes: Array<
        | "rest"
        | "mobility"
        | "easy_aerobic"
        | "skill_technique"
        | "strength"
        | "threshold"
        | "race_pace"
        | "hyrox_simulation"
      >;
      intensityPermitted: boolean;
      rationaleCodes: string[];
    };
    /**
     * Deterministic race-day form readiness (TSB taper guidance). Derived for
     * free from `loadGovernor.tsb` via computeRaceReadiness — the always-on
     * coach context never triggers the costly AI race prediction. Present only
     * when status !== "insufficient_data".
     */
    raceReadiness?: RaceReadiness;
    /**
     * Top recent strength/performance bests (last ~10 weeks of logged sets),
     * display-ready and capped to ~8 entries so the prompt stays bounded. These
     * anchor progressive-overload decisions (e.g. e1RM) and let the coach
     * acknowledge recent progress.
     */
    personalRecords?: Array<{ exercise: string; metric: string; display: string }>;
    /** Count of recent bests set within the last 7 days (from the same window). */
    prsThisWeek?: number;
    /**
     * Plan adherence: the mean compliance % over the plan's sessions that came
     * due in the window, one never done counting 0. Absent when too few were due.
     */
    compliance?: { avgPct: number; dueSessions: number; windowDays: number };
    /** Movement patterns not trained in 10+ days (or never), for non-station balance. */
    neglectedPatterns?: Array<{ label: string; daysSince: number | null }>;
    /** Muscle groups not trained in 10+ days (or never), for balance gaps. */
    neglectedMuscles?: Array<{ label: string; daysSince: number | null }>;
  };
}
