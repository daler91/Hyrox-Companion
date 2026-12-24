/**
 * Shared assembly for the Training Overview surface.
 *
 * The `GET /api/v1/training-overview` route AND the Overview AI chart-analysis
 * service both need the SAME computed `TrainingOverview` (so the AI explains the
 * exact numbers the charts render). The assembly — which date windows to fetch
 * and how to feed `calculateTrainingOverview` — lives here once. Data fetching
 * is injected so the route can pass its request-coalescing caches while the AI /
 * cron path uses raw storage.
 */
import { addDaysToISODate } from "@shared/dateUtils";
import type { TrainingOverview, User, WorkoutLog } from "@shared/schema";

import { storage } from "../storage";
import type { PeriodStatsLog } from "../storage/analytics";
import { getLocalDateStrSafe } from "../timezone";
import { calculateTrainingOverview, type DistanceSet, type ExerciseSetWithDate } from "./analyticsService";
import { trainingLoadAthlete } from "./trainingLoad/types";

/** Add (or subtract) whole calendar days to a YYYY-MM-DD string, in UTC. */
export const addCalendarDays = addDaysToISODate;

/** The equal-length period immediately before the selected one. */
export interface PreviousWindow {
  readonly from: string;
  readonly to: string;
}

/**
 * Returns the pair of ISO dates that bound the period immediately BEFORE
 * [from, to], with the same length. Returns null when we can't derive a
 * meaningful previous window (e.g. the user picked "all time" so there's no
 * lower bound to anchor the comparison).
 *
 * `to` is required: a request without one ends on the athlete's own today,
 * which the caller resolves. This used to fall back to the UTC date, so near
 * midnight the window was a day off for athletes far from UTC (D7,
 * REFACTORING_REVIEW 2026-09-23).
 */
export function computePreviousWindow(from: string | undefined, to: string): PreviousWindow | null {
  if (!from) return null;
  const fromDate = new Date(`${from}T00:00:00Z`);
  const toDate = new Date(`${to}T00:00:00Z`);
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) return null;
  if (toDate < fromDate) return null;

  const dayMs = 24 * 60 * 60 * 1000;
  const previousTo = new Date(fromDate.getTime() - dayMs);
  const previousFrom = new Date(previousTo.getTime() - (toDate.getTime() - fromDate.getTime()));

  return {
    from: previousFrom.toISOString().split("T")[0],
    to: previousTo.toISOString().split("T")[0],
  };
}

/**
 * The window to count due plan sessions over. Uses the selected range when
 * there is one; otherwise from the athlete's first log to their own today, so
 * "all time" still gets a real denominator instead of none.
 *
 * The open end used to stop at the last log, so an athlete who stopped logging
 * while the plan ran on never had the sessions they then missed counted, and
 * read 100% "All time" while the 90-day view showed the drop (C37,
 * CODEBASE_ANALYSIS_2026-10-03). A log dated past today still pulls the end
 * out to it, so its own plan day stays in the count.
 */
export function resolveAdherenceWindow(
  from: string | undefined,
  to: string | undefined,
  workoutLogs: readonly { date: string }[],
  athleteToday: string,
): { from: string; to: string } | null {
  if (from && to) return { from, to };
  if (workoutLogs.length === 0) return null;
  let earliest = workoutLogs[0].date;
  let latest = athleteToday;
  for (const log of workoutLogs) {
    if (log.date < earliest) earliest = log.date;
    if (log.date > latest) latest = log.date;
  }
  return { from: from ?? earliest, to: to ?? latest };
}

type RangeFetcher<T> = (userId: string, from?: string, to?: string) => Promise<T>;

/** Pluggable data sources so the route can inject its coalescing caches. */
export interface TrainingOverviewFetchers {
  workoutLogs: RangeFetcher<WorkoutLog[]>;
  exerciseSets: RangeFetcher<ExerciseSetWithDate[]>;
  /** Column-slim logs, used only for the previous window's stats. */
  slimWorkoutLogs: RangeFetcher<PeriodStatsLog[]>;
  /**
   * Column-slim sets, used only for the previous window's mileage delta.
   *
   * Slim on purpose: that window needs distance and a unit stamp, nothing the
   * fat relational projection adds, and this path already pays for one fat
   * sets fetch. Frequently it costs nothing at all — see the coverage check at
   * the call site.
   */
  slimExerciseSets: RangeFetcher<DistanceSet[]>;
}

