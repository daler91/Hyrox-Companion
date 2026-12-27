import { dayDiff } from "@shared/dateUtils";
import { isRestDayEntry, isUnplannedLog } from "@shared/planDayKind";
import { pooledPercentage, pooledRatio, roundOrNull } from "@shared/ratio";
import type { UnitPreferences } from "@shared/unitConversion";

import type { TrainingContext } from "../../gemini/index";
import { FUNCTIONAL_EXERCISES } from "../../prompts";
import type { SlimLoggedExerciseSet } from "../../storage/shared";
import { getExerciseKey, tallyPersonalRecords } from "../analyticsService";
import type { TimelineEntry } from "./types";

/**
 * Whether an entry is training: false only for a workout the athlete, or the
 * sync, marked as not counting (a dog walk, a stretch). A plan day has no flag
 * and counts.
 */
export function countsAsTraining(entry: Pick<TimelineEntry, "countsAsTraining">): boolean {
  return entry.countsAsTraining !== false;
}

type SessionOutcome = TimelineEntry["status"] | "let_go";

/**
 * What became of an entry. A session missed and then let go on purpose
 * (missed-session recovery) is neither a miss nor in the rate: the athlete
 * adjusted the plan.
 */
function sessionOutcome(entry: TimelineEntry): SessionOutcome {
  return entry.status === "missed" && entry.recovery === "let_go" ? "let_go" : entry.status;
}

/**
 * The counts, rate and streak dates of the whole timeline. A workout that is
 * not training is in no count and starts no streak, as on the home card, whose
 * streak reads the same rule (getCompletedWorkoutDates): twelve synced walks
 * read as a 12-day streak. When it stands in for a session the plan asked for,
 * that session is still done, so the rate holds it, as the weekly email's does.
 */
export function calculateTrainingStats(timeline: TimelineEntry[]) {
  // Not a count of sessions, so any day trained is in it, a rest day included.
  const completedDates = new Set(
    timeline
      .filter((entry) => entry.status === "completed" && entry.date && countsAsTraining(entry))
      .map((entry) => entry.date),
  );

  // A plan's rest days are entries too, and nobody ticks one off: the coach
  // was told an athlete who did every session had missed two this week.
  const sessions = timeline.filter((entry) => !isRestDayEntry(entry));
  const withOutcome = (outcome: SessionOutcome) =>
    sessions.filter((entry) => sessionOutcome(entry) === outcome);
  const done = withOutcome("completed");
  const completedWorkouts = done.filter(countsAsTraining).length;
  const planSessionsDone = done.filter((entry) => !isUnplannedLog(entry)).length;
  const plannedWorkouts = withOutcome("planned").length;
  const missedWorkouts = withOutcome("missed").length;
  const skippedWorkouts = withOutcome("skipped").length;
  const letGoWorkouts = withOutcome("let_go").length;

  const totalWorkouts = completedWorkouts + plannedWorkouts + missedWorkouts + skippedWorkouts + letGoWorkouts;
  // Of the plan's sessions that came due, how many were done: the rate the
  // weekly email gives. Workouts beside the plan are in neither half, or five
  // of them hid five missed sessions behind a 50%. Null when nothing came due.
  const planSessionsDue = planSessionsDone + missedWorkouts + skippedWorkouts;
  const completionRate = roundOrNull(pooledPercentage(planSessionsDone, planSessionsDue), 0);

  return {
    completedWorkouts,
    plannedWorkouts,
    missedWorkouts,
    skippedWorkouts,
    letGoWorkouts,
    totalWorkouts,
    completionRate,
    completedDates,
  };
}

/**
 * The sessions the athlete has actually done: completed entries dated today or
 * earlier. The experience level and the coverage-history gate read this, not
 * `totalWorkouts`, which also counts every planned day in the window — the
 * rest of the plan. A new athlete with a 12-week, 6-day plan and one logged
 * session counted as 73 and was coached as intermediate.
 * AI11 (CODEBASE_ANALYSIS_2026-10-03)
 */
