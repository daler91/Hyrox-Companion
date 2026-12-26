import { relations, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

import type { Minutes } from "../units";
import type { DeviceActivitySnapshot } from "./deviceActivity";
import {
  type AthleteFactCategory,
  athleteFactCategoryEnum,
  type AthleteFactSource,
  athleteFactSourceEnum,
  chatFeedbackEnum,
  chatMessageKindEnum,
  deviceLinkSourceEnum,
  devicePlatformEnum,
  MEAL_TYPES,
  type PlanDayMoveKind,
  planDayMoveKindEnum,
  planDayPriorityEnum,
  planDayRecoveryEnum,
  planDaySkipReasonEnum,
  recycleBinEntityTypeEnum,
  sessionStreamStatusEnum,
  workoutStatusEnum,
} from "./enums";
import type { SessionStreamSamples } from "./sessionStream";
import type {
  ChatAttachment,
  ChatFactProposal,
  ChatSafetyNotice,
  CoachNoteInputs,
  PlanAdjustmentProposalPayload,
  PlanDayRecoveryUndo,
  PlanEngineState,
  PlanProposalApplyUndo,
  RagInfo,
  RecycleBinPayload,
} from "./types";

/**
 * Render a TS value list as the quoted literal list inside a CHECK constraint's
 * `IN (...)`, so the constraint and the constant it mirrors cannot drift apart.
 *
 * Several CHECKs used to hardcode a copy of a list that also exists in
 * TypeScript — `foods_source_check` was dropped and re-added across three
 * consecutive migrations chasing one such copy. Deriving the SQL means adding a
 * value to the constant is the only edit; `checkConstraints.test.ts` then fails
 * until the matching migration is written, so the DB side can't be forgotten.
 *
 * `sql.raw` is required here (the values are part of the DDL text, not bound
 * parameters), so every value is checked against a strict identifier pattern
 * first. These lists are compile-time constants, not input, and this keeps it
 * that way.
 *
 * `separator` exists only to reproduce each constraint's existing formatting
 * byte for byte, so switching to this helper implies no migration.
 */
export function inValues(values: readonly string[], separator: ", " | "," = ", ") {
  for (const value of values) {
    if (!/^[a-z0-9_]+$/.test(value)) {
      throw new Error(`unsafe CHECK constraint value: ${JSON.stringify(value)}`);
    }
  }
  return sql.raw(values.map((value) => `'${value}'`).join(separator));
}

// pgvector custom type: maps PostgreSQL vector(N) ↔ TypeScript number[]
const vector = customType<{
  data: number[];
  driverData: string;
  config: { dimensions: number };
}>({
  dataType(config) {
    return `vector(${config?.dimensions ?? 1536})`;
  },
  fromDriver(value: string): number[] {
    return value.slice(1, -1).split(",").map(Number);
  },
  toDriver(value: number[]): string {
    return `[${value.join(",")}]`;
  },
});

// User table
export const users = pgTable("users", {
  id: varchar("id", { length: 255 })
    .primaryKey()
    .default(sql`gen_random_uuid()`),
  email: varchar("email", { length: 255 }).unique(),
  firstName: varchar("first_name", { length: 255 }),
  lastName: varchar("last_name", { length: 255 }),
  profileImageUrl: varchar("profile_image_url", { length: 255 }),
  weightUnit: varchar("weight_unit", { length: 255 }).default("kg"),
  distanceUnit: varchar("distance_unit", { length: 255 }).default("km"),
  // IANA timezone name (e.g. "America/Chicago", "Europe/London") used by the
  // email scheduler and any "this week" / "yesterday" math that must align
  // with the athlete's local calendar rather than server UTC (review C10).
  // Auto-detected on the client via Intl.DateTimeFormat after first sign-in;
  // defaults to "UTC" so the column is non-null pre-detection.
  userTimezone: varchar("user_timezone", { length: 64 }).default("UTC").notNull(),
  weeklyGoal: integer("weekly_goal").default(5),
  // Per-user meal-pattern preset: how many eating meals/day the per-meal fuel
  // targets are split across (3, 4, or 5). Default 4 preserves the prior fixed
  // breakfast/lunch/dinner/snack split.
  mealSchedule: integer("meal_schedule").default(4),
  // Master email toggle. When false, no email is ever sent. When true,
  // the per-type toggles below decide which email categories actually
  // go out. New users must explicitly opt in (GDPR compliance).
  emailNotifications: boolean("email_notifications").default(false),
  emailWeeklySummary: boolean("email_weekly_summary").default(false),
  emailMissedReminder: boolean("email_missed_reminder").default(false),
  showAdherenceInsights: boolean("show_adherence_insights").default(true),
  // AI coach requires explicit consent before first use because workout
  // data is sent to Google Gemini for processing.
  aiCoachEnabled: boolean("ai_coach_enabled").default(false),
  // When true, conversational plan-adjustment proposals from the coach chat
  // are applied immediately instead of waiting for an explicit Apply tap.
  coachAutoApplyPlanChanges: boolean("coach_auto_apply_plan_changes").default(false),
  trainingStyleId: text("training_style_id").default("balanced_default"),
  trainingStylePreviousId: text("training_style_previous_id"),
  trainingStyleChangedAt: timestamp("training_style_changed_at", { withTimezone: true }),
  trainingStyleRecomputeNow: boolean("training_style_recompute_now").default(false),
  onboardingCompleted: boolean("onboarding_completed").default(false).notNull(),
  // Athlete competition profile — drives HYROX station load standards and the
  // benchmark fallbacks used by the Race Predictor. `division` defaults to the
  // recreational "open" standard; `gender` is nullable (null ≡ not yet
  // answered, treated as "prefer_not_to_say" by the predictor). 32, not 16:
  // "prefer_not_to_say" is 17 characters, and at 16 every save carrying it
  // failed with a 500 (onboarding audit C2).
  division: varchar("division", { length: 16 }).default("open"),
  gender: varchar("gender", { length: 32 }),
  // General athlete age, collected for every user (profile/onboarding) and used
  // by the Race Predictor to pick an age cohort. Distinct from `mafAge`, which
  // is only set during MAF onboarding — so balanced-style athletes previously
  // had no age signal and fell back to the all-ages cohort (review W17).
  age: integer("age"),
  // Body-composition inputs for the calculated-nutrition-targets feature
  // (BMR/TDEE via Mifflin–St Jeor). Stored CANONICAL (kg/cm), not the user's
  // display unit: these are formula inputs like maf_test_results, not parsed
  // workout weights, so the S5 stored-unit invariant does not apply — the UI
  // converts at the input/display edge only. All nullable (profiles are partial;
  // the calc degrades gracefully and is gated client-side until complete).
  bodyweightKg: real("bodyweight_kg"),
  heightCm: real("height_cm"),
  // Training-load physiological baselines for objective cardio load (hrTSS/TSS).
  // All nullable: when unset, the load model falls back to age-estimated max HR
  // (Tanaka) plus a default resting HR, and power TSS is skipped. bpm/bpm/watts.
  restingHr: integer("resting_hr"),
  maxHr: integer("max_hr"),
  ftp: integer("ftp"),
  // Mifflin–St Jeor activity multiplier bucket. null ⇒ calc unavailable.
  activityLevel: varchar("activity_level", { length: 24 }), // sedentary|light|moderate|active|very_active
  // Weight-goal DIRECTION for the calorie adjustment. Distinct from weeklyGoal
  // (training sessions/week). null/maintain ⇒ no adjustment.
  weightGoalDirection: varchar("weight_goal_direction", { length: 16 }), // lose|maintain|gain
  // Target rate of weight change in kg/week (canonical). Magnitude only; the
  // sign comes from weightGoalDirection. null ⇒ treated as 0 (maintain).
  weightGoalRateKgPerWeek: real("weight_goal_rate_kg_per_week"),
  // The older free-text "Injuries & Limitations" note, in the athlete's own
  // words. The athlete card (athlete_facts) has replaced it: the plan
  // generator's `injuries` box now goes onto the card a fact per sentence
  // (moveStatementsToCard), and nothing writes this column except to clear
  // it, which happens once the whole note fits on the card or when the
  // athlete removes it from Settings. Until then the AI prompts still read it.
  //
  // It was kept, rather than discarded after plan generation, so a constraint
  // typed once ("no sled at my gym") reached every later plan, and clearable,
  // because a constraint that has resolved must be forgettable, which is
  // exactly what maf_injury_illness_medication (write-once at onboarding,
  // permanently -10bpm, no way to un-set) gets wrong.
  trainingConstraints: text("training_constraints"),
  mafAge: integer("maf_age"),
  mafInjuryIllnessMedication: boolean("maf_injury_illness_medication"),
  mafConsistency: text("maf_consistency"),
  mafTrend: text("maf_trend"),
  // Maffetone's own 180-Formula category, answered directly (audit M6). One of
  // MafCategory in shared/maf.ts. Null = the athlete answered only the legacy
  // proxy questions above, whose derivation approximates his categories.
  mafCategory: text("maf_category"),
  mafHrDataAvailable: boolean("maf_hr_data_available"),
  mafHr: integer("maf_hr"),
  mafBaselineTestScheduledAt: timestamp("maf_baseline_test_scheduled_at", { withTimezone: true }),
  isAutoCoaching: boolean("is_auto_coaching").default(false),
  lastWeeklySummaryAt: timestamp("last_weekly_summary_at"),
  lastMissedReminderAt: timestamp("last_missed_reminder_at"),
  // Further opt-in email categories (same master-toggle rule as above) and
  // their claim ledgers. The review reminder goes out on the athlete's local
  // Sunday evening; the session brief and analysis digest go out at
  // `notifyHour`. All default off: existing subscribers consented to the
  // summary and missed reminder, not to new categories.
  emailWeeklyReviewReminder: boolean("email_weekly_review_reminder").default(false),
  emailTodaySession: boolean("email_today_session").default(false),
  emailAnalysisDigest: boolean("email_analysis_digest").default(false),
  // Local hour (0–23) the hourly email tick fires for this athlete. Nullable
  // with a default like weeklyGoal/mealSchedule; readers coalesce to 7.
  notifyHour: integer("notify_hour").default(7),
  // Per-email send-hour overrides. Null — the default for every athlete,
  // including everyone who predates these columns — means "use notifyHour",
  // except the review reminder, whose unset moment stays the Sunday evening
  // hour it has always gone out at. Resolved by resolveNotifyHour()
  // (shared/notifyHours.ts), the one place the fallback rule lives.
  notifyHourWeeklySummary: integer("notify_hour_weekly_summary"),
  notifyHourMissedReminder: integer("notify_hour_missed_reminder"),
  notifyHourWeeklyReviewReminder: integer("notify_hour_weekly_review_reminder"),
  notifyHourTodaySession: integer("notify_hour_today_session"),
  notifyHourAnalysisDigest: integer("notify_hour_analysis_digest"),
  lastWeeklyReviewReminderAt: timestamp("last_weekly_review_reminder_at"),
  lastTodaySessionAt: timestamp("last_today_session_at"),
  lastAnalysisDigestAt: timestamp("last_analysis_digest_at"),
  // Nutrition push reminders (opt-in, push-only — no email counterpart) and
  // their send-claim ledgers, same claim-before-send pattern as the email
  // reminders above.
  pushRefuelReminder: boolean("push_refuel_reminder").default(false),
  pushLoggingReminder: boolean("push_logging_reminder").default(false),
  lastRefuelReminderAt: timestamp("last_refuel_reminder_at"),
  lastLoggingReminderAt: timestamp("last_logging_reminder_at"),
  // Stamped immediately BEFORE the Clerk identity is deleted during account
  // erasure, and only ever cleared by the row itself disappearing. A row still
  // carrying this stamp is an erasure that stopped after the point of no
  // return: the athlete has no identity left to authenticate with, so they can
  // never retry it and their data would sit here forever. The erasure sweep
  // (server/cron.ts) finishes any such row — see docs/operations/account-erasure.md.
  erasureRequestedAt: timestamp("erasure_requested_at", { withTimezone: true }),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  check("users_notify_hour_check", sql`notify_hour IS NULL OR (notify_hour BETWEEN 0 AND 23)`),
  check(
    "users_notify_hour_weekly_summary_check",
    sql`notify_hour_weekly_summary IS NULL OR (notify_hour_weekly_summary BETWEEN 0 AND 23)`,
  ),
  check(
    "users_notify_hour_missed_reminder_check",
    sql`notify_hour_missed_reminder IS NULL OR (notify_hour_missed_reminder BETWEEN 0 AND 23)`,
  ),
  check(
    "users_notify_hour_weekly_review_reminder_check",
    sql`notify_hour_weekly_review_reminder IS NULL OR (notify_hour_weekly_review_reminder BETWEEN 0 AND 23)`,
  ),
  check(
    "users_notify_hour_today_session_check",
    sql`notify_hour_today_session IS NULL OR (notify_hour_today_session BETWEEN 0 AND 23)`,
  ),
  check(
    "users_notify_hour_analysis_digest_check",
    sql`notify_hour_analysis_digest IS NULL OR (notify_hour_analysis_digest BETWEEN 0 AND 23)`,
  ),
  // The missed-day sweep reads one timezone's athletes at a time
  // (PlanStorage.markMissedPlanDays). PF16 (CODEBASE_ANALYSIS_2026-10-03)
  index("idx_users_user_timezone").on(table.userTimezone),
]);

export const rateLimitBuckets = pgTable(
  "rate_limit_buckets",
  {
    key: text("key").primaryKey(),
    hitCount: integer("hit_count").notNull().default(0),
    resetAt: timestamp("reset_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("idx_rate_limit_buckets_reset_at").on(table.resetAt)],
);

export const serverRuntimeCache = pgTable(
  "server_runtime_cache",
  {
    key: text("key").primaryKey(),
    value: jsonb("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_server_runtime_cache_expires_at").on(table.expiresAt),
    // text_pattern_ops lets deleteRuntimeCachePrefix()'s `key LIKE 'prefix%'`
    // use an index regardless of the database's default collation (a plain btree
    // on a non-C collation can't serve a LIKE-prefix scan). See review L4.
    index("idx_server_runtime_cache_key_pattern").on(table.key.op("text_pattern_ops")),
  ],
);

// Canonical analytics surfaces whose last computed result is persisted so it
// can be shown instantly on open and refreshed by the midnight cron. Kept in
// sync with the analytics_results check constraint below.
export const ANALYTICS_FEATURES = [
  "coach_insights",
  "race_prediction",
  "nutrition_insights",
  "overview_analysis",
] as const;
export type AnalyticsFeature = (typeof ANALYTICS_FEATURES)[number];

// Durable "last computed result" for the expensive analytics surfaces (Coach
// Insights, Race Predictor). Unlike serverRuntimeCache this is NOT expiry-based:
// the row persists until the next recompute so the client can paint the
// previous result instantly on open (no spinner/blank), and the midnight cron
// can tell whether a newer workout has landed since it was generated. One row
// per (user, feature), upserted on the unique index.
export const analyticsResults = pgTable(
  "analytics_results",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    feature: text("feature").notNull(),
    payload: jsonb("payload").notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true }).notNull().defaultNow(),
    // Calendar date (YYYY-MM-DD) of the athlete's latest logged workout AT the
    // moment this result was generated. The cron compares the CURRENT latest
    // workout date against this to decide staleness — a robust ISO-string
    // compare that sidesteps the date-vs-timestamp mismatch (workout.date is a
    // calendar day with no time component, generatedAt is a timestamp).
    lastWorkoutDateAtGeneration: date("last_workout_date_at_generation"),
    // How many rows the athlete's anchor table held at generation time (workout
    // logs, or food-log entries for nutrition_insights). The date alone cannot
    // see a change that does not move it (audit L16): a second session on the
    // same day, or deleting anything that is not the single latest row, both
    // leave the date identical while the history the analysis was computed over
    // has changed. NULL on rows written before this column existed, which
    // computeStale treats as "no count recorded" and falls back to the
    // date-only test — so deploying this does not mark every stored result
    // stale at once.
    entryCountAtGeneration: integer("entry_count_at_generation"),
    // Local calendar date of the last cron recompute — the once-per-day claim
    // guard so at-least-once job delivery (or a DST-doubled local hour) can't
    // recompute the same feature twice in one day.
    recomputedOn: date("recomputed_on"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_analytics_results_user_feature").on(table.userId, table.feature),
    index("idx_analytics_results_feature").on(table.feature),
    check(
      "analytics_results_feature_check",
      sql`feature IN ('coach_insights', 'race_prediction', 'nutrition_insights', 'overview_analysis')`,
    ),
  ],
);

export type AnalyticsResult = typeof analyticsResults.$inferSelect;

export const trainingPlans = pgTable(
  "training_plans",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    sourceFileName: text("source_file_name"),
    totalWeeks: integer("total_weeks").notNull(),
    goal: text("goal"),
    startDate: date("start_date"),
    endDate: date("end_date"),
    // The athlete's race day, captured when the end date is flagged as the race
    // date. Stored separately from endDate because scheduling derives endDate from
    // the Monday-aligned plan days, which can drift a few days off the true race day.
    raceDate: date("race_date"),
    // Plan lifecycle. NULL = live. A date means the athlete stopped training this
    // plan from that day — they switched goals, or archived it by hand.
    //
    // A DATE rather than a boolean/status because retirement has to be reversible
    // in both directions of time. Days BEFORE it are real history: they keep their
    // completed/missed status, stay in the adherence denominator, and still resolve
    // through getPlanForDate for a past date, so a workout logged three weeks ago
    // is still attributed to the plan that actually prescribed it. Days ON OR AFTER
    // it are training the athlete deliberately walked away from, and are excluded
    // everywhere. A flag would have had to rewrite the past to say the same thing.
    //
    // It also keeps the plan_days state machine intact: because retirement is dated
    // and the sweep only ever touches days in the past, nothing has to walk `missed`
    // back to `planned` — a transition shared/schema/enums.ts documents as FORBIDDEN.
    //
    // The date itself is EXCLUDED: a plan retired on D covers dates < D.
    retiredOn: date("retired_on"),
    generationStatus: text("generation_status").notNull().default("ready"),
    generationError: text("generation_error"),
    // When AI generation began, used by the startup sweep to fail plans left
    // `pending`/`generating` by a worker that crashed mid-job (S2). DEFAULT now()
    // backfills existing rows harmlessly — only stuck pending/generating rows are
    // ever swept, and those are all newly created.
    generationStartedAt: timestamp("generation_started_at").defaultNow(),
    // The workout engine's memory of this plan: the run fitness its paces were
    // written against and the logged workouts it has already adapted the plan
    // to (server/services/workoutEngine/adaptation.ts). Server-managed. NULL for
    // plans made before the engine existed or imported by hand — the first
    // adaptation pass initialises it.
    engineState: jsonb("engine_state").$type<PlanEngineState>(),
  },
  (table) => [
    index("idx_training_plans_user_id").on(table.userId),
    check(
      "training_plans_generation_status_check",
      sql`generation_status IN ('pending', 'generating', 'ready', 'failed')`,
    ),
    // The airtight half of the in-flight guard: hasInFlightPlanGeneration's
    // SELECT is check-then-act, so two concurrent /plans/generate requests can
    // both pass it — this index makes the second INSERT fail with 23505 (mapped
    // back to the same PLAN_GENERATION_IN_PROGRESS 409) instead of enqueueing a
    // duplicate AI generation. Partial, so finished plans (ready/failed — every
    // historical row) are unaffected, and the startup stuck-generation sweep
    // keeps a crashed worker from wedging the athlete behind it.
    uniqueIndex("uq_training_plans_user_in_flight")
      .on(table.userId)
      .where(sql`generation_status IN ('pending', 'generating')`),
  ],
);

