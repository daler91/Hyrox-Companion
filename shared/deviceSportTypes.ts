/**
 * Whether a device activity's sport counts as TRAINING.
 *
 * Every activity a watch records becomes a `workout_logs` row — the interval
 * session, the commute, the dog walk, the yoga class. Counting all of them as
 * training is what made "Total Workouts", "Avg / Week", "Avg Duration" and the
 * streak describe something other than the athlete's training: a 20-minute walk
 * kept a streak alive and pulled the average session length down.
 *
 * The question this answers is narrow — "does this count as a session I did?" —
 * and deliberately NOT "did my body do work?". A walk's calories are real and
 * still reach the energy balance; its duration is real and still reaches the
 * training-load model. Only the bookkeeping surfaces filter on the answer.
 *
 * A DENY-LIST, not an allow-list. Sports we do not recognise count, because
 * silently dropping an athlete's activity because we had not heard of its name
 * is the worse failure — a new Strava sport type, or a Garmin key we have not
 * seen, should show up rather than vanish.
 *
 * The module also answers one narrower question about a sport, with the same
 * normalisation and the same deny-list rule: whether its average heart rate is
 * a fair guide to effort (`heartRateReflectsEffort`, for the RPE suggestion).
 *
 * Zero-import module so the mappers, the backfill and the client can all share
 * one answer.
 */

/**
 * Sports that are not Hyrox training, in both providers' spellings: Strava
 * sends PascalCase `sport_type` ("EBikeRide"), Garmin sends snake_case
 * `activityType.typeKey` ("e_bike_fitness"). Both normalise to lowercase
 * alphanumerics here so one list covers both.
 *
 * Hiking is deliberately ABSENT — three hours uphill is real aerobic work, and
 * an athlete who hikes as training should not have to re-tag every one. Walking
 * is present for the same reason in reverse: it is the activity that most often
 * arrives without being training at all.
 */
const NON_TRAINING_SPORTS: ReadonlySet<string> = new Set([
  "walk",
  "walking",
  "casualwalking",
  "speedwalking",
  "ebikeride",
  // Strava's e-MTB. Missing while its road twin and Garmin's e-MTB were here,
  // so e-MTB rides alone counted toward Total Workouts and the streak — C46
  // (CODEBASE_ANALYSIS_2026-10-03).
  "emountainbikeride",
  "ebikefitness",
  "ebikemountain",
  "yoga",
  "pilates",
  "meditation",
  "breathwork",
  "golf",
]);

/** Lowercase alphanumerics, so "E-Bike Ride", "EBikeRide" and "e_bike_ride" agree. */
function normalizeSportType(sportType: string): string {
  return sportType.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
}

/**
 * The `counts_as_training` value to stamp on a device import.
 *
 * An empty or unknown sport counts, per the deny-list rule above.
 */
export function countsAsTraining(sportType: string | null | undefined): boolean {
  if (!sportType) return true;
  return !NON_TRAINING_SPORTS.has(normalizeSportType(sportType));
}

/**
 * Sports where average heart rate says little about how hard a session felt,
 * in both providers' spellings (Strava "WeightTraining", Garmin
 * "strength_training"). Lifting is the case that matters: its effort is how
 * close each set came to failure, and a session spent mostly resting between
 * heavy sets averages a heart rate that reads like a walk. Yoga and Pilates
 * fail the same way, since the work is muscular rather than cardiac.
 */
const HEART_RATE_BLIND_SPORTS: ReadonlySet<string> = new Set([
  "weighttraining",
  "strengthtraining",
  "yoga",
  "pilates",
]);

/**
 * Whether a session's average heart rate is a fair guide to its effort, which
 * decides whether the review sheet offers a heart-rate RPE suggestion. A
 * deny-list for the same reason as `countsAsTraining`: an unknown sport still
 * gets the suggestion, and the athlete has to confirm it either way.
 */
export function heartRateReflectsEffort(sportType: string | null | undefined): boolean {
  if (!sportType) return true;
  return !HEART_RATE_BLIND_SPORTS.has(normalizeSportType(sportType));
}

/**
 * Running sports, in both providers' spellings. An ALLOW-list, unlike the two
 * above: session grading measures a recording against a run's pace and heart
 * rate, so a ride or a row linked to an "Easy run" day must not be graded as
 * one — the wrong answer here is a confident grade of the wrong sport.
 */
const RUNNING_SPORTS: ReadonlySet<string> = new Set([
  "run",
  "trailrun",
  "virtualrun",
  "running",
  "trailrunning",
  "treadmillrunning",
  "indoorrunning",
  "trackrunning",
  "streetrunning",
]);

/** Whether a device activity's sport is running (see RUNNING_SPORTS). */
export function isRunSportType(sportType: string | null | undefined): boolean {
  if (!sportType) return false;
  return RUNNING_SPORTS.has(normalizeSportType(sportType));
}

/**
 * Indoor runs whose speed comes from a footpod or the treadmill's own
 * estimate rather than GPS. Their pace is a weaker signal than their heart
 * rate, so grading leans on HR for them.
 */
const INDOOR_RUNNING_SPORTS: ReadonlySet<string> = new Set([
  "virtualrun",
  "treadmillrunning",
  "indoorrunning",
]);

export function isIndoorRunSportType(sportType: string | null | undefined): boolean {
  if (!sportType) return false;
  return INDOOR_RUNNING_SPORTS.has(normalizeSportType(sportType));
}

/**
 * Cycling sports, in both providers' spellings. Their cadence is pedal
 * revolutions per minute, where every other sport's is steps (or strokes) per
 * minute, and their power is the only one an FTP says anything about.
 */
const CYCLING_SPORTS: ReadonlySet<string> = new Set([
  "ride",
  "virtualride",
  "mountainbikeride",
  "gravelride",
  "ebikeride",
  "emountainbikeride",
  "handcycle",
  "velomobile",
  "cycling",
  "roadbiking",
  "mountainbiking",
  "gravelcycling",
  "indoorcycling",
  "virtualcycling",
  "cyclocross",
  "trackcycling",
  "bmx",
  "ebikefitness",
  "ebikemountain",
  "handcycling",
  "recumbentcycling",
]);

/** Whether a device activity's sport is cycling (see CYCLING_SPORTS). */
export function isCyclingSportType(sportType: string | null | undefined): boolean {
  if (!sportType) return false;
  return CYCLING_SPORTS.has(normalizeSportType(sportType));
}

/**
 * The unit `workout_logs.avg_cadence` holds for a session of this sport: pedal
 * "rpm" for a ride, "spm" for everything else (a run's cadence is stored as
 * full steps per minute from both providers; see `stravaCadenceToStored`).
 * Labelling every value "spm" showed a 90 rpm ride as "90 spm" — C9
 * (CODEBASE_ANALYSIS_2026-10-03). An unknown sport reads "spm".
 */
export function cadenceUnitFor(sportType: string | null | undefined): "spm" | "rpm" {
  return isCyclingSportType(sportType) ? "rpm" : "spm";
}
