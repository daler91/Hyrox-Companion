// Which workout a stored MAF test or analysis belongs to.
//
// Both rows only carry the moment the run was TAGGED, so anything that orders
// or dates the history needs the workout behind each one, and that workout's
// date (`storage.mafTests.getWorkoutDates`). Shared by the MAF charts' route
// and the coach's trend summary, which have to tell the same story.
import type { MafTestResult, MafWorkoutAnalysis } from "../storage/mafTests";

/** The workout a test was tagged on: kept inside its `conditions` JSONB. */
export function mafTestWorkoutLogId(test: MafTestResult): string | null {
  const workoutLogId = (test.conditions as { workoutLogId?: unknown } | null | undefined)
    ?.workoutLogId;
  return typeof workoutLogId === "string" ? workoutLogId : null;
}

/** Every workout the listed history points at. */
export function taggedWorkoutLogIds(
  tests: readonly MafTestResult[],
  analysis: readonly MafWorkoutAnalysis[],
): string[] {
  const ids = [...tests.map(mafTestWorkoutLogId), ...analysis.map((row) => row.workoutLogId)];
  return [...new Set(ids.filter((id): id is string => Boolean(id)))];
}