export const planDays = pgTable(
  "plan_days",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    planId: varchar("plan_id", { length: 255 })
      .notNull()
      .references(() => trainingPlans.id, { onDelete: "cascade" }),
    weekNumber: integer("week_number").notNull(),
    dayName: text("day_name").notNull(),
    focus: text("focus").notNull(),
    mainWorkout: text("main_workout").notNull(),
    accessory: text("accessory"),
    notes: text("notes"),
    scheduledDate: date("scheduled_date"),
    status: text("status").default("planned"),
    aiSource: text("ai_source"),
    aiRationale: text("ai_rationale"),
    aiNoteUpdatedAt: timestamp("ai_note_updated_at", { withTimezone: true }),
    aiInputsUsed: jsonb("ai_inputs_used").$type<CoachNoteInputs>(),
    // Athlete's expected duration (minutes) + intensity (RPE 1–10) for a planned
    // session. Drives per-session fuelling targets before the workout is logged;
    // nullable, so an unset session estimates from the planned exercise table or
    // falls back to a moderate-session baseline.
    expectedDurationMin: integer("expected_duration_min"),
    expectedRpe: integer("expected_rpe"),
    // Planned local start time as minutes-from-midnight (0–1439), nullable. Drives
    // which meals are the pre/recovery meals in the per-meal fuel targets (morning
    // vs midday vs evening session); null falls back to the morning assumption.
    plannedTimeOfDayMin: integer("planned_time_of_day_min"),
    // Why a skipped session was skipped, when the athlete volunteers it. Kept
    // separate from `notes` because that column carries the prescription and is
    // overwritten from the workout log on a completed→planned transition.
    // Cleared whenever the day transitions away from `skipped`.
    skipReason: text("skip_reason"),
    // key / supporting / optional (planDayPriorityEnum). NULL = never set by
    // the athlete; reads infer a tier from the session (sessionPriority.ts).
    priority: text("priority"),
    // What the athlete decided about this session after missing it
    // (planDayRecoveryEnum): folded or shortened onto another day, or let go.
    // NULL = no decision, which is the missed state the timeline asks about.
    recovery: text("recovery"),
    // The date the session was on when it was missed, kept when recovery moves
    // it, so the card can say where it came from. NULL unless it was moved.
    missedOn: date("missed_on"),
    // What the last fold or shorten changed (date, status, the sets a shorten
    // dropped or scaled, notes and duration it rewrote), so the athlete can
    // take it back. NULL until the session is moved; written only by recovery.
    recoveryUndo: jsonb("recovery_undo").$type<PlanDayRecoveryUndo>(),
  },
  (table) => [
    check("status_check", sql`status IN (${inValues(workoutStatusEnum)})`),
    check(
      "plan_days_skip_reason_check",
      sql`skip_reason IS NULL OR skip_reason IN (${inValues(planDaySkipReasonEnum)})`,
    ),
    check(
      "plan_days_priority_check",
      sql`priority IS NULL OR priority IN (${inValues(planDayPriorityEnum)})`,
    ),
    check(
      "plan_days_recovery_check",
      sql`recovery IS NULL OR recovery IN (${inValues(planDayRecoveryEnum)})`,
    ),
    check(
      "plan_days_expected_duration_check",
      sql`expected_duration_min IS NULL OR (expected_duration_min BETWEEN 1 AND 600)`,
    ),
    check(
      "plan_days_expected_rpe_check",
      sql`expected_rpe IS NULL OR (expected_rpe BETWEEN 1 AND 10)`,
    ),
    check(
      "plan_days_time_of_day_check",
      sql`planned_time_of_day_min IS NULL OR (planned_time_of_day_min BETWEEN 0 AND 1439)`,
    ),
    index("idx_plan_days_scheduled_date").on(table.scheduledDate),
    index("idx_plan_days_status").on(table.status),
    index("idx_plan_days_plan_week").on(table.planId, table.weekNumber),
    index("idx_plan_days_plan_status").on(table.planId, table.status),
    index("idx_plan_days_plan_scheduled").on(table.planId, table.scheduledDate),
  ],
);