const defaultFetchers: TrainingOverviewFetchers = {
  // Training surfaces only: walks and yoga are real sessions on the timeline
  // but they are not what "Total Workouts" or the training mix mean.
  workoutLogs: (userId, from, to) =>
    storage.analytics.getWorkoutLogsByDateRange(userId, from, to, { onlyTraining: true }),
  exerciseSets: (userId, from, to) =>
    storage.analytics.getAllExerciseSetsWithDates(userId, from, to, { onlyTraining: true }),
  // Training-only by definition, so it takes no option.
  slimWorkoutLogs: (userId, from, to) => storage.analytics.getPeriodStatsLogs(userId, from, to),
  slimExerciseSets: (userId, from, to) =>
    storage.analytics.getExerciseSetsForPersonalRecords(userId, from, to, { onlyTraining: true }),
};

/**
 * Fetch the previous window's rows (logs for its stats, sets for its mileage)
 * — but only when the wide fetch above does not already cover them.
 *
 * Usually it does, so this usually costs nothing. For a short range the wide
 * fetch reaches back 70 days, which swallows the previous window whole:
 * "Last 30 days" compares against days 30-59, well inside it. Only a range
 * long enough to start before the load window (90 days and up) puts the
 * previous window out of reach, and that one pays for the column-slim
 * projection rather than a second fat relational fetch.
 *
 * Returns undefined when there is nothing to fetch, which tells the caller to
 * slice the rows it already has.
 */
function fetchPreviousIfUncovered<T>(
  userId: string,
  previousWindow: PreviousWindow | null,
  wideFrom: string | undefined,
  fetchSlim: RangeFetcher<T[]>,
): Promise<T[] | undefined> {
  if (previousWindow === null) return Promise.resolve(undefined);
  const coveredByWideFetch = wideFrom !== undefined && previousWindow.from >= wideFrom;
  if (coveredByWideFetch) return Promise.resolve(undefined);
  return fetchSlim(userId, previousWindow.from, previousWindow.to);
}

/** The previous window's rows: whatever was fetched for it, else the slice of
 *  the wide fetch that falls inside it. */
function resolvePreviousRows<T extends { date: string }>(
  previousWindow: PreviousWindow | null,
  fetched: T[] | undefined,
  wideRows: readonly T[],
): T[] | undefined {
  if (previousWindow === null) return undefined;
  return (
    fetched ??
    wideRows.filter((row) => row.date >= previousWindow.from && row.date <= previousWindow.to)
  );
}

/**
 * The athlete's settings the overview reads, with the defaults for a user row
 * that is missing or has them unset. Kept out of assembleTrainingOverview so
 * its own branching stays about the windows it loads.
 */
function overviewAthleteSettings(user: User | undefined) {
  return {
    weeklyGoal: user?.weeklyGoal ?? 5,
    userTimezone: user?.userTimezone,
    weightUnit: user?.weightUnit ?? "kg",
    distanceUnit: user?.distanceUnit ?? "km",
    athlete: trainingLoadAthlete(user),
  };
}

/**
 * Load + compute the full Training Overview for a user over [from, to]
 * (both optional → "all time"), including the trailing 70-day window the
 * training-load model needs and the equal-length previous window for deltas.
 */