export function countCompletedThrough(timeline: TimelineEntry[], today: string): number {
  let count = 0;
  for (const entry of timeline) {
    if (entry.status === "completed" && entry.date && entry.date <= today) count++;
  }
  return count;
}

const functionalRegex = new RegExp(FUNCTIONAL_EXERCISES.join('|'), 'gi');

export function getExerciseBreakdown(timeline: TimelineEntry[]): Record<string, number> {
  const breakdown: Record<string, number> = {};
  for (const entry of timeline) {
    if (entry.status === "completed" && entry.focus) {
      let matched = false;
      let match;
      functionalRegex.lastIndex = 0;

      // We only want to count each unique exercise ONCE per workout log entry
      // to match the previous string.includes() behavior.
      const seenInEntry = new Set<string>();

      while ((match = functionalRegex.exec(entry.focus)) !== null) {
        const exercise = match[0].toLowerCase();
        if (!seenInEntry.has(exercise)) {
          seenInEntry.add(exercise);
          breakdown[exercise] = (breakdown[exercise] || 0) + 1;
        }
        matched = true;
      }
      if (!matched) {
        breakdown[entry.focus] = (breakdown[entry.focus] || 0) + 1;
      }
    }
  }
  return breakdown;
}

const MAX_RECENT_SKIPS = 5;

/**
 * The skipped days whose reason the athlete volunteered, newest first, capped.
 *
 * Skipped days never enter `recentWorkouts` (it collects completions only), so
 * before this the coach saw an aggregate skip count and nothing else — the
 * athlete could tap "injured" on the skip dialog and the reason reached no
 * prompt. Reasonless skips stay out: the athlete chose not to explain, and a
 * bare "skipped Tuesday" line adds nudge-fuel without coaching signal.
 */
export function collectRecentSkips(
  timeline: TimelineEntry[],
): NonNullable<TrainingContext["coachingInsights"]>["recentSkips"] {
  return timeline
    .filter(
      (entry): entry is TimelineEntry & { date: string } =>
        entry.status === "skipped" && Boolean(entry.date) && entry.skipReason != null,
    )
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, MAX_RECENT_SKIPS)
    .map((entry) => ({
      date: entry.date,
      focus: entry.focus || "",
      reason: entry.skipReason as NonNullable<TimelineEntry["skipReason"]>,
    }));
}

const MAX_RECENT_MISSES = 5;
/**
 * A miss older than this no longer shapes the sessions ahead. The window the
 * plan adaptation follows a missed session over (MISSED_SESSION_WINDOW_DAYS),
 * so the coach and the plan's own holds talk about the same misses.
 */
const RECENT_MISS_DAYS = 14;

/**
 * The missed sessions worth a coach's attention, newest first, capped: key
 * and supporting ones of the last two weeks, with whether the athlete let each
 * go, whether they can still move it, and what it was. Optional misses and
 * rest days stay out — the plan never needed them — and a folded or shortened
 * session has moved to a later day, so it is not a miss any more.
 *
 * `today` is the athlete's own date. Without it nothing is too old to count,
 * and no miss says how long ago it was.
 */
type MissThatMatters = TimelineEntry & { date: string; priority: "key" | "supporting" };

/** A missed session the plan leaned on: key or supporting, never a rest day or an optional one. */
function isMissThatMatters(entry: TimelineEntry): entry is MissThatMatters {
  if (entry.status !== "missed" || !entry.date) return false;
  return entry.priority === "key" || entry.priority === "supporting";
}

export function collectRecentMisses(
  timeline: TimelineEntry[],
  today?: string,
): NonNullable<TrainingContext["coachingInsights"]>["recentMisses"] {
  return timeline
    .filter(isMissThatMatters)
    .filter((entry) => today === undefined || dayDiff(entry.date, today) <= RECENT_MISS_DAYS)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, MAX_RECENT_MISSES)
    .map((entry) => ({
      date: entry.date,
      focus: entry.focus || "",
      priority: entry.priority,
      decision: entry.recovery === "let_go" ? "let_go" : "undecided",
      movable: entry.recoverable === true,
      ...(today === undefined ? {} : { daysAgo: dayDiff(entry.date, today) }),
      ...(entry.mainWorkout ? { mainWorkout: entry.mainWorkout } : {}),
    }));
}

