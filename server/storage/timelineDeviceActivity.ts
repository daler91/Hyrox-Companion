import {
  stoppedSecondsFor,
  type TimelineEntry,
  type WorkoutLog,
  workoutLogs,
} from "@shared/schema";
import { and, getTableColumns, inArray, isNotNull } from "drizzle-orm";

import { db } from "../db";
import { deviceSportTypeOf } from "../services/sessionDerivedFields";

// ⚡ Bolt: the merge over-fetches up to 3x the page per source, and these are
// by far the widest columns of a log: `device_activity` is the provider's whole
// activity row, route polyline included, and no entry shows the prescribed
// texts. Left out of the base reads; attachDeviceActivity reads the snapshots
// of the entries on the page alone.
const {
  deviceActivity: _deviceActivity,
  prescribedMainWorkout: _prescribedMainWorkout,
  prescribedAccessory: _prescribedAccessory,
  prescribedNotes: _prescribedNotes,
  ...timelineLogColumns
} = getTableColumns(workoutLogs);

export const TIMELINE_LOG_COLUMNS = timelineLogColumns;

export type TimelineLog = Pick<WorkoutLog, keyof typeof TIMELINE_LOG_COLUMNS>;

/** The entry fields read from a log's link snapshot. */
export function deviceActivityFields(log: Pick<WorkoutLog, "deviceActivity" | "source" | "focus">) {
  return {
    deviceActivityName: log.deviceActivity?.raw?.name ?? null,
    // Names the unit avg_cadence is in (rpm for a ride, spm otherwise).
    deviceSportType: deviceSportTypeOf(log),
    // `duration` is moving time, so the stop it drops is worth showing next to
    // it — see the workout_logs.duration column note.
    stoppedSeconds: stoppedSecondsFor(log.deviceActivity),
  };
}

/** Fills in the fields read from the link snapshots of `workoutLogIds`, the logs `entries` show. */
export async function attachDeviceActivity(
  entries: TimelineEntry[],
  workoutLogIds: string[],
): Promise<void> {
  if (workoutLogIds.length === 0) return;
  const logs = await db
    .select({
      id: workoutLogs.id,
      source: workoutLogs.source,
      focus: workoutLogs.focus,
      deviceActivity: workoutLogs.deviceActivity,
    })
    .from(workoutLogs)
    .where(and(inArray(workoutLogs.id, workoutLogIds), isNotNull(workoutLogs.deviceActivity)));
  const logsById = new Map<string, (typeof logs)[number]>();
  for (const log of logs) logsById.set(log.id, log);
  for (const entry of entries) {
    const log = entry.workoutLogId ? logsById.get(entry.workoutLogId) : undefined;
    if (log) Object.assign(entry, deviceActivityFields(log));
  }
}