export const workoutLogs = pgTable(
  "workout_logs",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    date: date("date").notNull(),
    focus: text("focus").notNull(),
    mainWorkout: text("main_workout").notNull(),
    accessory: text("accessory"),
    notes: text("notes"),
    // Snapshot of the free-text prescription copied at initial log create.
    // Completed-workout UI lets athletes edit this reference text when they
    // need to re-parse structured rows from the coach prescription.
    prescribedMainWorkout: text("prescribed_main_workout"),
    prescribedAccessory: text("prescribed_accessory"),
    prescribedNotes: text("prescribed_notes"),
    plannedSetCount: integer("planned_set_count"),
    actualSetCount: integer("actual_set_count"),
    matchedSetCount: integer("matched_set_count"),
    addedSetCount: integer("added_set_count"),
    removedSetCount: integer("removed_set_count"),
    compliancePct: integer("compliance_pct"),
    // Session length in MINUTES, and specifically MOVING time (Strava/Garmin
    // sync writes moving_time / 60; session-fuelling targets and cardio load
    // both read it as minutes).
    //
    // Moving, not elapsed, on purpose. The two differ only where the provider
    // can tell them apart — every non-GPS sport type reports a single clock
    // for both — so the choice only ever bites on outdoor work, and there the
    // gap is time spent standing still. Counting that as training time would
    // inflate HR-TSS and cardio stress, slow the pace fallback in
    // sessionEstimate/runPace, and pad the weekly duration totals in
    // Analytics; it would also disagree with Strava, which shows moving time
    // as a run's headline. The dropped stopped time is not lost: read it back
    // with `stoppedSecondsFor` on the link snapshot, which is what the
    // workout-detail header surfaces.
    duration: integer("duration").$type<Minutes>(),
    rpe: integer("rpe"),
    // Manual log's local start time as minutes-from-midnight (0–1439), nullable.
    // Device imports use the precise startedAt instant instead; this is the
    // manual-entry equivalent that drives meal placement in the per-meal fuel
    // targets (morning vs midday vs evening session).
    timeOfDayMin: integer("time_of_day_min"),
    planDayId: varchar("plan_day_id", { length: 255 }).references(() => planDays.id, {
      onDelete: "set null",
    }),
    planId: varchar("plan_id", { length: 255 }).references(() => trainingPlans.id, {
      onDelete: "set null",
    }),
    source: varchar("source", { length: 255 }).default("manual"),
    stravaActivityId: varchar("strava_activity_id", { length: 255 }),
    garminActivityId: varchar("garmin_activity_id", { length: 255 }),
    // The Health Connect exercise session this row was imported from (the
    // Android app's sync, server/services/healthConnectImport.ts).
    healthConnectId: varchar("health_connect_id", { length: 255 }),
    calories: integer("calories"),
    distanceMeters: real("distance_meters"),
    elevationGain: real("elevation_gain"),
    avgHeartrate: integer("avg_heartrate"),
    maxHeartrate: integer("max_heartrate"),
    avgSpeed: real("avg_speed"),
    maxSpeed: real("max_speed"),
    avgCadence: real("avg_cadence"),
    avgWatts: integer("avg_watts"),
    sufferScore: integer("suffer_score"),
    // True session start instant captured from Strava/Garmin at import (Phase 3).
    // Nullable: legacy rows and manual logs leave it null and fall back to the
    // pre_workout/post_workout meal-type tags on the calendar day for the
    // fuelling-around-session views (FR-3.1/3.2). No manual entry UI this phase.
    startedAt: timestamp("started_at", { withTimezone: true }),
    // Does this session count as TRAINING — i.e. as a session the athlete did?
    //
    // Not "did the body do work": a dog walk burns real calories and puts real
    // (small) load on the legs, and both of those still count. What it must not
    // do is inflate "Total Workouts", drag "Avg Duration" down, or keep a
    // training streak alive. Every Strava/Garmin activity becomes a row here —
    // commutes, walks, yoga — so without this the headline analytics count them
    // all as training.
    //
    // Derived from the provider's sport type ONCE at import (see
    // `countsAsTraining` in shared/deviceSportTypes.ts) and never re-derived:
    // after that only the athlete changes it, the same rule the device-link
    // columns below follow. Changing the defaults later therefore does not
    // rewrite anyone's history. Manual and plan-linked logs default true — the
    // athlete typed it, they meant it.
    //
    // NOT NULL on purpose. A nullable "undecided" reads nicely but makes every
    // consumer decide what NULL means, which is how two surfaces end up
    // disagreeing about the same session.
    countsAsTraining: boolean("counts_as_training").notNull().default(true),
    // ── Device activity link ────────────────────────────────────────────────
    // A Strava (later Garmin) recording is a MEASUREMENT of a session the
    // athlete planned or logged, not a workout of its own. When the sync
    // matches an activity to an existing row it fills the NULL metric columns
    // above and records the link here; a standalone import (no match) carries
    // a suggestion instead. Server-written only — omitted from the client
    // insert/update schemas (see WorkoutLogDeviceLinkColumns).
    //
    // How the activity came to sit on this row: "auto" (matcher) or "manual"
    // (athlete). NULL when no device activity is linked, which includes a
    // standalone import — that row IS the activity, nothing is linked to it.
    deviceLinkSource: text("device_link_source"),
    // Matcher score in [0, 1] for auto links; NULL for manual links.
    deviceLinkConfidence: real("device_link_confidence"),
    // True on a plan-day log an AUTO link created from the recording alone:
    // the day's prescription text, the one set synthesised from the recording
    // (none for "WeightTraining"/"Workout"), and none of the prescribed sets
    // copied in as performed. So its text is not a description of what was
    // done, and an exercise missing from its sets was never there to drop.
    //
    // Written once, when the auto link creates the log, and never cleared:
    // unlink adopts an edited log as `source = 'manual'` and clears every
    // device-link column above, and this is then the only thing on the row
    // that says the log never held the prescription. "Reopen workout" folds
    // such a log onto the day per exercise instead of replacing the day's
    // sets with it; the paths that parse set-less text into sets skip it
    // whatever its text, since its main_workout and accessory stay the
    // prescription (the athlete's description edits go to prescribed_*); and
    // unlink still treats it as the link's log once it is moved off its plan
    // day. True as well on the log a manual link creates from an import the
    // athlete had typed the session's sets into: those are on it instead of
    // the prescription, so all of the above holds for it too. False for the
    // athlete's own logs, every other manual link (which copies the
    // prescription in) and auto links made before it existed (which did too).
    // D12 (CODEBASE_ANALYSIS_2026-10-03)
    autoLinkRecordingOnly: boolean("auto_link_recording_only").notNull().default(false),
    // The raw provider row plus the metric columns the link filled, so an
    // unlink can NULL exactly those and re-create the activity as its own row.
    deviceActivity: jsonb("device_activity").$type<DeviceActivitySnapshot>(),
    // On a standalone device import: the plausible-but-uncertain match the
    // sync did not act on, for the timeline to offer ("Was this your Tuesday
    // intervals?"). Cleared when the athlete links or the row is enriched.
    suggestedPlanDayId: varchar("suggested_plan_day_id", { length: 255 }).references(
      () => planDays.id,
      { onDelete: "set null" },
    ),
    suggestedWorkoutLogId: varchar("suggested_workout_log_id", { length: 255 }).references(
      (): AnyPgColumn => workoutLogs.id,
      { onDelete: "set null" },
    ),
    suggestedLinkConfidence: real("suggested_link_confidence"),
  },
  (table) => [
    // No standalone index on userId: idx_workout_logs_user_date and
    // idx_workout_logs_user_started_at both lead with userId, so Postgres can
    // already serve a plain `WHERE user_id = ...` from either composite
    // index — a single-column sibling would be pure write-amplification on
    // one of the highest-frequency INSERT paths in the app (every logged
    // workout, every device sync). See idx_chat_messages_user_id removal.
    index("idx_workout_logs_date").on(table.date),
    index("idx_workout_logs_user_date").on(table.userId, table.date),
    index("idx_workout_logs_plan_day_id").on(table.planDayId),
    index("idx_workout_logs_plan_id").on(table.planId),
    index("idx_workout_logs_strava_activity_id").on(table.stravaActivityId),
    index("idx_workout_logs_garmin_activity_id").on(table.garminActivityId),
    index("idx_workout_logs_source").on(table.source),
    index("idx_workout_logs_user_started_at").on(table.userId, table.startedAt),
    // Enforce Strava activity uniqueness per user at the DB layer so concurrent
    // sync requests cannot create duplicate workouts for the same activity
    // (CODEBASE_AUDIT.md §5). Partial index so non-Strava rows are unaffected.
    uniqueIndex("idx_workout_logs_user_strava_unique")
      .on(table.userId, table.stravaActivityId)
      .where(sql`${table.stravaActivityId} IS NOT NULL`),
    // Same dedupe guarantee for Garmin imports.
    uniqueIndex("idx_workout_logs_user_garmin_unique")
      .on(table.userId, table.garminActivityId)
      .where(sql`${table.garminActivityId} IS NOT NULL`),
    // And for Health Connect imports.
    uniqueIndex("idx_workout_logs_user_health_connect_unique")
      .on(table.userId, table.healthConnectId)
      .where(sql`${table.healthConnectId} IS NOT NULL`),
    check(
      "rpe_range_check",
      sql`${table.rpe} IS NULL OR (${table.rpe} >= 1 AND ${table.rpe} <= 10)`,
    ),
    check(
      "workout_logs_time_of_day_check",
      sql`${table.timeOfDayMin} IS NULL OR (${table.timeOfDayMin} >= 0 AND ${table.timeOfDayMin} <= 1439)`,
    ),
    index("idx_workout_logs_suggested_plan_day_id").on(table.suggestedPlanDayId),
    index("idx_workout_logs_suggested_workout_log_id").on(table.suggestedWorkoutLogId),
    check(
      "workout_logs_device_link_source_check",
      sql`device_link_source IS NULL OR device_link_source IN (${inValues(deviceLinkSourceEnum)})`,
    ),
  ],
);

// Strava OAuth connection storage
export const stravaConnections = pgTable("strava_connections", {
  id: varchar("id", { length: 255 })
    .primaryKey()
    .default(sql`gen_random_uuid()`),
  userId: varchar("user_id", { length: 255 })
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  stravaAthleteId: varchar("strava_athlete_id", { length: 255 }).notNull(),
  // S4: these tokens are encrypted at rest (AES-256-GCM via server/crypto.ts) by
  // the storage layer and decrypted on read — despite the plain column names,
  // which lack the `encrypted_` prefix the garmin_connections columns use, for
  // historical reasons. Do not assume the stored values are plaintext.
  accessToken: text("access_token").notNull(),
  refreshToken: text("refresh_token").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  scope: text("scope"),
  lastSyncedAt: timestamp("last_synced_at"),
  // Set when Strava permanently rejects our credentials (invalid_grant on
  // refresh, or 401/403 on an API call — the user revoked the app on
  // strava.com). The row is kept as a tombstone so /status can distinguish
  // "reconnect needed" from "never connected". Cleared on successful
  // reconnect (upsert) and on any successful token refresh.
  requiresReauth: boolean("requires_reauth").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  // The Strava webhook finds an event's owners by athlete id
  // (listStravaConnectionUsersByAthleteId). Not unique: one athlete can be
  // connected to more than one account. PF17 (CODEBASE_ANALYSIS_2026-10-03)
  index("idx_strava_connections_strava_athlete_id").on(table.stravaAthleteId),
]);

// The compact Strava stream behind a graded run ("did the session do its
// job?"). One row per workout log, only for runs linked to a plan day whose
// purpose we grade (easy or threshold).
//
// A table of its own rather than a jsonb column on workout_logs: that table is
// read in bulk by the timeline, analytics and the workout list, and a stream
// column would ride along on all of them; the fetch bookkeeping (status,
// attempts, last attempt) is also not the athlete's data, and workout_logs'
// device columns already follow strict fill/unlink rules. `last_attempt_at`
// doubles as the ledger the fetcher counts against Strava's read budget.
//
// Health data derived purely from Strava: cascades with the log and the user,
// and is purged on Strava disconnect (the summary columns on the log stay).
export const workoutLogStreams = pgTable(
  "workout_log_streams",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    workoutLogId: varchar("workout_log_id", { length: 255 })
      .notNull()
      .references(() => workoutLogs.id, { onDelete: "cascade" }),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The activity the row was fetched for. A log relinked to another
    // activity no longer matches, which marks the row stale.
    stravaActivityId: varchar("strava_activity_id", { length: 255 }).notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    bucketSeconds: integer("bucket_seconds"),
    samples: jsonb("samples").$type<SessionStreamSamples>(),
    // A status code ("http_503"), never a response body.
    lastError: text("last_error"),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_workout_log_streams_workout_log").on(table.workoutLogId),
    index("idx_workout_log_streams_user").on(table.userId),
    index("idx_workout_log_streams_last_attempt").on(table.lastAttemptAt),
    check(
      "workout_log_streams_status_check",
      sql`status IN (${inValues(sessionStreamStatusEnum)})`,
    ),
    check("workout_log_streams_attempts_check", sql`attempts >= 0`),
  ],
);

export type WorkoutLogStream = typeof workoutLogStreams.$inferSelect;
export type InsertWorkoutLogStream = typeof workoutLogStreams.$inferInsert;

