/**
 * Device activity matcher.
 *
 * A Strava (later Garmin) activity is a MEASUREMENT of a session the athlete
 * already planned or logged, not a workout of its own. Given one activity and
 * the candidate rows for that local calendar day — the day's open plan days and
 * the day's workout logs that carry no device activity yet — this module
 * decides which row, if any, the activity belongs to.
 *
 * Pure functions only: no database, no clock. The reconciler owns loading
 * candidates and applying the decision. Everything here is deterministic so
 * the thresholds can be tuned against a fixture table without a DB.
 *
 * Scoring is a weighted mean over the signals that are AVAILABLE for a pair,
 * so a plan day with no expected duration is judged on type alone rather than
 * dragged down by a signal nobody filled in. Type compatibility is always
 * available and also acts as a hard damper: a strong duration match can never
 * push a bike ride onto a strength day. Nor can it auto-link an unclassified
 * or mismatched sport: those pairs are capped inside the suggestion band, and
 * so is a recording too short to be the session (longEnoughToBeSession).
 */

import type { WorkoutLog } from "@shared/schema";

export type DeviceSportKind =
  "run" | "ride" | "row" | "swim" | "walk" | "strength" | "conditioning" | "other";

export type PrescriptionKind =
  "rest" | "run" | "ride" | "row" | "swim" | "walk" | "strength" | "conditioning" | "unknown";

export interface DeviceActivityInput {
  /** Provider id, stringified. Only used to label decisions. */
  externalId: string;
  name: string;
  /** Provider sport type, e.g. Strava `sport_type` ("Run", "Workout"). */
  sportType: string;
  /** YYYY-MM-DD in the athlete's local time. */
  localDate: string;
  /** Minutes from local midnight, when known. */
  localStartMinutes: number | null;
  movingTimeSec: number;
  /** Metres; 0 for non-distance activities. */
  distanceMeters: number;
}

export type MatchCandidateKind = "workout_log" | "plan_day";

export interface MatchCandidate {
  kind: MatchCandidateKind;
  id: string;
  focus: string;
  mainWorkout: string;
  accessory?: string | null;
  /** Logged (workout_log.duration) or expected (plan_day.expected_duration_min) minutes. */
  durationMin: number | null;
  /**
   * Roughly how long the row's exercise table, or its text, says the session
   * takes; null when neither does. A guess, so it is not scored like
   * `durationMin`: it only says which recordings are too short to be it.
   */
  estimatedMin: number | null;
  /** Manually entered distance on a log, when present. */
  distanceMeters: number | null;
  /** Manual log time_of_day_min or plan day planned_time_of_day_min. */
  localStartMinutes: number | null;
}

/** What a pair was compared on. A signal is absent when either side has nothing to compare. */
export type MatchSignals = Partial<Record<keyof typeof WEIGHTS | "name" | "total", number>>;

export interface CandidateScore {
  candidate: MatchCandidate;
  score: number;
  /** Per-signal breakdown, for logs and tests. */
  signals: MatchSignals;
}

export type MatchOutcome = "link" | "suggest" | "none";

export type MatchDecision =
  | { outcome: "link"; candidate: MatchCandidate; score: number }
  | { outcome: "suggest"; candidate: MatchCandidate; score: number }
  | { outcome: "none"; score: number | null };

export interface MatchThresholds {
  /** At or above: attach without asking. */
  autoLink: number;
  /** At or above (and below autoLink): record as a suggestion on the standalone log. */
  suggest: number;
}

export const DEFAULT_MATCH_THRESHOLDS: MatchThresholds = { autoLink: 0.75, suggest: 0.45 };

/**
 * Activities shorter than this never match anything. A 90-second "Workout"
 * is a watch mis-tap far more often than a session, and attaching one to a
 * plan day would mark the day completed on the strength of nothing.
 */
export const MIN_MATCHABLE_MOVING_SEC = 5 * 60;

// ── Classification ──────────────────────────────────────────────────────────

/** Strava sport_type / type → coarse kind. Case-insensitive; unknown → other. */
export function classifyDeviceSport(sportType: string | null | undefined): DeviceSportKind {
  const s = (sportType ?? "").toLowerCase();
  if (!s) return "other";
  if (/run|jog/.test(s)) return "run";
  if (/ride|cycl|bike|velomobile|handcycle/.test(s)) return "ride";
  if (/row|canoe|kayak/.test(s)) return "row";
  if (/swim/.test(s)) return "swim";
  if (/walk|hike/.test(s)) return "walk";
  if (/weight|strength/.test(s)) return "strength";
  if (/workout|crossfit|hiit|intensity|stairstepper|elliptical|circuit/.test(s))
    return "conditioning";
  return "other";
}