export function collectRecentWorkouts(timeline: TimelineEntry[]): TrainingContext["recentWorkouts"] {
  const recent: TrainingContext["recentWorkouts"] = [];
  for (const entry of timeline) {
    if (entry.status === "completed" && entry.date) {
      recent.push({
        date: entry.date,
        focus: entry.focus || "",
        mainWorkout: entry.mainWorkout || "",
        status: entry.status,
        rpe: entry.rpe,
        duration: entry.duration,
        athleteNote: entry.notes,
        exerciseDetails: entry.exerciseSets?.map(es => ({
          exerciseName: es.exerciseName,
          customLabel: es.customLabel,
          category: es.category,
          setNumber: es.setNumber,
          reps: es.reps,
          weight: es.weight,
          distance: es.distance,
          time: es.time,
          notes: es.notes,
          sortOrder: es.sortOrder,
          // The L4 stamp, so the prompt formatter converts the raw values into
          // the athlete's current units before labelling them (AI9).
          weightUnit: es.weightUnit,
          distanceUnit: es.distanceUnit,
        })),
      });
    }
  }
  // Fast string comparison for YYYY-MM-DD dates instead of localeCompare
  recent.sort((a, b) => {
    if (b.date < a.date) return -1;
    if (b.date > a.date) return 1;
    return 0;
  });
  return recent;
}

type ExerciseStat = NonNullable<TrainingContext["structuredExerciseStats"]>[string];

/**
 * Per-exercise bests for the coach, in the athlete's CURRENT units (the prompt
 * labels them so). Each row is converted through its L4 stamp before the max:
 * comparing raw values across a kg/lbs switch both picked the wrong row and
 * labelled a kg max as lbs — AI9 (CODEBASE_ANALYSIS_2026-10-03).
 *
 * The bests are the PR tracker's own (tallyPersonalRecords), so the coach is
 * told what the athlete's PR page shows. This kept a second copy that took the
 * shortest time on every exercise: a plank's 20 s hold beat its 60 s one, and
 * a 50 m piece's time beat a 1000 m one. It also bucketed every custom
 * exercise as one "custom", and kept a running average rounded at every step,
 * which froze from the third set on (10, 10, then 11 forever read 10) and
 * counted sets that had no reps. M-NEW-2 (MATHEMATICAL_AUDIT_2026-10-18)
 */
export function getStructuredExerciseStats(timeline: TimelineEntry[], preferences: UnitPreferences) {
  const sets: SlimLoggedExerciseSet[] = [];
  for (const entry of timeline) {
    if (entry.status !== "completed" || !entry.exerciseSets) continue;
    for (const es of entry.exerciseSets) {
      sets.push({ ...es, workoutLogId: es.workoutLogId ?? entry.workoutLogId ?? entry.date, date: entry.date });
    }
  }
  if (sets.length === 0) return undefined;

  const tallies = new Map<string, { count: number; repTotal: number; repSets: number }>();
  for (const set of sets) {
    const key = getExerciseKey(set);
    const tally = tallies.get(key) ?? { count: 0, repTotal: 0, repSets: 0 };
    tally.count++;
    if (set.reps) {
      tally.repTotal += set.reps;
      tally.repSets++;
    }
    tallies.set(key, tally);
  }

  const { records } = tallyPersonalRecords(sets, preferences);
  const stats: Record<string, ExerciseStat> = {};
  for (const [key, { count, repTotal, repSets }] of tallies) {
    const record = records[key];
    const stat: ExerciseStat = { count };
    if (record?.maxWeight) stat.maxWeight = record.maxWeight.value;
    if (record?.maxDistance) stat.maxDistance = record.maxDistance.value;
    if (record?.bestTime) stat.bestTime = record.bestTime.value;
    const avgReps = pooledRatio(repTotal, repSets);
    if (avgReps != null) stat.avgReps = Math.round(avgReps);
    stats[key] = stat;
  }
  return stats;
}
