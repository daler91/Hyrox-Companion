import { isRestLikePlanDay } from "@shared/planDayKind";
import type { ParsedExercise, PlanDay, StructureBlockInput, WorkoutLog } from "@shared/schema";

import {
  classifyPrescription,
  kindsNamedIn,
  type PrescriptionKind,
} from "../deviceActivityMatcher";

/**
 * Which of a day's planned sessions a workout logged without one was.
 *
 * A log that names no plan day used to complete whatever its date held, by
 * date alone: a bench session completed a rest day, or a threshold run at 0%
 * compliance, and the session the plan asked for left the timeline as done.
 * Now it takes a day only when it reads as that session. A match it leaves out
 * the athlete can still make by hand; a wrong one hides a session nobody did.
 *
 * Stricter than the Strava matcher (deviceActivityMatcher.ts), which has to
 * allow for a lift recorded as a "Workout" and a race simulation recorded as a
 * "Run": a typed log says what was in it.
 */

/** An exercise as a log or a prescription names it. */
interface NamedExercise {
  readonly exerciseName?: string | null;
  readonly customLabel?: string | null;
  readonly category?: string | null;
}

interface SessionContent extends Pick<PlanDay, "focus" | "mainWorkout"> {
  readonly accessory?: string | null;
  readonly exercises: readonly NamedExercise[];
}

/** A session planned for the log's date with no workout yet, as the athlete sees it. */
export type OpenPlannedSession = SessionContent & Pick<PlanDay, "id">;

/** A new log: its text, and the rows or structure blocks it came with. */
export interface UnplannedLog extends Pick<WorkoutLog, "focus" | "mainWorkout"> {
  readonly accessory?: string | null;
  readonly exercises?: readonly ParsedExercise[];
  readonly structureBlocks?: readonly StructureBlockInput[];
}

/** The matcher's kinds, and the gentle work it has no word for. */
type SessionKind = PrescriptionKind | "mobility";

const MOBILITY_RE = /\b(?:mobility|stretch(?:ing)?|yoga|pilates|prehab)\b/i;

/** What an exercise is called: "back_squat" is a back squat, a custom one what the athlete typed. */
function labelOf(exercise: NamedExercise): string {
  return (exercise.customLabel || exercise.exerciseName || "")
    .replaceAll("_", " ")
    .toLowerCase()
    .trim();
}

/** The kind of session it is, from its title, then its text and exercises, then their categories. */
function kindOf(session: SessionContent): SessionKind {
  const { focus, mainWorkout, accessory, exercises } = session;
  if (isRestLikePlanDay(focus, mainWorkout)) return "rest";
  if (MOBILITY_RE.test(focus) && kindsNamedIn(focus).length === 0) return "mobility";
  const text = [mainWorkout, ...exercises.map(labelOf)].join("\n");
  const written = classifyPrescription(focus, text, accessory);
  if (written !== "unknown") return written;
  return (
    kindsNamedIn(exercises.map(({ category }) => category ?? "").join("\n")).at(0) ?? "unknown"
  );
}

/**
 * The exercises that tell a session apart. Runs are left out: a jog warms up
 * for anything, so a bench day and a threshold day can share one.
 */
function tellingExercises(session: SessionContent): Set<string> {
  const telling = session.exercises.filter(({ category }) => category !== "running").map(labelOf);
  return new Set(telling.filter((label) => label !== ""));
}

/** "same": it reads as that session. "open": one of the two doesn't say what it is. */
type Fit = "same" | "open" | "different";

function names(title: string, kind: SessionKind): boolean {
  return kindsNamedIn(title).some((named) => named === kind);
}

function fitOf(log: SessionContent, day: OpenPlannedSession): Fit {
  const planned = kindOf(day);
  if (planned === "rest") return "different";
  const logged = kindOf(log);
  const loggedExercises = tellingExercises(log);
  if (logged === planned && logged !== "unknown") return "same";
  if ([...tellingExercises(day)].some((label) => loggedExercises.has(label))) return "same";
  // "Run + Lift" is both, whichever side has the title.
  if (names(day.focus, logged) || names(log.focus, planned)) return "same";
  return logged === "unknown" || planned === "unknown" ? "open" : "different";
}

/**
 * The open session of its date the log was, or undefined for a workout beside
 * the plan. One that doesn't say what it was ("Workout") takes the day's
 * session only when there is no choosing between several.
 */
export function plannedSessionFor(
  log: UnplannedLog,
  sessions: readonly OpenPlannedSession[],
): OpenPlannedSession | undefined {
  const exercises: NamedExercise[] = [
    ...(log.exercises ?? []),
    ...(log.structureBlocks ?? []).flatMap((block) => block.steps),
  ];
  const fits = sessions.map((session) => ({ session, fit: fitOf({ ...log, exercises }, session) }));
  const same = fits.find(({ fit }) => fit === "same");
  if (same) return same.session;
  const open = fits.filter(({ fit }) => fit === "open");
  return open.length === 1 ? open[0].session : undefined;
}
