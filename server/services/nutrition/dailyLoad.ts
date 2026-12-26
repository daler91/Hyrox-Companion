import { addDaysToISODate, dayDiff } from "@shared/dateUtils";
import { singleDayWindow, type TrainingLoadWindow, type TrainingPhase } from "@shared/nutritionTargets";
import { isRestLikePlanDay } from "@shared/planDayKind";
import { estimatePlannedDayUtss } from "@shared/plannedSessionEstimate";
import type { User, WorkoutLog } from "@shared/schema";
import { readWrittenSessionMinutes } from "@shared/sessionTextDuration";

import { storage } from "../../storage";
import { computePlanPhase } from "../ai/coachingInsights";
import { trainingLoadAthleteOptions } from "../trainingLoad/types";
import { calculateTrainingLoad, type DailyTrainingLoad, EWMA_WARMUP_DAYS } from "../trainingLoadService";
import type { DailyUtss } from "./blockView";

/** What the load engine reads for one athlete over a span of days. */
interface LoadHistory {
  workoutLogs: WorkoutLog[];
  exerciseSets: Awaited<ReturnType<typeof storage.analytics.getTrainingLoadSets>>;
  loadTags: Awaited<ReturnType<typeof storage.analytics.getExerciseLoadTags>>;
  user: Awaited<ReturnType<typeof storage.users.getUser>>;
}

/**
 * ⚡ Bolt: reads the request has already made, so a load calculation reuses
 * them instead of running the same query again. The nutrition routes read the
 * user row for the timezone first, and each load fetch then read it again: one
 * repeat on /summary, up to two on /summary-range (the Timeline chips). Each
 * field is optional; whatever is missing is read here as before.
 */
interface LoadedForRequest {
  user?: User;
  /** Reads the logs dated within the same `[from, to]` the load is asked for. */
  loadWorkoutLogs?: () => Promise<WorkoutLog[]>;
}

async function fetchLoadHistory(
  userId: string,
  from: string,
  to: string,
  loaded: LoadedForRequest = {},
): Promise<LoadHistory> {
  const [workoutLogs, exerciseSets, loadTags, user] = await Promise.all([
    loaded.loadWorkoutLogs?.() ?? storage.analytics.getWorkoutLogsByDateRange(userId, from, to),
    storage.analytics.getTrainingLoadSets(userId, from, to),
    storage.analytics.getExerciseLoadTags(),
    loaded.user ?? storage.users.getUser(userId),
  ]);
  return { workoutLogs, exerciseSets, loadTags, user };
}

/** The load engine's per-day rows for `history` as of `currentDate`. */
function scoreDailyLoads(
  history: LoadHistory,
  currentDate: string,
  historyFrom?: string,
): DailyTrainingLoad[] {
  const { user } = history;
  return calculateTrainingLoad(history.workoutLogs, history.exerciseSets, history.loadTags, {
    currentDate,
    // Declares the true extent of what was fetched, so the EWMAs are withheld
    // rather than restarted if this range is ever narrowed again (audit H21).
    historyFrom,
    ...trainingLoadAthleteOptions(user),
  }).dailyLoads;
}

/**
 * Fetch a user's per-day training load (UTSS) over `[from, to]` inclusive plus
 * the raw workout logs the calculation read. Shared single source for the
 * daily-summary, block-view, and fuelling-range routes so the analytics fetch +
 * load call lives in exactly one place. The logs ride along for callers that
 * also need per-day outcomes (RPE/compliance) without a second fetch.
 */
export async function fetchDailyTraining(
  userId: string,
  from: string,
  to: string,
  loaded?: LoadedForRequest,
): Promise<{ dailyLoads: DailyUtss[]; workoutLogs: WorkoutLog[] }> {
  const history = await fetchLoadHistory(userId, from, to, loaded);
  return { dailyLoads: scoreDailyLoads(history, to), workoutLogs: history.workoutLogs };
}

/** A planned session not done yet, and the load it is expected to be. */
interface PlannedSession {
  readonly date: string;
  readonly utss: number;
}

/**
 * The athlete's open planned sessions dated from their today up to `through`.
 * A session leaves the list when its log completes it, or when it is skipped
 * or missed.
 */
