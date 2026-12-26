import { QUERY_KEYS } from "@/lib/api";
import { ignoreResult } from "@/lib/ignoreResult";
import { queryClient } from "@/lib/queryClient";

/**
 * The nutrition reads built from a workout and from the athlete's profile:
 * a session's fuelling (the workout's date, start time, duration and RPE set
 * its window and targets, the bodyweight sizes them), each day summary (its
 * meal targets follow the day's primary session and the bodyweight, its
 * energy balance the day's workouts and profile), the Timeline chips (a
 * periodised target follows the day's training load) and the Analytics ->
 * Fuelling block (each day's load and RPE). A workout write or a profile save
 * left them on their old figures for their staleTime.
 * CL19 (CODEBASE_ANALYSIS_2026-10-03)
 */
export const WORKOUT_DERIVED_NUTRITION_QUERY_KEYS = [
  QUERY_KEYS.nutritionSessionFuellingPrefix,
  QUERY_KEYS.nutritionDayPrefix,
  QUERY_KEYS.nutritionRangePrefix,
  QUERY_KEYS.nutritionBlockPrefix,
] as const;

/**
 * The nutrition reads built from a planned session still to be done: the day
 * summaries (its meal targets, and the load a periodised target is fuelled for)
 * and the Timeline chips, which show the same target. A plan-day write
 * refreshed only the first, so a chip kept the target of the plan as it was.
 */
export const PLANNED_SESSION_NUTRITION_QUERY_KEYS = [
  QUERY_KEYS.nutritionDayPrefix,
  QUERY_KEYS.nutritionRangePrefix,
] as const;

/**
 * Every exercise's "Last time" history (useExerciseHistory), whatever its name
 * and session count: the root of QUERY_KEYS.exerciseHistory, which TanStack
 * matches as a prefix (workoutInvalidation.test.ts holds the two together).
 * Its staleTime is ten minutes, so a corrected or deleted session kept driving
 * the line and its suggested next target. CL43 (CODEBASE_ANALYSIS_2026-10-03)
 */
export const EXERCISE_HISTORY_QUERY_PREFIX = ["/api/v1/exercises"] as const;

/**
 * The analytics reads built from the workout log: personal records, exercise
 * analytics, the training overview (and the queries under it) and session
 * grades. Every path that adds or changes workouts moves all four. The device
 * syncs listed only the first two, so the training summary card stayed stale
 * after a sync until its query refetched (D3, REFACTORING_REVIEW 2026-09-23).
 */
export const WORKOUT_ANALYTICS_QUERY_KEYS = [
  QUERY_KEYS.personalRecords,
  QUERY_KEYS.exerciseAnalytics,
  QUERY_KEYS.trainingOverview,
  QUERY_KEYS.sessionGradesPrefix,
] as const;

export function invalidateWorkoutWriteQueries(): void {
  queryClient.invalidateQueries({ queryKey: QUERY_KEYS.workouts }).catch(ignoreResult);
  // Marked stale without a refetch: a burst of set edits lands here, and the
  // "Last time" rows on screen are the editing sheet's own, which leave its
  // session out (pickRecentSessions), so refetching one query per exercise on
  // every burst bought nothing. The next sheet to show them refetches them.
  queryClient
    .invalidateQueries({ queryKey: EXERCISE_HISTORY_QUERY_PREFIX, refetchType: "none" })
    .catch(ignoreResult);
  for (const queryKey of WORKOUT_DERIVED_NUTRITION_QUERY_KEYS) {
    queryClient.invalidateQueries({ queryKey }).catch(ignoreResult);
  }
  queryClient.invalidateQueries({ queryKey: QUERY_KEYS.timeline }).catch(ignoreResult);
  queryClient.invalidateQueries({ queryKey: QUERY_KEYS.authUser }).catch(ignoreResult);
  for (const queryKey of WORKOUT_ANALYTICS_QUERY_KEYS) {
    queryClient.invalidateQueries({ queryKey }).catch(ignoreResult);
  }
}

/**
 * How long a burst of set edits may go quiet before the derived views refetch.
 * Long enough to swallow the cell-by-cell rhythm of logging a session (each
 * debounced cell save is ~350ms apart), short enough that an athlete who
 * pauses to rest sees fresh numbers without closing the sheet.
 */
export const WORKOUT_WRITE_INVALIDATION_DELAY_MS = 4000;

let pendingInvalidation: ReturnType<typeof setTimeout> | null = null;

/**
 * Coalesced variant for the exercise-set editor. Every successful cell PATCH
 * used to call invalidateWorkoutWriteQueries directly — and because the
 * timeline (500 hydrated entries), the all-time training overview and the PR
 * list are all ACTIVE queries under the open detail sheet, each keystroke's
 * save refetched all of them while the server had just dropped its analytics
 * cache for the same write: logging a 20-set session cost ~20x the work of one
 * save. This schedules ONE trailing invalidation per burst; the sheet flushes
 * it on close (flushWorkoutWriteInvalidation) so the timeline behind it is
 * fresh the moment the athlete returns to it.
 */
export function scheduleWorkoutWriteInvalidation(): void {
  if (pendingInvalidation) clearTimeout(pendingInvalidation);
  pendingInvalidation = setTimeout(() => {
    pendingInvalidation = null;
    invalidateWorkoutWriteQueries();
  }, WORKOUT_WRITE_INVALIDATION_DELAY_MS);
}

/** Run a scheduled invalidation now (no-op when nothing is pending). */
export function flushWorkoutWriteInvalidation(): void {
  if (!pendingInvalidation) return;
  clearTimeout(pendingInvalidation);
  pendingInvalidation = null;
  invalidateWorkoutWriteQueries();
}