// Garmin Connect session storage. Unlike Strava, Garmin has no public OAuth
// for end users — we authenticate with the user's email + password against the
// reverse-engineered SSO flow used by @flow-js/garmin-connect. We store the
// credentials encrypted-at-rest (AES-256-GCM via server/crypto.ts) so we can
// re-login when the cached OAuth tokens expire (~1 year). The OAuth1/OAuth2
// token blobs are JSON, also encrypted at rest.
//
// IMPORTANT: this approach does NOT support Garmin two-step verification.
// Users with 2SV enabled will fail at login and must temporarily disable it.
export const garminConnections = pgTable("garmin_connections", {
  id: varchar("id", { length: 255 })
    .primaryKey()
    .default(sql`gen_random_uuid()`),
  userId: varchar("user_id", { length: 255 })
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  // displayName from getUserProfile() — opaque hash, not the email.
  garminDisplayName: varchar("garmin_display_name", { length: 255 }),
  // Garmin email + password, encrypted at rest (AES-256-GCM). Nullable because
  // they're cleared when a connection enters the failed state (lastError set) —
  // a broken connection needs a manual reconnect, which re-collects them, so we
  // never retain replayable credentials for a connection we won't reuse without
  // the user re-entering them (review M2). Invariant: non-null iff lastError is null.
  encryptedEmail: text("encrypted_email"),
  encryptedPassword: text("encrypted_password"),
  // JSON.stringify(IOauth1Token) and JSON.stringify(IOauth2Token), each
  // encrypted with encryptToken(). Null until the first successful login.
  encryptedOauth1Token: text("encrypted_oauth1_token"),
  encryptedOauth2Token: text("encrypted_oauth2_token"),
  // expires_at from the OAuth2 token (seconds since epoch → JS Date). Past
  // this value the OAuth2 token is re-minted from the stored OAuth1 token, with
  // no SSO login; only an OAuth1 token Garmin rejects falls back to the
  // email/password login (layer 6 in server/garmin.ts).
  tokenExpiresAt: timestamp("token_expires_at"),
  lastSyncedAt: timestamp("last_synced_at"),
  // Surfaced to the UI as a "reconnect needed" banner. Cleared on successful
  // sync. Stored as plain text since it's a generated message, not a secret.
  lastError: text("last_error"),
  createdAt: timestamp("created_at").defaultNow(),
});

// Exercise sets are either "prescribed" (owned by a planDay — the AI-generated
// plan rows the user will see in the workout detail modal) or "logged" (owned
// by a workoutLog — what the user actually did). Exactly one owner column is
// set per row; when a user logs a planned day we copy prescribed rows into a
// new workoutLog as starter rows so the plan stays pristine and the log is
// a snapshot.
//
// On logged rows, `reps`/`weight`/`distance`/`time` represent the ACTUAL
// performed values, while `plannedReps`/`plannedWeight`/`plannedDistance`/
// `plannedTime` capture the prescription at the moment the log was created.
// This lets the UI render mid-workout adjustments (e.g. dropped from 100 → 95
// lb) as a diff without losing the original plan. Prescribed rows
// (planDay-owned) leave `plannedX` NULL — the row itself is the prescription.
export const exerciseSets = pgTable(
  "exercise_sets",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    workoutLogId: varchar("workout_log_id", { length: 255 }).references(() => workoutLogs.id, {
      onDelete: "cascade",
    }),
    planDayId: varchar("plan_day_id", { length: 255 }).references(() => planDays.id, {
      onDelete: "cascade",
    }),
    exerciseName: varchar("exercise_name", { length: 255 }).notNull(),
    customLabel: text("custom_label"),
    category: varchar("category", { length: 255 }).notNull(),
    setNumber: integer("set_number").notNull().default(1),
    // Logged rows store actual values in reps/weight/distance/time. When a
    // plan row is copied into a workout log, these nullable fields snapshot the
    // original prescription so the athlete can edit actuals without losing plan
    // context.
    reps: integer("reps"),
    // UNITS (see docs/adr-units.md). Read `weightUnit` / `distanceUnit` below
    // BEFORE interpreting `weight` or `distance` — since audit L4 these columns
    // no longer share a single convention across rows:
    //
    //   weightUnit / distanceUnit SET  → the value is in THAT unit, whatever
    //              the athlete prefers today. Every row written since the L4
    //              migration says which unit it was written in, so a later
    //              preference switch converts instead of reinterpreting.
    //   weightUnit / distanceUnit NULL → the row is LEGACY: the value is in the
    //              athlete's own unit AT WRITE TIME, and that unit was never
    //              recorded. It is unrecoverable — `users.weight_unit` is a
    //              bare scalar with no history (contrast `training_style_*`,
    //              which does record previous + changed_at). Legacy rows are
    //              read as the athlete's CURRENT preference, which is exactly
    //              what the whole codebase did before L4; it is right for an
    //              athlete who never switched and wrong by ~2.2x for one who
    //              did. Backfilling them needs an assumption about real user
    //              data, so they are left alone rather than guessed at.
    //
    // Read a stamped value through `storedWeightToDisplay` /
    // `storedDistanceToDisplay` (shared/unitConversion.ts) rather than raw. A
    // read that has not been updated yet is still correct for an athlete whose
    // preference has not changed, which is why the stamp could be added without
    // touching all 23 read sites at once.
    //
    //   time     — MINUTES, canonical for every athlete and every row.
    //              Fractional values are expected: a 45-second step target is
    //              0.75. Anything arriving in seconds must be converted at the
    //              boundary (shared/units.ts secondsToMinutes), never assigned
    //              across.
    //
    // Undocumented unit conventions here produced three separate 60x errors and
    // two mislabelled renders (audit C7, H1, H2, H16, M8, L1).
    weight: real("weight"),
    distance: real("distance"),
    time: real("time").$type<Minutes>(),
    // The unit `weight` is stored in: "kg" or "lbs" on rows written since L4,
    // NULL on legacy rows. Also what makes canonicalising possible later — the
    // reason pre-L4 rows cannot be converted is precisely that this is unknown
    // for them.
    weightUnit: varchar("weight_unit", { length: 8 }),
    // The unit `distance` is stored in: "m" or "ft" (the STORED distance unit,
    // per getStoredDistanceUnit — a miles athlete stores feet). See weightUnit.
    distanceUnit: varchar("distance_unit", { length: 8 }),
    // Planned counterparts snapshot the prescription and carry the SAME units
    // as the actuals above.
    plannedReps: integer("planned_reps"),
    plannedWeight: real("planned_weight"),
    plannedDistance: real("planned_distance"),
    plannedTime: real("planned_time").$type<Minutes>(),
    blockId: varchar("block_id", { length: 255 }),
    stepNumber: integer("step_number"),
    intervalMinute: integer("interval_minute"),
    cycleNumber: integer("cycle_number"),
    stepRole: varchar("step_role", { length: 50 }),
    groupId: varchar("group_id", { length: 255 }),
    intensity: jsonb("intensity"),
    load: jsonb("load"),
    repMode: varchar("rep_mode", { length: 50 }),
    tempo: jsonb("tempo"),
    standards: jsonb("standards"),
    notes: text("notes"),
    confidence: integer("confidence"),
    sortOrder: integer("sort_order").default(0),
    // Optimistic-lock version (W18). Bumped server-side on every UPDATE.
    // Clients can opt into conflict detection by passing `expectedVersion`
    // on the PATCH body; storage returns AppError(CONFLICT, 409) when the
    // value doesn't match. Defaults to 1 so existing rows backfill without
    // breaking writes from clients that don't yet send expectedVersion.
    version: integer("version").notNull().default(1),
  },
  (table) => [
    // ⚡ Bolt: removed redundant single-column indexes on workoutLogId and planDayId.
    // They were pure write-cost taxes with no read benefit since the composite indexes
    // (idx_exercise_sets_workout_sort, idx_exercise_sets_workout_exercise, idx_exercise_sets_plan_day_sort)
    // already lead with those columns and cover these access patterns perfectly.
    index("idx_exercise_sets_plan_day_sort").on(table.planDayId, table.sortOrder),
    index("idx_exercise_sets_exercise_name").on(table.exerciseName),
    index("idx_exercise_sets_workout_sort").on(table.workoutLogId, table.sortOrder),
    index("idx_exercise_sets_workout_exercise").on(table.workoutLogId, table.exerciseName),
    check("set_number_check", sql`set_number > 0`),
    check("weight_non_negative_check", sql`weight IS NULL OR weight >= 0`),
    check("distance_non_negative_check", sql`distance IS NULL OR distance >= 0`),
    check("time_non_negative_check", sql`time IS NULL OR time >= 0`),
    check("planned_weight_non_negative_check", sql`planned_weight IS NULL OR planned_weight >= 0`),
    check(
      "planned_distance_non_negative_check",
      sql`planned_distance IS NULL OR planned_distance >= 0`,
    ),
    check("planned_time_non_negative_check", sql`planned_time IS NULL OR planned_time >= 0`),
    check("step_number_positive_check", sql`step_number IS NULL OR step_number > 0`),
    check(
      "interval_minute_non_negative_check",
      sql`interval_minute IS NULL OR interval_minute >= 0`,
    ),
    check("cycle_number_positive_check", sql`cycle_number IS NULL OR cycle_number > 0`),
    check("rep_mode_check", sql`rep_mode IS NULL OR rep_mode IN ('total', 'per_side')`),
    check("exercise_set_block_step_pair_check", sql`(block_id IS NULL) = (step_number IS NULL)`),
    // Exactly one owner — prescribed (planDay) xor logged (workoutLog).
    check(
      "exercise_set_single_owner_check",
      sql`(workout_log_id IS NULL) <> (plan_day_id IS NULL)`,
    ),
  ],
);

export const workoutStructureBlocks = pgTable(
  "workout_structure_blocks",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    workoutLogId: varchar("workout_log_id", { length: 255 }).references(() => workoutLogs.id, {
      onDelete: "cascade",
    }),
    planDayId: varchar("plan_day_id", { length: 255 }).references(() => planDays.id, {
      onDelete: "cascade",
    }),
    sectionType: varchar("section_type", { length: 50 }).notNull(),
    formatType: varchar("format_type", { length: 50 }).notNull(),
    durationSeconds: integer("duration_seconds"),
    rounds: integer("rounds"),
    workSeconds: integer("work_seconds"),
    restSeconds: integer("rest_seconds"),
    durationMinutes: integer("duration_minutes"),
    roundCount: integer("round_count"),
    timeCapMinutes: integer("time_cap_minutes"),
    workIntervalSec: integer("work_interval_sec"),
    restIntervalSec: integer("rest_interval_sec"),
    score: jsonb("score"),
    sequenceOrder: integer("sequence_order").notNull().default(0),
    instructions: text("instructions"),
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (table) => [
    // ⚡ Bolt: removed redundant single-column indexes on workoutLogId and planDayId.
    // They were pure write-cost taxes with no read benefit since the composite indexes
    // (idx_workout_structure_blocks_workout_sort, idx_workout_structure_blocks_plan_day_sort)
    // already lead with those columns and cover every eq()/inArray() lookup call site.
    index("idx_workout_structure_blocks_workout_sort").on(table.workoutLogId, table.sortOrder),
    index("idx_workout_structure_blocks_plan_day_sort").on(table.planDayId, table.sortOrder),
    check(
      "workout_structure_block_single_owner_check",
      sql`(workout_log_id IS NULL) <> (plan_day_id IS NULL)`,
    ),
    check(
      "workout_structure_block_duration_non_negative_check",
      sql`duration_seconds IS NULL OR duration_seconds >= 0`,
    ),
    check("workout_structure_block_rounds_positive_check", sql`rounds IS NULL OR rounds > 0`),
    check(
      "workout_structure_block_work_non_negative_check",
      sql`work_seconds IS NULL OR work_seconds >= 0`,
    ),
    check(
      "workout_structure_block_rest_non_negative_check",
      sql`rest_seconds IS NULL OR rest_seconds >= 0`,
    ),
    check(
      "workout_structure_block_duration_minutes_positive_check",
      sql`duration_minutes IS NULL OR duration_minutes > 0`,
    ),
    check(
      "workout_structure_block_round_count_positive_check",
      sql`round_count IS NULL OR round_count > 0`,
    ),
    check(
      "workout_structure_block_time_cap_positive_check",
      sql`time_cap_minutes IS NULL OR time_cap_minutes > 0`,
    ),
  ],
);