async function fetchPlannedSessions(
  userId: string,
  through: string,
  distanceUnit: Promise<string | null>,
): Promise<PlannedSession[]> {
  const [days, unit] = await Promise.all([
    storage.timeline.getUpcomingPlannedDays(userId, undefined, through),
    distanceUnit,
  ]);
  return days.map((day) => ({ date: day.date, utss: plannedUtss(day, unit) }));
}

function plannedUtss(
  day: Awaited<ReturnType<typeof storage.timeline.getUpcomingPlannedDays>>[number],
  distanceUnit: string | null,
): number {
  const prescription = {
    expectedDurationMin: day.expectedDurationMin,
    expectedRpe: day.expectedRpe,
    structureBlocks: day.structureBlocks,
    exerciseSets: day.exerciseSets,
    distanceUnit,
  };
  const utss = estimatePlannedDayUtss(prescription);
  // A rest day's text can name minutes too ("optional 30 min walk").
  if (utss > 0 || isRestLikePlanDay(day.focus, day.mainWorkout)) return utss;
  // A day with no exercise table says how long it is in its text, or not at all.
  const written = readWrittenSessionMinutes(day);
  return written == null
    ? 0
    : estimatePlannedDayUtss({ ...prescription, expectedDurationMin: written });
}

/** What the planned sessions still open add to a day's logged load. */
interface OpenPlan {
  readonly plannedByDate: ReadonlyMap<string, number>;
  /** Days with a log that no plan day is behind. */
  readonly unlinkedLogDates: ReadonlySet<string>;
}

function openPlan(
  planned: readonly PlannedSession[],
  workoutLogs: readonly Pick<WorkoutLog, "date" | "planDayId">[],
): OpenPlan {
  const plannedByDate = new Map<string, number>();
  for (const { date, utss } of planned) {
    plannedByDate.set(date, (plannedByDate.get(date) ?? 0) + utss);
  }
  const unlinkedLogDates = new Set<string>();
  for (const log of workoutLogs) if (!log.planDayId) unlinkedLogDates.add(log.date);
  return { plannedByDate, unlinkedLogDates };
}

/**
 * The load a day's target is fuelled for: what was logged, plus the sessions
 * planned for it and not done yet.
 *
 * Logged load alone kept the day of a hard evening session at a rest-day
 * target until the session was over: 384 g of carbs the day before, 175 g on
 * the day, and 613 g at 19:30 with no time left to eat them.
 *
 * A log with no plan day behind it can be the planned session itself (a synced
 * run the athlete has not linked yet), so the two are not added up on such a
 * day: the larger one stands.
 */
function fuelledLoad(
  date: string,
  loggedUtss: number,
  plan: OpenPlan,
): { utss: number; plannedUtss: number } {
  const planned = plan.plannedByDate.get(date) ?? 0;
  const plannedUtss = plan.unlinkedLogDates.has(date)
    ? Math.max(0, planned - loggedUtss)
    : planned;
  return { utss: roundLoad(loggedUtss + plannedUtss), plannedUtss: roundLoad(plannedUtss) };
}

/** To one decimal, as each load in the sum already is. */
const roundLoad = (utss: number): number => Math.round(utss * 10) / 10;

/**
 * The load each day of `[from, to]` is fuelled for (see fuelledLoad), for
 * targets that scale by the day alone. A day with no load has no entry.
 */
export async function fetchFuelledLoads(
  userId: string,
  from: string,
  to: string,
  loaded?: LoadedForRequest,
): Promise<DailyUtss[]> {
  const history = fetchLoadHistory(userId, from, to, loaded);
  const [{ workoutLogs }, planned, logged] = await Promise.all([
    history,
    fetchPlannedSessions(userId, to, history.then(({ user }) => user?.distanceUnit ?? null)),
    history.then((read) => scoreDailyLoads(read, to)),
  ]);
  const plan = openPlan(planned, workoutLogs);
  const loggedByDate = new Map(logged.map((day) => [day.date, day.utss]));
  const dates = new Set([...loggedByDate.keys(), ...plan.plannedByDate.keys()]);
  return [...dates]
    .filter((date) => date >= from && date <= to)
    .map((date) => ({ date, ...fuelledLoad(date, loggedByDate.get(date) ?? 0, plan) }));
}