// Hyrox stations and the metcon vocabulary. These outrank the run words
// because a sim is prescribed as "8 x 1 km run + stations" and is still a
// conditioning session, not a run. One literal per theme keeps each pattern
// readable; a prescription is conditioning when ANY of them hits.
const HYROX_STATION_RE = /\b(?:hyrox|roxzone|sim(?:ulation)?|station|sled|wall ?ball|ski ?erg)\b/i;
const HYROX_MOVEMENT_RE = /\b(?:farmers?|sandbag|burpee|compromised|assault|echo bike)\b/i;
const METCON_FORMAT_RE = /\b(?:metcon|wod|amrap|emom|for time|circuit|hiit|conditioning|engine)\b/i;
const ERG_INTERVAL_RE = /\bintervals? (?:on the )?(?:bike|erg|rower)\b/i;
const CONDITIONING_RES = [HYROX_STATION_RE, HYROX_MOVEMENT_RE, METCON_FORMAT_RE, ERG_INTERVAL_RE];
const RUN_RE =
  /\b(run|running|tempo|fartlek|strides|track|treadmill|long run|easy miles|threshold|intervals?|repeats|5k|10k|half marathon|marathon)\b/i;
// Lifts, bodyweight movements, equipment, and the set/rep vocabulary.
const LIFT_RE =
  /\b(?:strength|lift|lifting|squat|deadlift|bench|press|rdl|hypertrophy|accessory)\b/i;
const BODYWEIGHT_RE = /\b(?:pull|chin|push)[- ]?ups?\b/i;
const EQUIPMENT_RE = /\b(?:kettlebell|kb|dumbbell|db|barbell|upper body|lower body|full body)\b/i;
const SETS_REPS_RE = /\b(?:reps?|sets?)\b/i;
const STRENGTH_RES = [LIFT_RE, BODYWEIGHT_RE, EQUIPMENT_RE, SETS_REPS_RE];
const RIDE_RE = /\b(bike|cycling|ride|spin|zwift|turbo)\b/i;
// Bounded digits: an unbounded run followed by a literal backtracks
// quadratically on long digit strings (Sonar S5852).
const ROW_RE = /\b(rowing|rower|row erg|erg row|\d{1,5} ?m row)\b/i;
const SWIM_RE = /\b(swim|swimming|pool)\b/i;
const WALK_RE = /\b(walk|walking|hike|hiking|ruck|rucking)\b/i;
const REST_RE = /\b(rest|off day|day off|recovery day)\b/i;
const ACTIVE_RE = /\bactive\b/i;

/**
 * What kind of session a plan day / log prescribes, from its text. `focus`
 * carries most of the signal ("Long Run", "Strength", "Hyrox Sim"); the body
 * text breaks ties. Rest wins outright unless it is an "active" recovery.
 */
export function classifyPrescription(
  focus: string,
  mainWorkout: string,
  accessory?: string | null,
): PrescriptionKind {
  const head = focus ?? "";
  const body = [mainWorkout ?? "", accessory ?? ""].join("\n");
  const all = `${head}\n${body}`;

  if (REST_RE.test(head) && !ACTIVE_RE.test(head)) return "rest";

  // Focus alone is decisive when it names a kind; it is the coach's label.
  const fromFocus = kindFromText(head);
  if (fromFocus !== "unknown") return fromFocus;

  const fromAll = kindFromText(all);
  if (fromAll !== "unknown") return fromAll;
  if (REST_RE.test(all) && !ACTIVE_RE.test(all)) return "rest";
  return "unknown";
}

/** The words of each kind, in the order they decide a text that names several. */
const KIND_WORDS: readonly (readonly [PrescriptionKind, readonly RegExp[]])[] = [
  ["conditioning", CONDITIONING_RES],
  ["swim", [SWIM_RE]],
  ["row", [ROW_RE]],
  ["ride", [RIDE_RE]],
  ["run", [RUN_RE]],
  ["walk", [WALK_RE]],
  ["strength", STRENGTH_RES],
];

/** Every kind of session `text` names, the deciding one first. */
export function kindsNamedIn(text: string): PrescriptionKind[] {
  return KIND_WORDS.filter(([, words]) => words.some((word) => word.test(text))).map(
    ([kind]) => kind,
  );
}