export async function assembleTrainingOverview(
  userId: string,
  from?: string,
  to?: string,
  fetchers: TrainingOverviewFetchers = defaultFetchers,
): Promise<TrainingOverview> {
  // Without `to` (the "All time" range) the window ends on the athlete's own
  // today, which needs their timezone first. It used to be the UTC date, so
  // near midnight the load model's today and the previous window were a day
  // off (D7, REFACTORING_REVIEW 2026-09-23). A request with `to` waits on
  // nothing extra: the user is read alongside the rest below.
  const userPromise = storage.users.getUser(userId);
  const loadCurrentDate = to ?? getLocalDateStrSafe(new Date(), (await userPromise)?.userTimezone);
  const previousWindow = computePreviousWindow(from, loadCurrentDate);
  const loadHistoryStart = addCalendarDays(loadCurrentDate, -70);

  // The selected [from, to] window and the trailing-70-day training-load window
  // always share the same upper bound (`to` ?? today), so one is always a
  // superset of the other — one of `from`/`loadHistoryStart` is always the
  // earlier date. Fetching both independently (as this used to) doubles the
  // workout_logs / exercise_sets round-trip on every training-overview load and
  // every AI overview-analysis turn — and the exercise_sets fetch hydrates
  // every logged set via a relational join, so it isn't a cheap query to repeat.
  // Fetch only the wider range once and derive the narrower one by filtering
  // in memory on `date` instead of issuing a second overlapping query.
  const [wideFrom, wideTo] =
    from !== undefined && from > loadHistoryStart
      ? [loadHistoryStart, loadCurrentDate]
      : [from, to];

  const [wideWorkoutLogs, wideSets, fetchedPreviousLogs, fetchedPreviousSets, user, loadTags] =
    await Promise.all([
      fetchers.workoutLogs(userId, wideFrom, wideTo),
      fetchers.exerciseSets(userId, wideFrom, wideTo),
      // ⚡ Bolt: the logs follow the sets' rule. "Last 30 days" already holds its
      // previous window in the 70-day fetch, so it runs no query for it; longer
      // ranges read six columns instead of whole rows.
      fetchPreviousIfUncovered(userId, previousWindow, wideFrom, fetchers.slimWorkoutLogs),
      fetchPreviousIfUncovered(userId, previousWindow, wideFrom, fetchers.slimExerciseSets),
      userPromise,
      storage.analytics.getExerciseLoadTags(),
    ]);

  let workoutLogs: WorkoutLog[];
  let allSets: ExerciseSetWithDate[];
  let loadWorkoutLogs: WorkoutLog[];
  let loadExerciseSets: ExerciseSetWithDate[];
  if (from !== undefined && from > loadHistoryStart) {
    // The selected window starts after the load window, so `wide*` above
    // fetched the load window (the wider of the two) — the selected window is
    // its narrower tail.
    workoutLogs = wideWorkoutLogs.filter((log) => log.date >= from);
    allSets = wideSets.filter((set) => set.date >= from);
    loadWorkoutLogs = wideWorkoutLogs;
    loadExerciseSets = wideSets;
  } else {
    // The selected window covers (or equals) the load window — `wide*` fetched
    // the selected window, and the load window is its narrower tail.
    workoutLogs = wideWorkoutLogs;
    allSets = wideSets;
    loadWorkoutLogs = wideWorkoutLogs.filter((log) => log.date >= loadHistoryStart && log.date <= loadCurrentDate);
    loadExerciseSets = wideSets.filter((set) => set.date >= loadHistoryStart && set.date <= loadCurrentDate);
  }

  // "Avg Adherence" divides by the sessions the athlete was DUE, so the count
  // has to come from plan_days rather than from the logs themselves (audit
  // H10). With no selected window ("all time") it runs from the athlete's
  // first log to their own today (C37).
  const settings = overviewAthleteSettings(user);
  const athleteToday = getLocalDateStrSafe(new Date(), settings.userTimezone);
  const adherenceWindow = resolveAdherenceWindow(from, to, workoutLogs, athleteToday);
  const [dueSessionCount, previousDueSessionCount] = await Promise.all([
    adherenceWindow
      ? storage.analytics.getDueSessionCount(userId, adherenceWindow.from, adherenceWindow.to, loadCurrentDate)
      : Promise.resolve(undefined),
    previousWindow
      ? storage.analytics.getDueSessionCount(userId, previousWindow.from, previousWindow.to, loadCurrentDate)
      : Promise.resolve(undefined),
  ]);

  const previousWorkoutLogs = resolvePreviousRows<PeriodStatsLog>(previousWindow, fetchedPreviousLogs, wideWorkoutLogs);
  const previousExerciseSets = resolvePreviousRows<DistanceSet>(previousWindow, fetchedPreviousSets, wideSets);

  return calculateTrainingOverview(workoutLogs, allSets, previousWorkoutLogs, {
    // Pass the selected window through so rest weeks at either end of it are
    // counted rather than dropped (audit H7, M10).
    period: { ...(from ? { from } : {}), ...(to ? { to } : {}) },
    ...(dueSessionCount != null ? { dueSessionCount } : {}),
    ...(previousDueSessionCount != null ? { previousDueSessionCount } : {}),
    ...(previousExerciseSets ? { previousExerciseSets } : {}),
    ...settings,
    loadTags,
    trainingLoadInput: {
      workoutLogs: loadWorkoutLogs,
      exerciseSets: loadExerciseSets,
      currentDate: loadCurrentDate,
    },
  });
}