export const exerciseLoadTags = pgTable(
  "exercise_load_tags",
  {
    exerciseName: varchar("exercise_name", { length: 255 }).primaryKey(),
    posteriorChain: real("posterior_chain").notNull().default(0),
    anteriorChain: real("anterior_chain").notNull().default(0),
    unilateralStability: real("unilateral_stability").notNull().default(0),
    elasticTendon: real("elastic_tendon").notNull().default(0),
    axialLoadModifier: real("axial_load_modifier").notNull().default(1),
    tendonLoadModifier: real("tendon_load_modifier").notNull().default(1),
    eccentricRiskModifier: real("eccentric_risk_modifier").notNull().default(1),
    highIntensityRunningRisk: real("high_intensity_running_risk").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("exercise_load_tags_posterior_non_negative_check", sql`${table.posteriorChain} >= 0`),
    check("exercise_load_tags_anterior_non_negative_check", sql`${table.anteriorChain} >= 0`),
    check(
      "exercise_load_tags_unilateral_non_negative_check",
      sql`${table.unilateralStability} >= 0`,
    ),
    check("exercise_load_tags_elastic_non_negative_check", sql`${table.elasticTendon} >= 0`),
    check("exercise_load_tags_axial_modifier_positive_check", sql`${table.axialLoadModifier} >= 0`),
    check(
      "exercise_load_tags_tendon_modifier_positive_check",
      sql`${table.tendonLoadModifier} >= 0`,
    ),
    check(
      "exercise_load_tags_eccentric_modifier_positive_check",
      sql`${table.eccentricRiskModifier} >= 0`,
    ),
    check(
      "exercise_load_tags_running_risk_non_negative_check",
      sql`${table.highIntensityRunningRisk} >= 0`,
    ),
  ],
);

export const workoutStructureSteps = pgTable(
  "workout_structure_steps",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    blockId: varchar("block_id", { length: 255 })
      .notNull()
      .references(() => workoutStructureBlocks.id, { onDelete: "cascade" }),
    stepNumber: integer("step_number").notNull(),
    minuteIndex: integer("minute_index"),
    stepType: varchar("step_type", { length: 50 }).notNull().default("work"),
    exerciseName: varchar("exercise_name", { length: 255 }),
    category: varchar("category", { length: 255 }),
    customLabel: text("custom_label"),
    targetReps: integer("target_reps"),
    targetTime: real("target_time"),
    targetDistance: real("target_distance"),
    targetWeight: real("target_weight"),
    targets: jsonb("targets"),
    stepRole: varchar("step_role", { length: 50 }),
    intensity: jsonb("intensity"),
    loadMode: varchar("load_mode", { length: 50 }),
    unilateralMode: varchar("unilateral_mode", { length: 50 }),
    tempo: jsonb("tempo"),
    constraintTags: jsonb("constraint_tags"),
    groupId: varchar("group_id", { length: 255 }),
    groupMeta: jsonb("group_meta"),
  },
  (table) => [
    index("idx_workout_structure_steps_block_id").on(table.blockId),
    uniqueIndex("idx_workout_structure_steps_block_step_unique").on(
      table.blockId,
      table.stepNumber,
    ),
    uniqueIndex("idx_workout_structure_steps_block_minute_unique").on(
      table.blockId,
      table.minuteIndex,
    ),
    check("workout_structure_step_number_positive_check", sql`step_number > 0`),
    check(
      "workout_structure_step_minute_index_positive_check",
      sql`minute_index IS NULL OR minute_index > 0`,
    ),
    check("workout_structure_step_type_check", sql`step_type IN ('work', 'rest', 'transition')`),
    check(
      "workout_structure_rest_step_target_restrictions_check",
      sql`step_type <> 'rest' OR (
      exercise_name IS NULL
      AND custom_label IS NULL
      AND target_reps IS NULL
      AND target_time IS NULL
      AND target_distance IS NULL
      AND target_weight IS NULL
    )`,
    ),
  ],
);

export const structuredExerciseBackfillReviews = pgTable(
  "structured_exercise_backfill_reviews",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    ownerType: text("owner_type").notNull(),
    ownerId: varchar("owner_id", { length: 255 }).notNull(),
    // Cascade, NOT set null. listBackfillReviews (assistedMigrationService)
    // matched `userId = me OR userId IS NULL`, so orphaning a deleted user's
    // rows published them to every other athlete — the same "NULL owner means
    // shared" leak that foods.created_by_user_id had. It now matches the
    // athlete's own id only. A review flag describes
    // the owning athlete's own workout or plan day and is meaningless once
    // they are gone, so it goes with them. (Flagged as S6 in the archived
    // 2026-06-03 review; its sibling rate_limit_buckets was purged at the
    // time, this one was not.)
    userId: varchar("user_id", { length: 255 }).references(() => users.id, {
      onDelete: "cascade",
    }),
    status: text("status").notNull(),
    reason: text("reason"),
    firstSeenAt: timestamp("first_seen_at").defaultNow(),
    lastSeenAt: timestamp("last_seen_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
  },
  (table) => [
    check(
      "structured_exercise_backfill_owner_type_check",
      sql`${table.ownerType} IN ('planDay', 'workoutLog')`,
    ),
    check(
      "structured_exercise_backfill_status_check",
      sql`${table.status} IN ('needs_manual_review', 'resolved')`,
    ),
    uniqueIndex("idx_structured_exercise_backfill_owner_unique").on(table.ownerType, table.ownerId),
    index("idx_structured_exercise_backfill_status").on(table.status),
    index("idx_structured_exercise_backfill_user_id").on(table.userId),
  ],
);

export const structuredExerciseHealthCounters = pgTable(
  "structured_exercise_health_counters",
  {
    day: date("day").notNull(),
    ownerType: text("owner_type").notNull(),
    source: text("source").notNull(),
    counterName: text("counter_name").notNull(),
    value: integer("value").notNull().default(0),
    updatedAt: timestamp("updated_at").defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.day, table.ownerType, table.source, table.counterName] }),
    check(
      "structured_exercise_health_owner_type_check",
      sql`${table.ownerType} IN ('workout_log', 'plan_day')`,
    ),
    check(
      "structured_exercise_health_source_check",
      sql`${table.source} IN ('manual', 'voice', 'photo', 'import')`,
    ),
    check(
      "structured_exercise_health_counter_name_check",
      sql`${table.counterName} IN ('text_only_rows_detected', 'auto_hydration_attempted', 'auto_hydration_succeeded', 'auto_hydration_failed', 'manual_fix_completed', 'rejected_text_only_write', 'parse_text_attempted', 'parse_text_succeeded', 'parse_text_failed', 'parse_photo_attempted', 'parse_photo_succeeded', 'parse_photo_failed', 'structured_blocks_fallback', 'structured_blocks_accepted')`,
    ),
  ],
);

export const structuredExerciseHealthDailyRollups = pgTable(
  "structured_exercise_health_daily_rollups",
  {
    day: date("day").primaryKey(),
    totalRows: integer("total_rows").notNull().default(0),
    structuredRows: integer("structured_rows").notNull().default(0),
    legacyOnlyRows: integer("legacy_only_rows").notNull().default(0),
    failedHydrationBacklog: integer("failed_hydration_backlog").notNull().default(0),
    legacyOnlyPct: real("legacy_only_pct").notNull().default(0),
    updatedAt: timestamp("updated_at").defaultNow(),
  },
);

// User-authored annotations on date ranges in their training timeline —
// typically injuries, illness, or travel periods that explain volume dips
// when a user looks back at their history or shares Analytics with a
// coach. Stored as inclusive [startDate, endDate] date strings so they
// can be rendered as shaded bands on Analytics charts and as a banner
// above the Timeline filters.
export const timelineAnnotations = pgTable(
  "timeline_annotations",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    type: varchar("type", { length: 50 }).notNull(),
    note: text("note"),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
  },
  (table) => [
    check("timeline_annotation_type_check", sql`type IN ('injury', 'illness', 'travel', 'rest')`),
    check("timeline_annotation_range_check", sql`end_date >= start_date`),
    // idx_timeline_annotations_user_id dropped: fully shadowed by the
    // composite index below, which leads with the same column (see
    // .jules/bolt.md 2026-09-25). Every caller filters on userId either
    // bare or ANDed with startDate/endDate, both servable by this index.
    index("idx_timeline_annotations_user_range").on(table.userId, table.startDate, table.endDate),
  ],
);

/**
 * The athlete card (coach-memory spec, Path C): short statements that are
 * true every week ("bad left knee", "no sled at my gym", "night shifts on
 * Tuesdays"), told once and read by every coach prompt and the plan
 * generator.
 *
 * Every row has a review date (spec §2). A fact past it still reaches the
 * coach, flagged as unconfirmed, and Settings asks whether it is still true:
 * the card corrects itself instead of letting a healed knee cap the plan
 * forever.
 *
 * `dedupe_key` is derived on the server (athleteFactKey), never taken from a
 * request, so the same sentence stated twice (in the wizard, in chat, in
 * Settings) re-confirms one row instead of adding a second. The text is
 * bounded twice, as house style: by zod and by the CHECK.
 */
export const athleteFacts = pgTable(
  "athlete_facts",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    fact: text("fact").notNull(),
    dedupeKey: varchar("dedupe_key", { length: 160 }).notNull(),
    /** See athleteFactCategoryEnum. */
    category: varchar("category", { length: 24 }).$type<AthleteFactCategory>().notNull(),
    /** See athleteFactSourceEnum. */
    source: varchar("source", { length: 24 }).$type<AthleteFactSource>().notNull().default("athlete"),
    /** False once the athlete retires it: kept, so stating it again brings it back rather than duplicating it. */
    active: boolean("active").notNull().default(true),
    /** When to ask whether it is still true. The server sets it from the athlete's own today. */
    reviewOn: date("review_on")
      .notNull()
      .default(sql`(CURRENT_DATE + 90)`),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("athlete_facts_fact_length_check", sql`char_length(fact) BETWEEN 1 AND 140`),
    check("athlete_facts_category_check", sql`category IN (${inValues(athleteFactCategoryEnum)})`),
    check("athlete_facts_source_check", sql`source IN (${inValues(athleteFactSourceEnum)})`),
    uniqueIndex("uq_athlete_facts_user_dedupe").on(table.userId, table.dedupeKey),
    index("idx_athlete_facts_user_active").on(table.userId, table.active),
  ],
);

/**
 * The athlete's intent for a week — one line they write on the weekly review
 * and see again at the top of the next one.
 *
 * One row per (user, week), keyed on the local Monday the review itself is
 * keyed on, so the upsert has a natural conflict target and a week can never
 * hold two competing intents. Deliberately NOT scored against what actually
 * happened: the value is the recall, and grading an athlete against their own
 * aspiration is how a ritual becomes a chore.
 */
export const weeklyReviews = pgTable(
  "weekly_reviews",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Monday of the week this intent belongs to, in the athlete's local calendar. */
    weekStart: date("week_start").notNull(),
    intent: text("intent"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // The unique index is the only one needed: it enforces one intent per week
  // AND serves every read, since both the upsert and the review's two lookups
  // (this week, the week before) query on exactly this (user, week) prefix.
  (table) => [uniqueIndex("uq_weekly_reviews_user_week").on(table.userId, table.weekStart)],
);

export type WeeklyReviewRow = typeof weeklyReviews.$inferSelect;

// Recycle bin. A delete is still a hard DELETE — every read path, FK cascade
// and partial unique index keeps behaving exactly as before — but the deleted
// record graph is serialised here first, inside the same transaction, so the
// athlete can undo it for RECYCLE_BIN_RETENTION_DAYS. Restore re-inserts the
// payload with the original ids and removes the row; the purge cron removes
// whatever has expired. Chosen over `deleted_at` columns because the three
// captured tables are read by ~40 server modules, and a soft-delete flag is
// only as good as the last query someone remembered to add it to.
//
// `label` / `summary` / `entity_date` / `child_count` are denormalised so the
// bin lists without parsing `payload`; `strava_activity_id` /
// `garmin_activity_id` are copied off a workout so the device sync's dedupe
// can treat a binned activity as already imported (otherwise the next sync
// would re-create the workout the athlete just deleted).
export const recycleBinItems = pgTable(
  "recycle_bin_items",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    entityType: text("entity_type").notNull(),
    entityId: varchar("entity_id", { length: 255 }).notNull(),
    // Set on every item a single bulk delete produced, so one Undo restores
    // them together. NULL for a single delete.
    batchId: varchar("batch_id", { length: 255 }),
    label: text("label").notNull(),
    summary: text("summary"),
    entityDate: date("entity_date"),
    childCount: integer("child_count").notNull().default(0),
    stravaActivityId: varchar("strava_activity_id", { length: 255 }),
    garminActivityId: varchar("garmin_activity_id", { length: 255 }),
    healthConnectId: varchar("health_connect_id", { length: 255 }),
    payload: jsonb("payload").$type<RecycleBinPayload>().notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "recycle_bin_items_entity_type_check",
      sql`entity_type IN (${inValues(recycleBinEntityTypeEnum)})`,
    ),
    index("idx_recycle_bin_items_user_deleted").on(table.userId, table.deletedAt),
    index("idx_recycle_bin_items_expires_at").on(table.expiresAt),
    index("idx_recycle_bin_items_batch_id").on(table.batchId),
    index("idx_recycle_bin_items_user_strava")
      .on(table.userId, table.stravaActivityId)
      .where(sql`${table.stravaActivityId} IS NOT NULL`),
    index("idx_recycle_bin_items_user_garmin")
      .on(table.userId, table.garminActivityId)
      .where(sql`${table.garminActivityId} IS NOT NULL`),
    index("idx_recycle_bin_items_user_health_connect")
      .on(table.userId, table.healthConnectId)
      .where(sql`${table.healthConnectId} IS NOT NULL`),
    // A record can sit in the bin at most once. Restore deletes the row, so a
    // later re-delete of the same record inserts a fresh item.
    uniqueIndex("uq_recycle_bin_items_entity").on(table.entityType, table.entityId),
  ],
);