function kindFromText(text: string): PrescriptionKind {
  return kindsNamedIn(text).at(0) ?? "unknown";
}

/**
 * How plausibly a device sport kind records a prescription kind. Rows are the
 * device kind. `rest` is zero everywhere: nothing a watch records completes a
 * rest day. `unknown` prescriptions sit in the middle so type never decides
 * the match on its own for them.
 */
const COMPATIBILITY: Record<DeviceSportKind, Record<PrescriptionKind, number>> = {
  run: {
    run: 1,
    ride: 0.05,
    row: 0.05,
    swim: 0,
    walk: 0.3,
    strength: 0.15,
    conditioning: 0.55,
    unknown: 0.6,
    rest: 0,
  },
  ride: {
    run: 0.05,
    ride: 1,
    row: 0.05,
    swim: 0,
    walk: 0.05,
    strength: 0.15,
    conditioning: 0.4,
    unknown: 0.5,
    rest: 0,
  },
  row: {
    run: 0.05,
    ride: 0.05,
    row: 1,
    swim: 0,
    walk: 0,
    strength: 0.2,
    conditioning: 0.7,
    unknown: 0.5,
    rest: 0,
  },
  swim: {
    run: 0,
    ride: 0,
    row: 0,
    swim: 1,
    walk: 0,
    strength: 0.05,
    conditioning: 0.1,
    unknown: 0.4,
    rest: 0,
  },
  walk: {
    run: 0.35,
    ride: 0.05,
    row: 0,
    swim: 0,
    walk: 1,
    strength: 0.1,
    conditioning: 0.2,
    unknown: 0.4,
    rest: 0,
  },
  strength: {
    run: 0.1,
    ride: 0.05,
    row: 0.1,
    swim: 0,
    walk: 0.05,
    strength: 1,
    conditioning: 0.7,
    unknown: 0.6,
    rest: 0,
  },
  conditioning: {
    run: 0.5,
    ride: 0.3,
    row: 0.6,
    swim: 0.05,
    walk: 0.15,
    strength: 0.8,
    conditioning: 1,
    unknown: 0.65,
    rest: 0,
  },
  other: {
    run: 0.4,
    ride: 0.3,
    row: 0.3,
    swim: 0.2,
    walk: 0.3,
    strength: 0.4,
    conditioning: 0.5,
    unknown: 0.5,
    rest: 0,
  },
};

export function typeCompatibility(device: DeviceSportKind, prescription: PrescriptionKind): number {
  return COMPATIBILITY[device][prescription];
}

/** What a session's text says, on a log or on a plan day. */
type SessionText = Pick<WorkoutLog, "focus" | "mainWorkout" | "accessory">;

/** A log no plan day is behind, as couldBeSameSession reads it. */
type UnlinkedLog = SessionText &
  Pick<WorkoutLog, "source" | "deviceActivity" | "suggestedPlanDayId">;

/** The kind of session a log is: its recording's sport, or what the athlete wrote. */
function loggedKind(log: UnlinkedLog): DeviceSportKind {
  if (log.source !== "manual") {
    return classifyDeviceSport(log.deviceActivity?.raw.sport_type ?? log.focus);
  }
  const written = classifyPrescription(log.focus, log.mainWorkout, log.accessory);
  return written === "unknown" || written === "rest" ? "other" : written;
}

/**
 * Whether an unlinked log could be the planned session, done but not linked, as
 * opposed to another session of the same day: a run is not the evening's lifting.
 *
 * Anything that leaves it open answers yes: a kind neither side makes clear, a
 * link the matcher suggested, or a session that has some of the other kind in it
 * ("5x5 squat, then 15 min easy run").
 */
export function couldBeSameSession(
  log: UnlinkedLog,
  day: SessionText & { readonly planDayId: string },
): boolean {
  const logged = loggedKind(log);
  const planned = classifyPrescription(day.focus, day.mainWorkout, day.accessory);
  if (logged === "other" || planned === "unknown") return true;
  if (log.suggestedPlanDayId === day.planDayId) return true;
  const textOf = ({ focus, mainWorkout, accessory }: SessionText) =>
    [focus, mainWorkout, accessory ?? ""].join("\n");
  return (
    typeCompatibility(logged, planned) >= DEFAULT_MATCH_THRESHOLDS.suggest ||
    kindsNamedIn(textOf(day)).includes(logged) ||
    kindsNamedIn(textOf(log)).includes(planned)
  );
}

