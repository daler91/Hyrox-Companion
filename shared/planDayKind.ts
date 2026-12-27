/**
 * Is this plan day a rest day rather than a session?
 *
 * `focus` and `mainWorkout` are free text — LLM output or a CSV import — so
 * this is a wording test, and a deliberately narrow one: exact matches after
 * trimming and lower-casing, never a substring search. "Recovery run" and
 * "Rest-pause sets" are sessions; "Rest", "Active recovery" and "Complete rest
 * or light walk" are not.
 *
 * Every count of sessions uses it too: a plan stores its rest days as rows like
 * any other, nobody ticks one off, and the nightly sweep marks it missed. A
 * week with all five sessions done read "5 of 7", "You missed 2 sessions" and
 * 71%, and a rest day was given pre-workout carbs for a session of an hour.
 *
 * A leaf module (no `@shared/schema` import) — see `shared/weeklyReview.ts`.
 */

const REST_FOCUS = new Set([
  "rest",
  "rest day",
  "day off",
  "off",
  "off day",
  "recovery",
  "recovery day",
  "active recovery",
  "complete rest",
]);

const REST_WORKOUT = new Set([
  "rest",
  "rest day",
  "complete rest",
  "complete rest or light walk",
  "complete rest or a light walk",
]);

/** Trailing `.`/`!` run, stripped by scanning back so no regex backtracks. */
function stripTrailingStops(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "." || text[end - 1] === "!")) end -= 1;
  return text.slice(0, end);
}

function normalise(text: string): string {
  return stripTrailingStops(text.trim().toLowerCase()).replace(/\s+/g, " ");
}

export function isRestLikePlanDay(focus: string, mainWorkout: string): boolean {
  return REST_FOCUS.has(normalise(focus)) || REST_WORKOUT.has(normalise(mainWorkout));
}

/** The fields of a timeline entry the rest-day test reads. */
interface RestEntryFields {
  readonly type?: string;
  readonly focus?: string | null;
  readonly mainWorkout?: string | null;
}

/**
 * Whether a timeline entry is a plan's rest day, so not a session to do, miss
 * or fuel. A workout the athlete logged is never one, whatever it is called:
 * they did it.
 */
export function isRestDayEntry(entry: RestEntryFields): boolean {
  return entry.type === "planned" && isRestLikePlanDay(entry.focus ?? "", entry.mainWorkout ?? "");
}

/**
 * Whether a timeline entry is a workout the plan never asked for: logged, and
 * without the tier every plan session carries (`TimelineEntry.priority`), a run
 * done on a rest day included. Such a workout is training like any other, but
 * it is in no completion rate: five of them beside five missed sessions read as
 * 50% of the plan done.
 */
export function isUnplannedLog(entry: {
  readonly type?: string;
  readonly priority?: string | null;
}): boolean {
  return entry.type === "logged" && entry.priority == null;
}