export type RecycleBinItem = typeof recycleBinItems.$inferSelect;
export type InsertRecycleBinItem = typeof recycleBinItems.$inferInsert;

// Custom exercises saved by users for AI recognition
export const customExercises = pgTable(
  "custom_exercises",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    category: varchar("category", { length: 255 }).notNull().default("conditioning"),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (table) => [
    // idx_custom_exercises_user_id (single-column, on user_id) was dropped:
    // this composite unique index leads with user_id, so Postgres can already
    // serve any `WHERE user_id = ...` query from it alone. The narrow index
    // added write cost (every insert/delete maintains a second B-tree) with
    // no read benefit — every caller filters by bare userId or (userId, name).
    uniqueIndex("idx_custom_exercises_user_name").on(table.userId, table.name),
  ],
);

// Conversational plan-adjustment proposals — the AI coach's proposed multi-day
// plan edits, generated from a chat message and applied/dismissed as one unit.
// `payload` snapshots each change with its baseline so the apply step can
// detect staleness; `plan_id` cascade cleans proposals up with their plan.
// A proposal may reference days from more than one plan (rare — plan
// boundary weeks); `plan_id` is the plan of the first change and exists for
// cascade cleanup, not as an integrity constraint on every change.
export const planAdjustmentProposals = pgTable(
  "plan_adjustment_proposals",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    planId: varchar("plan_id", { length: 255 })
      .notNull()
      .references(() => trainingPlans.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("pending"),
    summaryMessage: text("summary_message").notNull(),
    // The triggering chat message, kept for auditability of AI plan writes.
    userRequest: text("user_request").notNull(),
    payload: jsonb("payload").$type<PlanAdjustmentProposalPayload>().notNull(),
    aiSource: text("ai_source"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    // What the apply wrote, day by day, so the athlete can undo it. NULL until
    // applied, and on proposals applied before undo existed (those can't be undone).
    applyUndo: jsonb("apply_undo").$type<PlanProposalApplyUndo>(),
    // When the athlete undid the apply (status `reverted`); resolvedAt stays the apply time.
    revertedAt: timestamp("reverted_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "plan_adjustment_proposals_status_check",
      sql`status IN ('pending','applied','dismissed','superseded','invalidated','reverted')`,
    ),
    index("idx_plan_proposals_user_status").on(table.userId, table.status),
    // Deleting a plan cascades here by plan_id. PF18 (CODEBASE_ANALYSIS_2026-10-03)
    index("idx_plan_adjustment_proposals_plan_id").on(table.planId),
    // At most one pending proposal per athlete (D51, CODEBASE_ANALYSIS_2026-10-03).
    // PlanProposalStorage.create supersedes the pending one before inserting;
    // this is what holds when two turns create at once.
    uniqueIndex("uq_plan_adjustment_proposals_user_pending")
      .on(table.userId)
      .where(sql`status = 'pending'`),
  ],
);

/**
 * Moves the athlete made to their plan days themselves — not the coach's
 * proposals, which plan_adjustment_proposals records — so the coach's record
 * of plan changes can list them (server/services/planDayMoves.ts). A drag
 * corrected within minutes is kept as one move; rows past the record's window
 * are pruned nightly.
 */
export const planDayMoves = pgTable(
  "plan_day_moves",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    planDayId: varchar("plan_day_id", { length: 255 })
      .notNull()
      .references(() => planDays.id, { onDelete: "cascade" }),
    fromDate: date("from_date").notNull(),
    toDate: date("to_date").notNull(),
    /** See planDayMoveKindEnum. */
    kind: varchar("kind", { length: 20 }).$type<PlanDayMoveKind>().notNull(),
    movedAt: timestamp("moved_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_plan_day_moves_user_moved").on(table.userId, table.movedAt),
    // Deleting a plan day cascades here by plan_day_id. PF18 (CODEBASE_ANALYSIS_2026-10-03)
    index("idx_plan_day_moves_plan_day_id").on(table.planDayId),
    check("plan_day_moves_kind_check", sql`kind IN (${inValues(planDayMoveKindEnum)})`),
    check("plan_day_moves_dates_check", sql`from_date <> to_date`),
  ],
);

// Chat messages for AI Coach persistence
export const chatMessages = pgTable(
  "chat_messages",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: varchar("role", { length: 20 }).notNull(),
    content: text("content").notNull(),
    timestamp: timestamp("timestamp").defaultNow(),
    /** See chatMessageKindEnum. */
    kind: varchar("kind", { length: 20 }).notNull().default("text"),
    /** The proposal a `proposal` reply carried; its status is the outcome. */
    proposalId: varchar("proposal_id", { length: 255 }).references(() => planAdjustmentProposals.id, {
      onDelete: "set null",
    }),
    /** The fixed safety notice shown above this reply (server/services/aiSafety.ts). */
    safetyNotice: jsonb("safety_notice").$type<ChatSafetyNotice>(),
    /** Retrieval for this reply: source, excerpt count and material titles, never the excerpts. */
    ragInfo: jsonb("rag_info").$type<RagInfo>(),
    /** The workout the athlete was chatting from, when it was the workout-detail chat. */
    focusPlanDayId: varchar("focus_plan_day_id", { length: 255 }),
    focusWorkoutLogId: varchar("focus_workout_log_id", { length: 255 }),
    /** The athlete's thumbs on a coach reply (chatFeedbackEnum), and when they gave it. */
    feedback: varchar("feedback", { length: 10 }),
    feedbackAt: timestamp("feedback_at"),
    /** A lasting fact the coach offered to put on the athlete card, and the athlete's answer (I5b). */
    factProposal: jsonb("fact_proposal").$type<ChatFactProposal>(),
    /** What came with an athlete's message: a photo, as the app read it for the coach (I20). Never the image. */
    attachment: jsonb("attachment").$type<ChatAttachment>(),
  },
  (table) => [
    // idx_chat_messages_user_id (single-column, on user_id) was dropped:
    // it's a strict prefix of idx_chat_messages_user_time below, so Postgres
    // can already serve every `WHERE user_id = ...` query from the composite
    // index. The single-column index added no query capability while still
    // costing an extra btree maintained on every insert/delete to this
    // high-write-volume table.
    index("idx_chat_messages_user_time").on(table.userId, table.timestamp),
    // Deleting a proposal (with its plan, or the account) sets proposal_id to
    // NULL on the replies that carried it, which without this scanned the
    // whole table once per proposal. Partial: only `proposal` replies carry
    // one, so the rest of this high-write table adds nothing to it.
    // PF18 (CODEBASE_ANALYSIS_2026-10-03)
    index("idx_chat_messages_proposal_id")
      .on(table.proposalId)
      .where(sql`${table.proposalId} IS NOT NULL`),
    check("chat_messages_kind_check", sql`kind IN (${inValues(chatMessageKindEnum)})`),
    check("chat_messages_feedback_check", sql`feedback IS NULL OR feedback IN (${inValues(chatFeedbackEnum)})`),
  ],
);

// Coaching reference materials for AI coach knowledge pipeline
export const coachingMaterials = pgTable(
  "coaching_materials",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    content: text("content").notNull(),
    type: varchar("type", { length: 50 }).notNull().default("principles"),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
  },
  (table) => [index("idx_coaching_materials_user_id").on(table.userId)],
);

// Idempotency keys — cache responses for mutating requests so offline/retry
// replays (CODEBASE_AUDIT.md §2) do not double-write. Scoped per user so a
// key collision across users is impossible. Rows are pruned by cron after
// `expiresAt`.
export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: varchar("key", { length: 255 }).notNull(),
    method: varchar("method", { length: 10 }).notNull(),
    path: text("path").notNull(),
    statusCode: integer("status_code").notNull(),
    responseBody: jsonb("response_body").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    expiresAt: timestamp("expires_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.key] }),
    index("idx_idempotency_keys_expires_at").on(table.expiresAt),
  ],
);

// Document chunks for RAG pipeline - stores embedded chunks of coaching materials
// Lives on the VECTOR database (vectorPool), which ensureVectorSchema()
// (server/maintenance.ts) creates; the main database's migrations for it are
// no-ops. That database has no users or coaching_materials table, so the real
// table has no foreign keys and declares none here: they used to be declared,
// and `drizzle-kit generate` would have emitted them (tech debt #47). Rows are
// deleted explicitly instead, by CoachingStorage (server/storage/coaching.ts)
// when a material goes and by the account erasure when the athlete does.
export const documentChunks = pgTable(
  "document_chunks",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    materialId: varchar("material_id", { length: 255 }).notNull(),
    userId: varchar("user_id", { length: 255 }).notNull(),
    content: text("content").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    embedding: vector("embedding", { dimensions: 3072 }),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (table) => [
    index("idx_document_chunks_material_id").on(table.materialId),
    index("idx_document_chunks_user_id").on(table.userId),
  ],
);

// AI usage tracking — records token consumption per user per Gemini call so
// daily spend can be capped (e.g. $2/day) and anomalies flagged.
export const aiUsageLogs = pgTable(
  "ai_usage_logs",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    // NULL for spend no athlete caused: the food-embedding backfill embeds the
    // shared food cache. Such rows count toward the app-wide ceiling
    // (getGlobalDailyTotalCents sums every row) and toward no athlete's daily
    // cap or export, which match on user_id. A NULL here never means "shared
    // with everyone": nothing reads these rows by matching a missing owner.
    userId: varchar("user_id", { length: 255 })
      .references(() => users.id, { onDelete: "cascade" }),
    model: varchar("model", { length: 100 }).notNull(),
    feature: varchar("feature", { length: 50 }).notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    estimatedCostCents: real("estimated_cost_cents").notNull().default(0),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [index("idx_ai_usage_logs_user_created").on(table.userId, table.createdAt)],
);

// Push notification subscriptions — stores Web Push API subscription objects
// so the server can send push notifications to opted-in browsers/devices.
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (table) => [
    uniqueIndex("idx_push_subscriptions_user_endpoint").on(table.userId, table.endpoint),
  ],
);