// ── Signals ─────────────────────────────────────────────────────────────────

const WEIGHTS = { type: 0.4, duration: 0.35, timeOfDay: 0.15, distance: 0.2 } as const;

/** What a full name match adds on top of the weighted mean. */
const NAME_BONUS = 0.05;

/** Below this type score the total is damped towards zero (see scoreCandidate). */
const TYPE_DAMPING_FLOOR = 0.2;

/**
 * The lowest type compatibility with a KNOWN prescription that may auto-link.
 * 0.55 is a Hyrox sim recorded as a Run, the loosest pairing in the table that
 * is still plausibly the same session.
 */
const MIN_AUTO_LINK_TYPE = 0.55;

/**
 * Where a pair that may not link without asking is capped: inside the
 * suggestion band, just under the default auto-link threshold, so it can still
 * be suggested for a manual link. For a sport that is not confirmed, duration
 * and time of day alone carried a yoga class or a soccer match onto a Hyrox day
 * at 0.778, which auto-completed the day at 100% with its wall balls and sled
 * pushes credited. C29 (CODEBASE_ANALYSIS_2026-10-03)
 */
const UNCONFIRMED_SCORE_CAP = DEFAULT_MATCH_THRESHOLDS.autoLink - 0.01;

/** The least of a session's length, known or estimated, a recording of it covers. */
const MIN_SHARE_OF_SESSION = 0.5;

/**
 * The shortest recording that links to a row nothing gives a length for. A
 * warm-up, a cool-down or a jog to the gym is over sooner; a session seldom is.
 */
const MIN_LINK_MIN_WITHOUT_LENGTH = 20;

/**
 * Whether the recording is long enough to be the session, rather than a part
 * of it or a trip to it.
 *
 * Most plan days have no duration of the athlete's to score, and the score is
 * then the sport alone: a perfect match for any run on a run day. A 10-minute
 * warm-up jog completed "6 x 800 m" at 1.00 and left the 9 km session itself
 * unlinked, and a 15-minute commute completed "Z2 ride 90 min".
 *
 * A row that does have a duration or a logged distance is held to those. They
 * are scored too, but a short recording at the planned time and under the
 * session's name still scored a link: a 16-minute run for a 37-minute session.
 * Covering half of either is enough, as one of the two may be mistyped.
 *
 * A distance read from the text settles it only when there is no estimate: the
 * one distance a tempo day names can be its 2 km warm-up. And nothing here is
 * held against a recording that is too LONG, since the estimate leaves out the
 * warm-ups and rests nobody wrote down.
 */
function longEnoughToBeSession(
  activity: DeviceActivityInput,
  candidate: MatchCandidate,
  signals: Readonly<MatchSignals>,
): boolean {
  const movingMin = activity.movingTimeSec / 60;
  const ownShares: number[] = [];
  if (candidate.durationMin && signals.duration !== undefined) {
    ownShares.push(movingMin / candidate.durationMin);
  }
  if (candidate.distanceMeters && signals.distance !== undefined) {
    ownShares.push(activity.distanceMeters / candidate.distanceMeters);
  }
  if (ownShares.length > 0) return Math.max(...ownShares) >= MIN_SHARE_OF_SESSION;
  if (candidate.estimatedMin != null) {
    return movingMin >= candidate.estimatedMin * MIN_SHARE_OF_SESSION;
  }
  return signals.distance !== undefined || movingMin >= MIN_LINK_MIN_WITHOUT_LENGTH;
}

/**
 * Whether the sport itself supports attaching without asking: never for an
 * unclassified ("other") sport, and for a known prescription only when the
 * pairing is compatible. An `unknown` prescription keeps its middle score, so
 * type still never decides that match on its own.
 */
function sportConfirmsLink(
  deviceKind: DeviceSportKind,
  prescriptionKind: PrescriptionKind,
  type: number,
): boolean {
  if (deviceKind === "other") return false;
  return prescriptionKind === "unknown" || type >= MIN_AUTO_LINK_TYPE;
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}

/** 1 when equal, falling to 0 once the relative gap reaches `tolerance`. */
function proximity(a: number, b: number, tolerance: number): number {
  const largest = Math.max(a, b);
  if (largest <= 0) return 1;
  return clamp01(1 - Math.abs(a - b) / largest / tolerance);
}

