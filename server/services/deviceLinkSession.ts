/**
 * The sets and structure a manual link brings from the import it merges.
 *
 * A standalone Strava import is an ordinary log until it is linked: the
 * athlete can type 5x3 deadlifts into a "Weight Training" recording, correct
 * its distance or build a structure on it. Linking it deletes that row, and
 * the row's sets went with it: the log showed the plan day's prescribed squats
 * as performed, at 100% compliance, and nothing was left to restore.
 *
 * They go with the recording instead, both ways. The link puts them on its
 * target and records their ids in the log's `device_activity` snapshot;
 * unlinking or reopening hands exactly those back to the recording's own row,
 * so a wrong link stays a two-tap fix.
 */
import {
  type DeviceActivitySnapshot,
  type ExerciseSet,
  exerciseSets,
  type RecycleBinStructureBlockSnapshot,
  type StravaActivitySummary,
  type WorkoutLog,
  workoutLogs,
  workoutStructureBlocks,
} from "@shared/schema";
import { and, asc, eq, inArray } from "drizzle-orm";

import { insertChildren } from "../storage/recycleBin";
import { loadOwnedChildren } from "../storage/recycleBinCapture";
import { mapStravaActivityToWorkout } from "./stravaMapper";
import { persistAdherenceSnapshot } from "./workoutService/adherence";
import { UNLINKED_STRUCTURE_SET } from "./workoutService/structure";
import type { WorkoutTx } from "./workoutService/types";

/** The parts that say something, a line or more each; null when none does. */
export function joinNotes(...parts: Array<string | null | undefined>): string | null {
  const kept = parts.map((p) => p?.trim()).filter((p): p is string => Boolean(p));
  return kept.length > 0 ? kept.join("\n") : null;
}

/** A log's sets, and its structure blocks with their steps. */
export interface LoggedSession {
  sets: ExerciseSet[];
  blocks: RecycleBinStructureBlockSnapshot[];
}

/** What the link's snapshot says came with the recording. */
export interface CarriedSession {
  readonly setIds: readonly string[];
  readonly blockIds: readonly string[];
  /**
   * The set the import synthesised from the recording did not come along (the
   * log had sets of its own), so the recording's row needs it written again.
   */
  readonly leftRecordingSet: boolean;
}

type SnapshotWithSession = DeviceActivitySnapshot & { carriedSession?: CarriedSession };

/** What the link on `log` brought from the import, or null when it brought no sets or structure. */
export function carriedSessionOf(log: Pick<WorkoutLog, "deviceActivity">): CarriedSession | null {
  const snapshot: SnapshotWithSession | null | undefined = log.deviceActivity;
  return snapshot?.carriedSession ?? null;
}

function withCarriedSession(
  snapshot: DeviceActivitySnapshot,
  session: LoggedSession,
  leftRecordingSet: boolean,
): SnapshotWithSession {
  return {
    ...snapshot,
    carriedSession: {
      setIds: session.sets.map((set) => set.id),
      blockIds: session.blocks.map(({ block }) => block.id),
      leftRecordingSet,
    },
  };
}

export async function readSession(tx: WorkoutTx, workoutLogId: string): Promise<LoggedSession> {
  const { setsByOwner, blocksByOwner } = await loadOwnedChildren(tx, "workoutLogId", [
    workoutLogId,
  ]);
  return {
    sets: setsByOwner.get(workoutLogId) ?? [],
    blocks: blocksByOwner.get(workoutLogId) ?? [],
  };
}

/**
 * Take what the link brought off `log`, for the recording to leave with: the
 * sets and blocks still on it, as they are now, edits included. A set placed
 * in a block that stays where it is, or left behind by one that goes, is in no
 * block from here on. Null when the link brought none, or none is left.
 */