// Native app push tokens (FCM registration tokens; APNs reaches iOS through
// FCM too), one row per app install. A token identifies an install, not an
// athlete, so it is unique on its own: when a second athlete signs in on the
// same phone the row moves to them (server/storage/push.ts), the same handover
// push_subscriptions does for a shared browser. Capped per user like
// push_subscriptions, evicting the least recently seen.
export const devicePushTokens = pgTable(
  "device_push_tokens",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    platform: varchar("platform", { length: 16 }).notNull(),
    token: text("token").notNull(),
    // The app build that last registered the token (X-App-Version), so a
    // delivery problem can be traced to a release. Null when not sent.
    appVersion: varchar("app_version", { length: 32 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    // Refreshed on every registration; eviction drops the oldest first.
    lastSeenAt: timestamp("last_seen_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_device_push_tokens_token").on(table.token),
    index("idx_device_push_tokens_user_id").on(table.userId),
    check("device_push_tokens_platform_check", sql`platform IN (${inValues(devicePlatformEnum)})`),
  ],
);

// Auditable consent records (GDPR Art. 7(1)/5(2), CCPA). Until now privacy-
// notice acknowledgement and Sentry opt-in lived only in the browser's
// localStorage with no server-side trail (review W4). One row per
// (userId, consentType) holds the latest decision and when it was made;
// `granted` distinguishes accept vs. reject so an opt-out is auditable too.
export const userConsents = pgTable(
  "user_consents",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    consentType: varchar("consent_type", { length: 64 }).notNull(),
    granted: boolean("granted").notNull(),
    consentedAt: timestamp("consented_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("idx_user_consents_user_type").on(table.userId, table.consentType)],
);

// User training-style history. Stores where a style came from (onboarding or
// settings) and when it became effective so downstream analysis can use the
// style active at a given workout/test date.
export const userTrainingStyle = pgTable(
  "user_training_style",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    style: text("style").notNull(),
    effectiveDate: date("effective_date").notNull(),
    source: text("source").notNull(),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (table) => [
    index("idx_user_training_style_user_effective").on(table.userId, table.effectiveDate),
    check(
      "user_training_style_source_check",
      sql`source IN ('onboarding', 'settings', 'migration_default')`,
    ),
  ],
);

export const mafProfile = pgTable(
  "maf_profile",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    baseHr: integer("base_hr").notNull(),
    adjustment: integer("adjustment").notNull().default(0),
    finalHr: integer("final_hr").notNull(),
    reason: text("reason"),
    phase: text("phase"),
    strictMode: boolean("strict_mode").notNull().default(false),
    version: integer("version").notNull().default(1),
    calculatedAt: timestamp("calculated_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (table) => [
    index("idx_maf_profile_user_calculated").on(table.userId, table.calculatedAt),
    // Until 0121 only migration 0036 added this, so push-built production never
    // had it (D25, CODEBASE_ANALYSIS_2026-10-03). calculateMafHr never yields
    // a ceiling below 71 for the 16-99 ages the schema accepts.
    check("maf_profile_final_hr_positive_check", sql`final_hr > 0`),
  ],
);

export const mafTestResults = pgTable(
  "maf_test_results",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    protocolType: text("protocol_type").notNull(),
    conditions: jsonb("conditions"),
    metrics: jsonb("metrics"),
    notes: text("notes"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (table) => [index("idx_maf_test_results_user_created").on(table.userId, table.createdAt)],
);

export const mafWorkoutAnalysis = pgTable(
  "maf_workout_analysis",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    workoutLogId: varchar("workout_log_id", { length: 255 }).references(() => workoutLogs.id, {
      onDelete: "set null",
    }),
    compliancePct: integer("compliance_pct"),
    classification: text("classification"),
    nextAction: text("next_action"),
    analysisDetails: jsonb("analysis_details"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (table) => [
    index("idx_maf_workout_analysis_user_created").on(table.userId, table.createdAt),
    index("idx_maf_workout_analysis_workout_log_id").on(table.workoutLogId),
    // From migration 0036, like maf_profile's check above (D25).
    // computeMafCompliance clamps the percentage to 0-100.
    check(
      "maf_workout_analysis_compliance_pct_range_check",
      sql`compliance_pct IS NULL OR (compliance_pct BETWEEN 0 AND 100)`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Nutrition tracking (Phase 1 — core logging). Food reference data is cached
// from USDA FoodData Central; every stored nutrition number originates from
// USDA / Open Food Facts / a user custom food — never from AI (BRD §7).
// ---------------------------------------------------------------------------

// Where a food's reference data came from. `usda` (FoodData Central) and `off`
// (Open Food Facts) are the always-on cached external sources; `edamam` is the
// active branded/barcode source; `custom` is a user-entered food / recipe-backing
// food.
//
// `fatsecret` and `spoonacular` no longer have clients — both were superseded by
// Edamam and their (never-wired) code was deleted. The values stay in the enum
// and the CHECK constraint on purpose: removing a value from a CHECK is a
// migration that fails if any row still holds it, and buys nothing.
export const FOOD_SOURCES = [
  "usda",
  "off",
  "fatsecret",
  "spoonacular",
  "edamam",
  "custom",
] as const;
export type FoodSource = (typeof FOOD_SOURCES)[number];

// MEAL_TYPES/MealType moved to ./enums (a zero-import module) so the client can
// use them without evaluating this module's pgTable graph; re-exported here for
// back-compat with existing "./tables" importers.
export { MEAL_TYPES, type MealType } from "./enums";

// How an entry was created: "manual" (picked from search or My Foods),
// "barcode" (a scanned product), "nl" (a described meal the parser read) or
// "photo" (a meal photo the parser read). All four are written; the day view
// marks the two parsed kinds.
export const FOOD_ENTRY_METHODS = ["manual", "barcode", "nl", "photo"] as const;
export type FoodEntryMethod = (typeof FOOD_ENTRY_METHODS)[number];

// Shared, NON-per-user reference cache. A USDA food is cached once (keyed by
// fdcId) and reused across every user's log. All nutrition values are stored on
// a PER-100-GRAM basis and scaled by the logged grams at read time — the column
// names say so explicitly to make a wrong-basis bug impossible to write.
export const foods = pgTable(
  "foods",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    source: varchar("source", { length: 16 }).notNull(),
    // External identity: USDA fdcId, OFF barcode, FatSecret food_id, or Spoonacular
    // product id. NULL only for user custom foods.
    sourceId: varchar("source_id", { length: 255 }),
    name: text("name").notNull(),
    brand: text("brand"),
    // Typical/default serving in grams, surfaced as a one-tap "1 serving" option.
    servingSizeG: real("serving_size_g"),
    caloriesPer100g: real("calories_per_100g"),
    proteinPer100g: real("protein_per_100g"),
    carbPer100g: real("carb_per_100g"),
    fatPer100g: real("fat_per_100g"),
    fiberPer100g: real("fiber_per_100g"),
    // Long tail of micronutrients (per 100g), reserved for the Phase 5 panel.
    micros: jsonb("micros").$type<Record<string, number>>(),
    // When this external row was last fetched/refreshed from its upstream source.
    // NULL for rows cached before freshness tracking and for custom foods (no
    // upstream to refresh). Drives the lazy staleness re-fetch in food search /
    // barcode lookup so reformulated products self-heal over time.
    lastFetchedAt: timestamp("last_fetched_at", { withTimezone: true }),
    // Owner of a user custom food / recipe-backing food (Phase 2). NULL = the
    // shared USDA/OFF reference cache. `set null` on user delete (NOT cascade) so
    // logged history survives — a food referenced by food_log_entries can't be
    // deleted (that FK is restrict), which would otherwise block the user delete.
    createdByUserId: varchar("created_by_user_id", { length: 255 }).references(() => users.id, {
      onDelete: "set null",
    }),
    // Explicit opt-in sharing for CUSTOM foods (provider-sourced rows are
    // visible to everyone regardless). Private by default. On account deletion
    // a user's private custom foods are hard-purged (see routes/account.ts);
    // publicly shared ones survive with owner set-null — visibility then rests
    // on this flag, never on "NULL owner" (which is how deleted users' private
    // foods used to leak into everyone's search).
    isPublic: boolean("is_public").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Upsert-on-cache key. Partial (source_id IS NOT NULL) so custom foods, which
    // have no source_id, are exempt — mirrors the Strava partial-unique above.
    uniqueIndex("uq_foods_source_source_id")
      .on(table.source, table.sourceId)
      .where(sql`${table.sourceId} IS NOT NULL`),
    // Functional index for case-insensitive prefix search (ILIKE 'q%'). Fuzzy/typo
    // search (pg_trgm) is enabled in migration 0074, which adds trigram GIN indexes
    // on lower(name)/lower(brand). Those are intentionally NOT declared here: the
    // `gin_trgm_ops` opclass isn't expressed via the Drizzle schema builder, and
    // declaring them would diverge from the migration snapshot and cause drift.
    // See migrations/0074_food_search_trigram.sql.
    index("idx_foods_name_lower").on(sql`lower(${table.name})`),
    index("idx_foods_created_by_user_id").on(table.createdByUserId),
    check(
      "foods_source_check",
      sql`source IN (${inValues(FOOD_SOURCES)})`,
    ),
  ],
);
export type Food = typeof foods.$inferSelect;
export type InsertFood = typeof foods.$inferInsert;

// Named portions for a food ("1 cup", "1 slice", "1 medium"). A NULL
// created_by_user_id is a SHARED seed/enrichment portion (USDA food-detail
// portions cached on first access, or the seed servings created alongside a
// custom food); a non-null owner is a user's PERSONAL portion on a (possibly
// shared) food, returned only to that user.
export const foodServings = pgTable(
  "food_servings",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    foodId: varchar("food_id", { length: 255 })
      .notNull()
      .references(() => foods.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    grams: real("grams").notNull(),
    // Owner of a personal portion. NULL = shared (USDA enrichment / custom-food seed
    // servings). cascade (unlike foods' set null): a serving is never referenced by a
    // log entry — entries store grams, not a serving id — so dropping a deleted user's
    // portions loses nothing and avoids a stray label appearing on a shared food.
    createdByUserId: varchar("created_by_user_id", { length: 255 }).references(() => users.id, {
      onDelete: "cascade",
    }),
  },
  (table) => [
    index("idx_food_servings_food_id").on(table.foodId),
    index("idx_food_servings_created_by_user_id").on(table.createdByUserId),
    // One copy of each shared portion: two first opens of a USDA food at once
    // both cached its portions (cacheServings inserts with ON CONFLICT DO
    // NOTHING against this). Personal portions are deduped per owner and label
    // by createServing. PF11 (CODEBASE_ANALYSIS_2026-10-03)
    uniqueIndex("uq_food_servings_shared")
      .on(table.foodId, table.label, table.grams)
      .where(sql`${table.createdByUserId} IS NULL`),
    check("food_servings_grams_positive_check", sql`grams > 0`),
  ],
);
export type FoodServing = typeof foodServings.$inferSelect;

// A single logged food. `loggedAt` is the mandatory instant and the future
// Phase 3 join key to workout_logs; `logDate` is the user's LOCAL calendar day
// (computed server-side from users.user_timezone) so daily rollups stay correct
// across midnight for offset users. Nutrition is computed by joining to `foods`
// and scaling per-100g values by quantity_g — never snapshotted, because USDA
// values are immutable per fdcId.
export const foodLogEntries = pgTable(
  "food_log_entries",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // restrict: a cached food can't be evicted while a log still references it,
    // so historical entries never lose their nutrition source.
    foodId: varchar("food_id", { length: 255 })
      .notNull()
      .references(() => foods.id, { onDelete: "restrict" }),
    loggedAt: timestamp("logged_at", { withTimezone: true }).notNull(),
    logDate: date("log_date").notNull(),
    quantityG: real("quantity_g").notNull(),
    mealType: varchar("meal_type", { length: 16 }).notNull(),
    entryMethod: varchar("entry_method", { length: 16 }).notNull().default("manual"),
    // Reserved for Phase 2/4: original text/photo ref + AI parse confidence + a
    // low-confidence review-queue flag. Dormant in Phase 1.
    rawInput: text("raw_input"),
    parseConfidence: real("parse_confidence"),
    pendingReview: boolean("pending_review").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_food_log_entries_user_log_date").on(table.userId, table.logDate),
    index("idx_food_log_entries_user_logged_at").on(table.userId, table.loggedAt),
    index("idx_food_log_entries_food_id").on(table.foodId),
    check("food_log_entries_quantity_positive_check", sql`quantity_g > 0`),
    check(
      "food_log_entries_meal_type_check",
      sql`meal_type IN (${inValues(MEAL_TYPES, ",")})`,
    ),
    check(
      "food_log_entries_entry_method_check",
      sql`entry_method IN ('manual','barcode','nl','photo')`,
    ),
  ],
);
export type FoodLogEntry = typeof foodLogEntries.$inferSelect;

// User-defined macro/calorie targets, versioned by effective_from. Created now;
// targets CRUD/UI is Phase 5, so Phase 1 never writes to or reads this table.
export const nutritionTargets = pgTable(
  "nutrition_targets",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    calories: real("calories"),
    proteinG: real("protein_g"),
    carbG: real("carb_g"),
    fatG: real("fat_g"),
    // Training-day-aware targets: when enabled, the effective carb (and therefore
    // calorie) target for a given date is scaled from this baseline by that date's
    // actual training load (UTSS). Protein/fat stay anchored to bodyweight. Config
    // lives on the versioned row so past dates use the then-current plan, not
    // today's. NULL/false ⇒ a flat target (back-compatible with pre-existing rows).
    periodizationEnabled: boolean("periodization_enabled").notNull().default(false),
    referenceUtss: real("reference_utss"), // UTSS at which carbG == the baseline carbG
    carbGramsPerUtss: real("carb_grams_per_utss"), // ΔcarbG per +1 UTSS vs the reference
    // Window-aware periodisation: the carb (and now protein) target also reflects
    // PAST training (recovery after hard recent days) and FUTURE training (carb
    // pre-loading ahead of big sessions + taper/race-week). Each is opt-in and
    // NULL/false on pre-existing rows ⇒ identical single-day behaviour.
    recoveryEnabled: boolean("recovery_enabled").notNull().default(false),
    recoveryProteinBumpFrac: real("recovery_protein_bump_frac"), // extra protein (frac of baseline) when depleted
    preloadCarbGramsPerUtss: real("preload_carb_grams_per_utss"), // ΔcarbG per +1 planned UTSS ahead; >0 ⇒ on
    preloadDaysAhead: integer("preload_days_ahead"), // how many days ahead a session pulls carbs forward
    phaseAware: boolean("phase_aware").notNull().default(false), // taper damping + race-week carb-load
    maxCarbDeltaG: real("max_carb_delta_g"), // cap on the combined positive carb delta
    effectiveFrom: date("effective_from").notNull(),
  },
  (table) => [
    // createTarget's delete-then-insert keeps one version per (user, day) only
    // for serialized writers; two concurrent saves both delete zero rows and
    // both insert, leaving getCurrentTarget's ORDER BY … LIMIT 1 nondeterministic.
    // This constraint makes the second insert fail with 23505 instead, which
    // createTarget retries once (its delete then sees the committed winner) —
    // last writer wins, matching the method's contract.
    // This unique index also serves (user_id, effective_from) lookups/ordering;
    // a separate plain index on the same columns was a pure duplicate (extra
    // write cost on every target save, no read benefit) and was dropped.
    uniqueIndex("uq_nutrition_targets_user_effective").on(table.userId, table.effectiveFrom),
  ],
);
export type NutritionTarget = typeof nutritionTargets.$inferSelect;

// Per-meal target OVERRIDES, versioned by effective_from (mirrors nutrition_targets).
// A null field ⇒ use the engine-computed value for that meal; a set field pins it.
// Keyed by meal_type so it aligns with the per-meal fuel targets and the daily view.
export const mealTargets = pgTable(
  "meal_targets",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    mealType: varchar("meal_type", { length: 16 }).notNull(),
    calories: real("calories"),
    proteinG: real("protein_g"),
    carbG: real("carb_g"),
    fatG: real("fat_g"),
    effectiveFrom: date("effective_from").notNull(),
  },
  (table) => [
    index("idx_meal_targets_user_effective").on(table.userId, table.effectiveFrom),
    check(
      "meal_targets_meal_type_check",
      sql`meal_type IN (${inValues(MEAL_TYPES, ",")})`,
    ),
    // Same concurrent-save guard as uq_nutrition_targets_user_effective, keyed
    // per meal to match upsertMealTarget's delete-then-insert.
    uniqueIndex("uq_meal_targets_user_meal_effective").on(
      table.userId,
      table.mealType,
      table.effectiveFrom,
    ),
  ],
);
export type MealTarget = typeof mealTargets.$inferSelect;

// Per-user favourites over the shared `foods` cache (FR-1.5).
export const foodFavorites = pgTable(
  "food_favorites",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    foodId: varchar("food_id", { length: 255 })
      .notNull()
      .references(() => foods.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("uq_food_favorites_user_food").on(table.userId, table.foodId),
    // Deleting a food cascades here by food_id, which the unique index above
    // (user first) cannot serve. Same gap as PF18 (CODEBASE_ANALYSIS_2026-10-03).
    index("idx_food_favorites_food_id").on(table.foodId),
  ],
);
export type FoodFavorite = typeof foodFavorites.$inferSelect;

// A recipe is a user custom food (the backing `foods` row, source='custom')
// PLUS an ingredient breakdown. Its per-100g macros are COMPUTED from the
// ingredients, so it logs and rolls up through the unchanged Phase 1 path; the
// recipe + ingredient rows let the user re-open and edit it (FR-2.3).
export const recipes = pgTable(
  "recipes",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The backing custom food (source='custom', created_by_user_id=userId).
    // restrict: deleting the recipe decides the food's fate explicitly (the food
    // may be referenced by food_log_entries, which is itself restrict).
    foodId: varchar("food_id", { length: 255 })
      .notNull()
      .references(() => foods.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    servings: real("servings").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_recipes_user_id").on(table.userId),
    index("idx_recipes_food_id").on(table.foodId),
    check("recipes_servings_positive_check", sql`servings > 0`),
  ],
);
export type Recipe = typeof recipes.$inferSelect;

// One ingredient line of a recipe. foodId is restrict so an ingredient food
// (USDA / OFF / another custom) can't be deleted out from under the recipe.
export const recipeIngredients = pgTable(
  "recipe_ingredients",
  {
    id: varchar("id", { length: 255 })
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    recipeId: varchar("recipe_id", { length: 255 })
      .notNull()
      .references(() => recipes.id, { onDelete: "cascade" }),
    foodId: varchar("food_id", { length: 255 })
      .notNull()
      .references(() => foods.id, { onDelete: "restrict" }),
    quantityG: real("quantity_g").notNull(),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_recipe_ingredients_recipe_id").on(table.recipeId),
    index("idx_recipe_ingredients_food_id").on(table.foodId),
    check("recipe_ingredients_quantity_positive_check", sql`quantity_g > 0`),
  ],
);
export type RecipeIngredient = typeof recipeIngredients.$inferSelect;

// ---------------------------------------------------------------------------
// Drizzle relations — enables `db.query.<table>.findMany({ with: { ... } })`
// for type-safe nested queries in the storage layer.
// ---------------------------------------------------------------------------

export const usersRelations = relations(users, ({ many, one }) => ({
  trainingPlans: many(trainingPlans),
  workoutLogs: many(workoutLogs),
  stravaConnection: one(stravaConnections, {
    fields: [users.id],
    references: [stravaConnections.userId],
  }),
  garminConnection: one(garminConnections, {
    fields: [users.id],
    references: [garminConnections.userId],
  }),
  customExercises: many(customExercises),
  chatMessages: many(chatMessages),
  coachingMaterials: many(coachingMaterials),
  documentChunks: many(documentChunks),
  aiUsageLogs: many(aiUsageLogs),
  pushSubscriptions: many(pushSubscriptions),
  devicePushTokens: many(devicePushTokens),
  trainingStyles: many(userTrainingStyle),
  mafProfiles: many(mafProfile),
  mafTestResults: many(mafTestResults),
  mafWorkoutAnalyses: many(mafWorkoutAnalysis),
  analyticsResults: many(analyticsResults),
  foodLogEntries: many(foodLogEntries),
  foodFavorites: many(foodFavorites),
  nutritionTargets: many(nutritionTargets),
  recipes: many(recipes),
}));

export const trainingPlansRelations = relations(trainingPlans, ({ one, many }) => ({
  user: one(users, {
    fields: [trainingPlans.userId],
    references: [users.id],
  }),
  days: many(planDays),
  workoutLogs: many(workoutLogs),
}));

export const planDaysRelations = relations(planDays, ({ one, many }) => ({
  plan: one(trainingPlans, {
    fields: [planDays.planId],
    references: [trainingPlans.id],
  }),
  workoutLogs: many(workoutLogs),
  exerciseSets: many(exerciseSets),
}));

export const workoutLogsRelations = relations(workoutLogs, ({ one, many }) => ({
  user: one(users, {
    fields: [workoutLogs.userId],
    references: [users.id],
  }),
  planDay: one(planDays, {
    fields: [workoutLogs.planDayId],
    references: [planDays.id],
  }),
  plan: one(trainingPlans, {
    fields: [workoutLogs.planId],
    references: [trainingPlans.id],
  }),
  exerciseSets: many(exerciseSets),
}));

export const stravaConnectionsRelations = relations(stravaConnections, ({ one }) => ({
  user: one(users, {
    fields: [stravaConnections.userId],
    references: [users.id],
  }),
}));

export const garminConnectionsRelations = relations(garminConnections, ({ one }) => ({
  user: one(users, {
    fields: [garminConnections.userId],
    references: [users.id],
  }),
}));

export const exerciseSetsRelations = relations(exerciseSets, ({ one }) => ({
  workoutLog: one(workoutLogs, {
    fields: [exerciseSets.workoutLogId],
    references: [workoutLogs.id],
  }),
  planDay: one(planDays, {
    fields: [exerciseSets.planDayId],
    references: [planDays.id],
  }),
}));

export const customExercisesRelations = relations(customExercises, ({ one }) => ({
  user: one(users, {
    fields: [customExercises.userId],
    references: [users.id],
  }),
}));

export const chatMessagesRelations = relations(chatMessages, ({ one }) => ({
  user: one(users, {
    fields: [chatMessages.userId],
    references: [users.id],
  }),
}));

export const planAdjustmentProposalsRelations = relations(planAdjustmentProposals, ({ one }) => ({
  user: one(users, {
    fields: [planAdjustmentProposals.userId],
    references: [users.id],
  }),
  plan: one(trainingPlans, {
    fields: [planAdjustmentProposals.planId],
    references: [trainingPlans.id],
  }),
}));

export const coachingMaterialsRelations = relations(coachingMaterials, ({ one, many }) => ({
  user: one(users, {
    fields: [coachingMaterials.userId],
    references: [users.id],
  }),
  chunks: many(documentChunks),
}));

export const documentChunksRelations = relations(documentChunks, ({ one }) => ({
  material: one(coachingMaterials, {
    fields: [documentChunks.materialId],
    references: [coachingMaterials.id],
  }),
  user: one(users, {
    fields: [documentChunks.userId],
    references: [users.id],
  }),
}));

export const aiUsageLogsRelations = relations(aiUsageLogs, ({ one }) => ({
  user: one(users, {
    fields: [aiUsageLogs.userId],
    references: [users.id],
  }),
}));

export const pushSubscriptionsRelations = relations(pushSubscriptions, ({ one }) => ({
  user: one(users, {
    fields: [pushSubscriptions.userId],
    references: [users.id],
  }),
}));

export const devicePushTokensRelations = relations(devicePushTokens, ({ one }) => ({
  user: one(users, {
    fields: [devicePushTokens.userId],
    references: [users.id],
  }),
}));

export const userTrainingStyleRelations = relations(userTrainingStyle, ({ one }) => ({
  user: one(users, {
    fields: [userTrainingStyle.userId],
    references: [users.id],
  }),
}));

export const mafProfileRelations = relations(mafProfile, ({ one }) => ({
  user: one(users, {
    fields: [mafProfile.userId],
    references: [users.id],
  }),
}));

export const mafTestResultsRelations = relations(mafTestResults, ({ one }) => ({
  user: one(users, {
    fields: [mafTestResults.userId],
    references: [users.id],
  }),
}));

export const mafWorkoutAnalysisRelations = relations(mafWorkoutAnalysis, ({ one }) => ({
  user: one(users, {
    fields: [mafWorkoutAnalysis.userId],
    references: [users.id],
  }),
  workoutLog: one(workoutLogs, {
    fields: [mafWorkoutAnalysis.workoutLogId],
    references: [workoutLogs.id],
  }),
}));

export const analyticsResultsRelations = relations(analyticsResults, ({ one }) => ({
  user: one(users, {
    fields: [analyticsResults.userId],
    references: [users.id],
  }),
}));

export const foodsRelations = relations(foods, ({ many }) => ({
  servings: many(foodServings),
  logEntries: many(foodLogEntries),
  favorites: many(foodFavorites),
  recipes: many(recipes),
  recipeIngredients: many(recipeIngredients),
}));

export const foodServingsRelations = relations(foodServings, ({ one }) => ({
  food: one(foods, {
    fields: [foodServings.foodId],
    references: [foods.id],
  }),
}));

export const foodLogEntriesRelations = relations(foodLogEntries, ({ one }) => ({
  user: one(users, {
    fields: [foodLogEntries.userId],
    references: [users.id],
  }),
  food: one(foods, {
    fields: [foodLogEntries.foodId],
    references: [foods.id],
  }),
}));

export const foodFavoritesRelations = relations(foodFavorites, ({ one }) => ({
  user: one(users, {
    fields: [foodFavorites.userId],
    references: [users.id],
  }),
  food: one(foods, {
    fields: [foodFavorites.foodId],
    references: [foods.id],
  }),
}));

export const nutritionTargetsRelations = relations(nutritionTargets, ({ one }) => ({
  user: one(users, {
    fields: [nutritionTargets.userId],
    references: [users.id],
  }),
}));

export const recipesRelations = relations(recipes, ({ one, many }) => ({
  user: one(users, { fields: [recipes.userId], references: [users.id] }),
  food: one(foods, { fields: [recipes.foodId], references: [foods.id] }),
  ingredients: many(recipeIngredients),
}));

export const recipeIngredientsRelations = relations(recipeIngredients, ({ one }) => ({
  recipe: one(recipes, { fields: [recipeIngredients.recipeId], references: [recipes.id] }),
  food: one(foods, { fields: [recipeIngredients.foodId], references: [foods.id] }),
}));