/** 1 within an hour, then linear to 0 at six hours apart. */
export function timeOfDayProximity(aMin: number, bMin: number): number {
  const diff = Math.abs(aMin - bMin);
  if (diff <= 60) return 1;
  return clamp01(1 - (diff - 60) / 300);
}

// Both patterns start at a word boundary and bound their digit runs, so a
// failed attempt cannot be retried from every digit of a long number (that
// was quadratic — Sonar S5852). Four integer digits and three decimals cover
// any distance a prescription names; a "5 x" multiplier never needs more.
const KM_RE = /\b(\d{1,4}(?:[.,]\d{1,3})?)\s{0,3}(km|k|kilomet(?:er|re)s?|mi|miles?)\b/gi;
const MULTIPLIER_RE = /\b\d{1,3}\s{0,3}[x×]\s{0,3}\d/i;

/**
 * A single explicit "8 km" / "5 miles" in a prescription, as metres. Returns
 * null unless there is exactly ONE such mention and no "6 x 800m" style
 * multiplier anywhere — a sim prescribes "1 km" eight times and interval
 * work prescribes rep distances, and either would score a correct 9 km
 * activity as a miss. Better no distance signal than a confidently wrong one.
 */
export function parsePrescribedDistanceMeters(text: string): number | null {
  if (!text || MULTIPLIER_RE.test(text)) return null;
  const matches = Array.from(text.matchAll(KM_RE));
  if (matches.length !== 1) return null;
  const value = Number.parseFloat(matches[0][1].replace(",", "."));
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = matches[0][2].toLowerCase();
  return unit.startsWith("mi") ? value * 1609.344 : value * 1000;
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "with",
  "for",
  "morning",
  "afternoon",
  "evening",
  "lunch",
  "night",
  "session",
  "workout",
  "day",
]);

function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && !STOP_WORDS.has(t)),
  );
}

/** Jaccard overlap of meaningful tokens; null when either side has none. */
export function nameOverlap(activityName: string, candidateText: string): number | null {
  const a = tokens(activityName);
  const b = tokens(candidateText);
  if (a.size === 0 || b.size === 0) return null;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? null : shared / union;
}

// ── Scoring ─────────────────────────────────────────────────────────────────

export function scoreCandidate(
  activity: DeviceActivityInput,
  candidate: MatchCandidate,
): CandidateScore {
  const deviceKind = classifyDeviceSport(activity.sportType);
  const prescriptionKind = classifyPrescription(
    candidate.focus,
    candidate.mainWorkout,
    candidate.accessory,
  );
  const signals: MatchSignals = {};
  let weighted = 0;
  let weightSum = 0;

  const add = (name: keyof typeof WEIGHTS, value: number | null) => {
    if (value == null) return;
    signals[name] = value;
    weighted += value * WEIGHTS[name];
    weightSum += WEIGHTS[name];
  };

  const type = typeCompatibility(deviceKind, prescriptionKind);
  add("type", type);

  const movingMin = activity.movingTimeSec / 60;
  add(
    "duration",
    candidate.durationMin && candidate.durationMin > 0
      ? proximity(movingMin, candidate.durationMin, 0.75)
      : null,
  );

  add(
    "timeOfDay",
    activity.localStartMinutes != null && candidate.localStartMinutes != null
      ? timeOfDayProximity(activity.localStartMinutes, candidate.localStartMinutes)
      : null,
  );

  const prescribedDistance =
    candidate.distanceMeters && candidate.distanceMeters > 0
      ? candidate.distanceMeters
      : parsePrescribedDistanceMeters(`${candidate.focus}\n${candidate.mainWorkout}`);
  add(
    "distance",
    prescribedDistance != null && activity.distanceMeters > 100
      ? proximity(activity.distanceMeters, prescribedDistance, 0.5)
      : null,
  );

  const overlap = nameOverlap(activity.name, `${candidate.focus} ${candidate.mainWorkout}`);
  // Only ever a bonus: a run called "Morning Run" tells us nothing about
  // which run it was, and its absence must not count against a candidate.
  // Added on top, not averaged in: as one more signal in the mean, sharing one
  // word of eight with the day LOWERED the score of the run called
  // "Intervals" below that of a warm-up that shared none.
  if (overlap != null && overlap > 0) signals.name = overlap;

  let score = weightSum > 0 ? weighted / weightSum : 0;
  score = clamp01(score + (signals.name ?? 0) * NAME_BONUS);
  // Damp incompatible types regardless of how well the numbers line up.
  if (type < TYPE_DAMPING_FLOOR) score *= type / TYPE_DAMPING_FLOOR;
  if (
    !sportConfirmsLink(deviceKind, prescriptionKind, type) ||
    !longEnoughToBeSession(activity, candidate, signals)
  ) {
    score = Math.min(score, UNCONFIRMED_SCORE_CAP);
  }
  signals.total = score;

  return { candidate, score, signals };
}