// Trailing actual-load window (days) feeding the recovery signal, and how far
// ahead we look for a big planned session to pre-load for.
const RECOVERY_WINDOW_DAYS = 7;
const PRELOAD_HORIZON_DAYS = 2;
// The grid a window's load history starts on (see windowHistoryStart). Any
// fixed day serves as its origin; it only has to be the same for every request.
const HISTORY_GRID_DAYS = 28;
const HISTORY_GRID_ORIGIN = "2000-01-03";

/**
 * The day a window's load history starts on: the last grid boundary at least
 * the EWMA warmup before `date`.
 *
 * A day's window has to be the same whichever range asked for it: the daily
 * summary and the fuelling range used to build different ones, so the
 * Nutrition page and the Timeline chip showed different targets for the same
 * day. The EWMAs (and so the recovery signal's TSB) start at the first log in
 * whatever history the engine is fed, so one engine pass from the start of a
 * requested range would give each day a different history than a request for
 * that day alone. A start that depends only on the day keeps the two equal,
 * one engine pass still serves every day that shares it, and it always covers
 * the full warmup (audit H21). C31 (CODEBASE_ANALYSIS_2026-10-03)
 */
function windowHistoryStart(date: string): string {
  const earliest = addDaysToISODate(date, -Math.max(RECOVERY_WINDOW_DAYS, EWMA_WARMUP_DAYS));
  const offset = dayDiff(HISTORY_GRID_ORIGIN, earliest) % HISTORY_GRID_DAYS;
  return addDaysToISODate(earliest, -((offset + HISTORY_GRID_DAYS) % HISTORY_GRID_DAYS));
}

/** Ascending dates grouped by the day their load history starts on. */
function groupByHistoryStart(sortedDates: readonly string[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const date of sortedDates) {
    const start = windowHistoryStart(date);
    const group = groups.get(start);
    if (group) group.push(date);
    else groups.set(start, [date]);
  }
  return groups;
}

/** `history` cut down to the logs (and their sets) dated within `[from, to]`. */
function historyBetween(history: LoadHistory, from: string, to: string): LoadHistory {
  const workoutLogs = history.workoutLogs.filter((log) => log.date >= from && log.date <= to);
  const logIds = new Set(workoutLogs.map((log) => log.id));
  const exerciseSets = history.exerciseSets.filter((set) => logIds.has(set.workoutLogId));
  return { ...history, workoutLogs, exerciseSets };
}

/** Plan phase + days-until-race for `date`, when an active plan covers it. */
function resolvePhase(
  activePlan: Awaited<ReturnType<typeof storage.plans.getActivePlan>>,
  date: string,
): { phase: TrainingPhase | null; daysUntilRace: number | null } {
  if (!activePlan) return { phase: null, daysUntilRace: null };
  const daysUntilRace = activePlan.raceDate
    ? Math.max(0, dayDiff(date, activePlan.raceDate))
    : null;
  const covers =
    activePlan.startDate != null &&
    activePlan.endDate != null &&
    activePlan.startDate <= date &&
    activePlan.endDate >= date;
  if (!covers || activePlan.startDate == null || activePlan.totalWeeks <= 0) {
    return { phase: null, daysUntilRace };
  }
  const weeksElapsed = Math.floor(dayDiff(activePlan.startDate, date) / 7);
  const currentWeek = Math.min(activePlan.totalWeeks, Math.max(1, weeksElapsed + 1));
  const phase = computePlanPhase(activePlan.totalWeeks, currentWeek)?.phaseLabel ?? null;
  return { phase, daysUntilRace };
}

/** The plan context a window's pre-load and phase read; the same for every day. */
interface FutureContext {
  planned: readonly PlannedSession[];
  activePlan: Awaited<ReturnType<typeof storage.plans.getActivePlan>>;
}

const NO_FUTURE: FutureContext = { planned: [], activePlan: undefined };

/** Planned sessions inside `date`'s pre-load horizon, with their estimated load. */
function upcomingFrom(
  date: string,
  planned: readonly PlannedSession[],
): TrainingLoadWindow["upcoming"] {
  return planned
    .map((session) => ({ daysAhead: dayDiff(date, session.date), plannedUtss: session.utss }))
    .filter((u) => u.daysAhead >= 1 && u.daysAhead <= PRELOAD_HORIZON_DAYS);
}