export async function takeCarriedSession(
  tx: WorkoutTx,
  log: WorkoutLog,
): Promise<LoggedSession | null> {
  const carried = carriedSessionOf(log);
  if (!carried) return null;
  const session = await readSession(tx, log.id);
  const blocks = session.blocks.filter(({ block }) => carried.blockIds.includes(block.id));
  const blockIds = blocks.map(({ block }) => block.id);
  const sets = session.sets
    .filter((set) => carried.setIds.includes(set.id))
    .map((set) =>
      set.blockId === null || blockIds.includes(set.blockId)
        ? set
        : { ...set, ...UNLINKED_STRUCTURE_SET },
    );
  if (sets.length === 0 && blocks.length === 0) return null;
  if (sets.length > 0) {
    await tx.delete(exerciseSets).where(
      inArray(
        exerciseSets.id,
        sets.map((set) => set.id),
      ),
    );
  }
  if (blocks.length > 0) {
    await tx
      .update(exerciseSets)
      .set(UNLINKED_STRUCTURE_SET)
      .where(and(eq(exerciseSets.workoutLogId, log.id), inArray(exerciseSets.blockId, blockIds)));
    await tx.delete(workoutStructureBlocks).where(inArray(workoutStructureBlocks.id, blockIds));
  }
  return { sets, blocks };
}

type NumberedSet = Pick<ExerciseSet, "exerciseName" | "customLabel" | "setNumber">;

function exerciseKey(set: NumberedSet): string {
  return `${set.exerciseName}\n${set.customLabel ?? ""}`;
}

/** For each exercise, its highest set number, or its lowest. */
function setNumbers(
  sets: readonly NumberedSet[],
  pick: (a: number, b: number) => number,
): Map<string, number> {
  const numbers = new Map<string, number>();
  for (const set of sets) {
    const key = exerciseKey(set);
    numbers.set(key, pick(numbers.get(key) ?? set.setNumber, set.setNumber));
  }
  return numbers;
}

/**
 * Put `session` on a log after whatever it holds. The rows keep their ids, so
 * the link's record of them (CarriedSession) holds wherever they go. Its sets
 * go last and number on from the log's own of the same exercise, as combining
 * two workouts does; on a log without that exercise they number from 1 again.
 */
export async function placeSession(
  tx: WorkoutTx,
  workoutLogId: string,
  session: LoggedSession,
): Promise<void> {
  const present = await tx
    .select({
      exerciseName: exerciseSets.exerciseName,
      customLabel: exerciseSets.customLabel,
      setNumber: exerciseSets.setNumber,
      sortOrder: exerciseSets.sortOrder,
    })
    .from(exerciseSets)
    .where(eq(exerciseSets.workoutLogId, workoutLogId))
    .orderBy(asc(exerciseSets.sortOrder));
  const presentBlocks = await tx
    .select({ sortOrder: workoutStructureBlocks.sortOrder })
    .from(workoutStructureBlocks)
    .where(eq(workoutStructureBlocks.workoutLogId, workoutLogId))
    .orderBy(asc(workoutStructureBlocks.sortOrder));

  const highest = setNumbers(present, Math.max);
  const lowest = setNumbers(session.sets, Math.min);
  const firstSort = Math.max(-1, ...present.map((set) => set.sortOrder ?? 0)) + 1;
  const firstBlock = Math.max(-1, ...presentBlocks.map((block) => block.sortOrder)) + 1;
  await insertChildren(
    tx,
    session.sets.map((set, index) => {
      const key = exerciseKey(set);
      const numbersFrom = (highest.get(key) ?? 0) + 1;
      return {
        ...set,
        workoutLogId,
        planDayId: null,
        setNumber: set.setNumber - (lowest.get(key) ?? 1) + numbersFrom,
        sortOrder: firstSort + index,
      };
    }),
    session.blocks.map(({ block, steps }, index) => ({
      block: {
        ...block,
        workoutLogId,
        planDayId: null,
        sortOrder: firstBlock + index,
        sequenceOrder: firstBlock + index,
      },
      steps,
    })),
  );
}