export function rankCandidates(
  activity: DeviceActivityInput,
  candidates: readonly MatchCandidate[],
): CandidateScore[] {
  return candidates.map((c) => scoreCandidate(activity, c)).sort((a, b) => b.score - a.score);
}

// ── Batch assignment ────────────────────────────────────────────────────────

export interface PlannedMatch {
  activity: DeviceActivityInput;
  decision: MatchDecision;
}

/**
 * Decide every activity in a sync batch at once, one-to-one.
 *
 * A row can only hold one device activity, so when two activities on the same
 * day both score against the same plan day (a warm-up run and the session
 * itself), the better-scoring pair wins the link and the other is decided
 * against what remains; when they score the same, the longer recording wins,
 * as the likelier session. Greedy by descending score across the whole batch,
 * which is exact for the batch sizes a sync sees.
 *
 * Suggestions never claim a target — several may point at one row — but a
 * suggestion whose target was linked in this same batch is dropped, since the
 * link route would only refuse it.
 */
export function planDeviceActivityMatches(
  activities: readonly DeviceActivityInput[],
  candidatesByDate: ReadonlyMap<string, readonly MatchCandidate[]>,
  thresholds: MatchThresholds = DEFAULT_MATCH_THRESHOLDS,
): PlannedMatch[] {
  const decisions: MatchDecision[] = activities.map(() => ({ outcome: "none", score: null }));
  const pairs: Array<{ index: number; scored: CandidateScore }> = [];
  // rankCandidates is pure and only depends on (activity, candidatesByDate),
  // so cache each activity's ranked list as it's computed here rather than
  // recomputing it below for every activity that ends up undecided. On a
  // full-history Strava backfill (hundreds of activities per sync), most
  // activities score below the suggest threshold against every candidate on
  // their date, so without this every one of those was ranked twice.
  const rankedByIndex = new Map<number, CandidateScore[]>();

  activities.forEach((activity, index) => {
    if (activity.movingTimeSec < MIN_MATCHABLE_MOVING_SEC) return;
    const candidates = candidatesByDate.get(activity.localDate) ?? [];
    const ranked = rankCandidates(activity, candidates);
    rankedByIndex.set(index, ranked);
    for (const scored of ranked) {
      if (scored.score >= thresholds.suggest) pairs.push({ index, scored });
    }
  });

  pairs.sort(
    (a, b) =>
      b.scored.score - a.scored.score ||
      activities[b.index].movingTimeSec - activities[a.index].movingTimeSec,
  );

  const claimed = new Set<string>();
  const decided = new Set<number>();
  const key = (c: MatchCandidate) => `${c.kind}:${c.id}`;

  for (const { index, scored } of pairs) {
    if (decided.has(index)) continue;
    if (scored.score >= thresholds.autoLink) {
      if (claimed.has(key(scored.candidate))) continue;
      claimed.add(key(scored.candidate));
      decisions[index] = { outcome: "link", candidate: scored.candidate, score: scored.score };
    } else {
      decisions[index] = { outcome: "suggest", candidate: scored.candidate, score: scored.score };
    }
    decided.add(index);
  }

  // Record the best score even for activities that matched nothing, so the
  // sync log can show how close a "none" came. Reuse the ranking computed
  // above when we have it; only activities under MIN_MATCHABLE_MOVING_SEC
  // (skipped by the loop above) still need a fresh rankCandidates call.
  activities.forEach((activity, index) => {
    if (decided.has(index)) return;
    const best =
      rankedByIndex.get(index)?.[0] ??
      rankCandidates(activity, candidatesByDate.get(activity.localDate) ?? [])[0];
    decisions[index] = { outcome: "none", score: best?.score ?? null };
  });

  return activities.map((activity, index) => {
    const decision = decisions[index];
    if (decision.outcome === "suggest" && claimed.has(key(decision.candidate))) {
      return { activity, decision: { outcome: "none", score: decision.score } };
    }
    return { activity, decision };
  });
}