function buildWindow(
  date: string,
  loadsByDate: ReadonlyMap<string, DailyTrainingLoad>,
  plan: OpenPlan,
  future: FutureContext,
): TrainingLoadWindow {
  const today = loadsByDate.get(date);
  const { utss, plannedUtss } = fuelledLoad(date, today?.utss ?? 0, plan);

  // Trailing calendar window INCLUDING rest days (0) so the recovery average
  // isn't biased upward by skipping non-training days.
  const recentLoads: number[] = [];
  for (let i = RECOVERY_WINDOW_DAYS; i >= 1; i--) {
    recentLoads.push(loadsByDate.get(addDaysToISODate(date, -i))?.utss ?? 0);
  }

  const { phase, daysUntilRace } = resolvePhase(future.activePlan, date);

  return {
    dayUtss: utss,
    plannedUtss,
    recentLoads,
    acuteEwma: today?.acuteEwma ?? null,
    chronicEwma: today?.chronicEwma ?? null,
    tsb: today?.tsb ?? null,
    upcoming: upcomingFrom(date, future.planned),
    phase,
    daysUntilRace,
  };
}

/**
 * The training-load WINDOW each of `dates` reads for its effective target:
 * the day's own load, sessions still to be done included (fuelledLoad), +
 * recent ACTUAL load (for recovery after hard days) +
 * upcoming PLANNED load and plan phase (for carb pre-loading / taper / race
 * week), so the target reflects PAST and FUTURE training, not just today.
 *
 * One batched read serves every date. The daily summary asks for one day and
 * the fuelling range for every adaptive day in view, and a day's window comes
 * out the same either way: its history starts where windowHistoryStart puts
 * it, not where the requested range does (C31).
 *
 * Without `includeFuture`, for a target with no future-facing knob on, the plan
 * is not read and the window carries no upcoming load or phase. Missing data
 * (no plan, no history) degrades gracefully to a near-empty window — i.e. the
 * original single-day behaviour.
 */
export async function fetchTrainingLoadWindows(
  userId: string,
  dates: readonly string[],
  opts: { includeFuture: boolean; user?: User },
): Promise<Map<string, TrainingLoadWindow>> {
  const windows = new Map<string, TrainingLoadWindow>();
  const sorted = [...new Set(dates)].sort((left, right) => (left < right ? -1 : 1));
  const first = sorted.at(0);
  const last = sorted.at(-1);
  if (first === undefined || last === undefined) return windows;

  // The whole span's history is read once, back to the first day's history
  // start: the EWMA warmup, not just the recovery window. `recentLoads` still
  // reads only the trailing RECOVERY_WINDOW_DAYS, but fetching 7 days handed
  // the effective target a "28-day chronic baseline" built from one week: a
  // taper after eight heavy weeks reported 26.1 against a true 107.2 (audit H21).
  const reading = fetchLoadHistory(userId, windowHistoryStart(first), last, { user: opts.user });
  const [history, planned, activePlan] = await Promise.all([
    reading,
    fetchPlannedSessions(
      userId,
      addDaysToISODate(last, PRELOAD_HORIZON_DAYS),
      reading.then(({ user }) => user?.distanceUnit ?? null),
    ),
    opts.includeFuture ? storage.plans.getActivePlan(userId) : undefined,
  ]);
  const plan = openPlan(planned, history.workoutLogs);
  const future = opts.includeFuture ? { planned, activePlan } : NO_FUTURE;

  for (const [start, group] of groupByHistoryStart(sorted)) {
    const end = group.at(-1) ?? start;
    const loads = scoreDailyLoads(historyBetween(history, start, end), end, start);
    const loadsByDate = new Map<string, typeof loads[0]>();
    for (const load of loads) {
      loadsByDate.set(load.date, load);
    }
    for (const date of group) {
      windows.set(date, buildWindow(date, loadsByDate, plan, future));
    }
  }
  return windows;
}

/** One day's window — see fetchTrainingLoadWindows. */
export async function fetchTrainingLoadWindow(
  userId: string,
  date: string,
  opts: { includeFuture: boolean; user?: User },
): Promise<TrainingLoadWindow> {
  const windows = await fetchTrainingLoadWindows(userId, [date], opts);
  return windows.get(date) ?? singleDayWindow(0);
}