/** What the athlete typed on a standalone import, which linking it deletes. */
export interface TypedOnImport {
  /** Text: a title, a description, and every line of the notes the import did not write. */
  lines: string[];
  /** The import's sets and structure, when any of it is the athlete's; null when it holds only what the import wrote. */
  session: LoggedSession | null;
  /** The set the import synthesised from its recording, still as it wrote it but perhaps for a note. */
  recordingSet: ExerciseSet | undefined;
}

/**
 * What the athlete typed on a standalone device log.
 *
 * Its sets are theirs once there is one the import did not write: five sets
 * typed into a "Weight Training" recording, strides added to a run, or the
 * recording's own set corrected or labelled (`recordingSet` is the import's
 * own, isRecordingsOwnSet in deviceActivityLink.ts, while it is neither). So
 * is any structure block, since an import writes none.
 *
 * Its text is theirs where it differs from the import's own: the title from
 * the sport (mapStravaActivityToWorkout), the description editor's
 * prescribed_* columns, which an import leaves empty, from the row's text, and
 * each line of the notes from the activity name and heart rate the import
 * wrote. Such a line may be a note unlink put there for a recording that
 * describes no set. D12 (CODEBASE_ANALYSIS_2026-10-03)
 */
export function typedOnStandaloneLog(
  deviceLog: WorkoutLog,
  raw: StravaActivitySummary,
  { session, recordingSet }: { session: LoggedSession; recordingSet: ExerciseSet | undefined },
): TypedOnImport {
  const imported = mapStravaActivityToWorkout(raw, deviceLog.userId);
  const untouched =
    session.blocks.length === 0 && session.sets.every((set) => set === recordingSet);
  const unlessImported = (typed: string | null, own: string | null) =>
    typed?.trim() && typed.trim() !== own?.trim() ? [typed] : [];
  return {
    lines: [
      ...unlessImported(deviceLog.focus, imported.focus),
      ...unlessImported(deviceLog.prescribedMainWorkout, deviceLog.mainWorkout),
      ...unlessImported(deviceLog.prescribedAccessory, deviceLog.accessory),
      ...(deviceLog.notes ?? "")
        .split("\n")
        .filter((line) => line.trim() !== imported.notes?.trim()),
    ],
    session: untouched ? null : session,
    recordingSet,
  };
}

/** What a link puts on its target of what the athlete typed on the import. */
export interface BroughtOver {
  notes: string | null;
  session: LoggedSession | null;
  leftRecordingSet: boolean;
}

/**
 * What of `typed` goes onto a target that has sets of its own, or has none.
 *
 * With nothing of the athlete's on it, the recording's set stays behind, as
 * it always has, and only its note goes along. With the session typed on the
 * import, that set is part of it (the run before the strides) and goes too,
 * except beside sets the target already has: there it would count one run
 * twice.
 */
export function broughtOver(typed: TypedOnImport, targetHasSets: boolean): BroughtOver {
  const { lines, session, recordingSet } = typed;
  if (session && !(targetHasSets && recordingSet)) {
    return { notes: joinNotes(...lines), session, leftRecordingSet: false };
  }
  return {
    notes: joinNotes(...lines, recordingSet?.notes),
    session: session && {
      ...session,
      sets: session.sets.filter((set) => set !== recordingSet),
    },
    leftRecordingSet: true,
  };
}

/**
 * Put the session typed on the import on the log its recording is now on,
 * note on the link what came with it (CarriedSession), and measure the log
 * against its plan day again, if it is on one.
 */
export async function bringSession(
  tx: WorkoutTx,
  log: WorkoutLog,
  { session, leftRecordingSet }: BroughtOver,
): Promise<WorkoutLog> {
  if (!session || !log.deviceActivity) return log;
  await placeSession(tx, log.id, session);
  if (log.planDayId) {
    const { sets } = await readSession(tx, log.id);
    await persistAdherenceSnapshot(tx, log.id, log.planDayId, sets);
  }
  const [updated] = await tx
    .update(workoutLogs)
    .set({ deviceActivity: withCarriedSession(log.deviceActivity, session, leftRecordingSet) })
    .where(eq(workoutLogs.id, log.id))
    .returning();
  return updated;
}
