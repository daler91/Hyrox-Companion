/**
 * Race Predictor orchestrator.
 *
 * Builds deterministic per-segment features (featureBuilder), then — when AI is
 * available and consented — asks the reasoning model to synthesize per-segment
 * estimates, a total finish time, and a short narrative. Falls back to the
 * deterministic baseline whenever AI is disabled, not consented, over budget,
 * or errors, so the endpoint always returns a usable prediction.
 *
 * Mirrors the structured-AI pattern in server/gemini/suggestionService.ts
 * (generateJsonText + zod safeParse + sanitize) and the gating order in
 * server/services/aiSuggestionService.ts.
 */
import { addDaysToISODate } from "@shared/dateUtils";
import { clamp } from "@shared/numeric";
import { deriveAgeGroupFromAge, type HyroxStation, RACE_SEGMENTS } from "@shared/raceSpec";
import type {
  RacePredictionAiUnavailableReason,
  RacePredictionConfidence,
  RacePredictionPercentile,
  RacePredictionResponse,
  RaceReadiness,
  RaceSegmentPrediction,
} from "@shared/schema";
import type { Logger } from "pino";
import { z } from "zod";

import { generateJsonText } from "../../ai/providers";
import { logger as defaultLogger } from "../../logger";
import { storage } from "../../storage";
import { getLocalDateStrSafe } from "../../timezone";
import { ampersandsToAnd, formatZodIssues } from "../../utils/sanitize";
import { resolveAiBlocker } from "../aiGate";
import { calculateTrainingLoad, type TrainingLoadSet } from "../trainingLoadService";
import {
  buildRacePredictionFeatures,
  MAX_PERSONAL_FRACTION,
  MIN_PERSONAL_FRACTION,
  type RacePredictionFeatures,
} from "./featureBuilder";
import { computeRanking } from "./ranking";

type RacePredictionLogger = Pick<Logger, "warn" | "error">;

type StoredGender = RacePredictionResponse["gender"];

const RACE_PREDICTOR_SYSTEM_PROMPT = `You are an elite HYROX coach. Estimate an athlete's finish time for a full HYROX race: 8 x 1 km runs interleaved with 8 functional stations in a fixed order (16 segments total), plus the inevitable transition ("roxzone") time between segments.

You are given, as JSON, the athlete's division, gender, and per-segment data derived from their logged training. For each of the 16 race segments you get a deterministic baseline split, a floorSeconds (the fastest physically-plausible split for that segment), and, where available, their logged best/median split seconds, sample size, recency (days since last trained), and — for stations — the heaviest load they timed vs the division-standard load (loadRatio = heaviest / standard, in the athlete's weight unit). Logged split seconds are already normalized to the full race-station distance/reps and, set by set, to the division-standard load, so treat them as full-station efforts at race load.

Rules:
- Anchor each estimate on the athlete's logged median where sampleSize > 0; trust it more as sampleSize grows.
- Do not scale a station for load again: its splits already allow for the weight each one was done at. loadRatio says how race-like the training was; when even the heaviest load is well under standard, lower that segment's confidence.
- When a run segment has splitsFrom "other runs", the athlete has no timed 1 km efforts: its logged splits are estimated from the pace of their easy, tempo, interval and synced runs. Use them, but give those segments at most medium confidence.
- Model compromised running: race runs are slower than fresh 1 km efforts because they are run under fatigue between stations, and later runs degrade more.
- Where sampleSize = 0, lean on the provided deterministic baseline, which already reflects this cohort's real per-run-leg fatigue curve (later runs are slower) and median station splits.
- Keep each estimate close to the segment's deterministicBaselineSeconds — a refinement, not a rewrite. Only go much faster than it when the athlete's own logged data clearly justifies it.
- floorSeconds is an EXTREME world-class limit, not a target: never output below it, and do not approach it unless logged data proves that athlete is near-elite on that segment.
- transitionTotalSeconds is the real median total "roxzone" (transition) time for this athlete's cohort. Your totalFinishSeconds must equal the sum of your 16 segment estimates PLUS a transition allowance close to transitionTotalSeconds (stay within roughly ±50% of it), and never less than the segment sum.
- trainingReadiness reflects the athlete's CURRENT training form (TSB / Training Stress Balance: positive = rested/fresh, negative = fatigued; status is a coarse band). Do NOT change any segment estimate or the finish time based on it — the estimate already assumes a rested race day. Use it ONLY to add one short readiness/taper sentence to the narrative (fresh/peaked → keep sharp, avoid over-tapering; fatigued/very_fatigued → recommend recovery and a taper before race day). If status is "insufficient_data", omit readiness commentary.

Return ONLY a JSON object (no prose, no markdown fences) with exactly these fields:
{
  "segments": [ { "index": <1-16>, "estimatedSeconds": <number>, "confidence": "low"|"medium"|"high", "basis": "logged"|"benchmark"|"blended" }, ... one object per index 1..16 ],
  "totalFinishSeconds": <number>,
  "overallConfidence": "low"|"medium"|"high",
  "narrative": "<2-4 plain sentences, athlete-facing, no markdown headings>"
}`;

const aiSegmentSchema = z.object({
  index: z.number().int().min(1).max(RACE_SEGMENTS.length),
  estimatedSeconds: z.number().positive().max(3600),
  confidence: z.enum(["low", "medium", "high"]),
  basis: z.enum(["logged", "benchmark", "blended"]),
});

const racePredictionAiSchema = z.object({
  segments: z.array(aiSegmentSchema),
  totalFinishSeconds: z.number().positive().max(20_000),
  overallConfidence: z.enum(["low", "medium", "high"]),
  narrative: z.string().max(2000),
});

function normalizeStoredGender(gender: string | null | undefined): StoredGender {
  return gender === "male" || gender === "female" || gender === "prefer_not_to_say" ? gender : null;
}

// Lookback for the readiness load calc: long enough for the 28-day chronic EWMA
// to stabilise, short enough to keep the (cached) prediction cheap.
const READINESS_WINDOW_DAYS = 90;

/**
 * Acute EWMA below this is not a taper, it is an absence of training: there is no
 * form to read. Steady daily training converges acute to the daily UTSS itself
 * (tens of points), and even 2–3 sessions a week holds it well above this floor,
 * so the threshold only catches athletes who have effectively stopped.
 */
const MIN_ACUTE_UTSS_FOR_FORM = 5;

/**
 * Map current Training Stress Balance (Form) to a race-readiness band + taper
 * guidance. TSB is chronic − acute EWMA (positive = rested, negative = fatigued).
 * This annotates the prediction only — the finish-time estimate already assumes a
 * rested race day, so readiness never modifies the predicted time.
 *
 * `acuteLoad` (today's acute EWMA) is what distinguishes a taper from detraining;
 * omit it only where recent load genuinely isn't available.
 */
export function computeRaceReadiness(tsb: number | null, acuteLoad?: number | null): RaceReadiness {
  // A large positive TSB has two very different causes: a deliberate taper from a
  // high base, and simply not training. Both collapse acute load below chronic,
  // so TSB alone cannot tell "sharp" from "detrained" — and it used to call the
  // detrained athlete "peaked" (audit C3). Recent load is what separates them.
  if (tsb == null || (acuteLoad != null && acuteLoad < MIN_ACUTE_UTSS_FOR_FORM)) {
    return {
      // Null, not the computed figure: "insufficient_data" already means there is
      // no form to read, so surfacing a number invites the UI to render one.
      tsb: null,
      status: "insufficient_data",
      guidance:
        "Log a few more weeks of training so we can read your race-day form (TSB) and tailor a taper.",
    };
  }
  const rounded = Math.round(tsb);
  if (rounded >= 15) {
    return {
      tsb: rounded,
      status: "peaked",
      guidance:
        "You're well-rested and sharp — ideal for race day. Keep a few light race-pace touches and avoid over-tapering into staleness.",
    };
  }
  if (rounded >= 5) {
    return {
      tsb: rounded,
      status: "fresh",
      guidance:
        "Good race form. A short sharpening taper — easy volume with a few race-pace efforts — will keep you fresh.",
    };
  }
  if (rounded >= -10) {
    return {
      tsb: rounded,
      status: "neutral",
      guidance: "Balanced load and close to race-ready. Start a 7–10 day taper before your event to peak.",
    };
  }
  if (rounded >= -25) {
    return {
      tsb: rounded,
      status: "fatigued",
      guidance:
        "You're carrying training fatigue — productive now, but not race-ready. Plan a taper so you arrive fresh.",
    };
  }
  return {
    tsb: rounded,
    status: "very_fatigued",
    guidance:
      "High fatigue load. Prioritise recovery and a deliberate taper before racing — current form would blunt your finish.",
  };
}

/**
 * Compute the athlete's current race readiness from their recent training load.
 * Resilient: any failure (or no history) yields the insufficient-data readiness
 * rather than breaking the prediction.
 */
async function loadRaceReadiness(
  userId: string,
  user: { weightUnit?: string | null; age?: number | null; gender?: string | null; restingHr?: number | null; maxHr?: number | null; ftp?: number | null; bodyweightKg?: number | null; userTimezone?: string | null; distanceUnit?: string | null } | undefined,
  sets: readonly TrainingLoadSet[],
  log: RacePredictionLogger,
): Promise<RaceReadiness> {
  try {
    // Race-day form is a question about the athlete's calendar, so anchor the
    // readiness window on their local date rather than the server's UTC day.
    const today = getLocalDateStrSafe(new Date(), user?.userTimezone);
    const from = addDaysToISODate(today, -READINESS_WINDOW_DAYS);
    const [workoutLogs, loadTags] = await Promise.all([
      // Training sessions only, like the sets above and the Training
      // Overview's load, so a synced walk cannot move Form here and not there
      // (C35, CODEBASE_ANALYSIS_2026-10-03).
      storage.analytics.getWorkoutLogsByDateRange(userId, from, today, { onlyTraining: true }),
      storage.analytics.getExerciseLoadTags(),
    ]);
    const { overview } = calculateTrainingLoad(workoutLogs, sets, loadTags, {
      currentDate: today,
      weightUnit: user?.weightUnit ?? "kg",
      distanceUnit: user?.distanceUnit ?? "km",
      athlete: {
        age: user?.age ?? null,
        gender: user?.gender ?? null,
        restingHr: user?.restingHr ?? null,
        // Scales unweighted-rep tonnage with the body being moved (audit M2).
        bodyweightKg: user?.bodyweightKg ?? null,
        maxHr: user?.maxHr ?? null,
        ftp: user?.ftp ?? null,
      },
    });
    return computeRaceReadiness(overview.tsb, overview.acuteAvg);
  } catch {
    // Readiness is a non-critical annotation, so any failure falls back to
    // "insufficient data". We log a static message with no variables — Bearer
    // flags logged objects/identifiers in new code as potential info leakage.
    log.warn("[race-predictor] readiness computation failed; omitting Form guidance");
    return computeRaceReadiness(null);
  }
}

/** Confidence for a single deterministic segment, from its logged sample size. A
 *  split read from other kinds of run is one step less certain than a timed one. */
function deterministicSegmentConfidence(
  sampleSize: number,
  inferred: boolean,
): RacePredictionConfidence {
  if (sampleSize >= 3) return inferred ? "medium" : "high";
  if (sampleSize >= 1) return inferred ? "low" : "medium";
  return "low";
}

/** Overall confidence for the deterministic baseline, from data coverage. */
function deterministicOverallConfidence({
  dataCompleteness: completeness,
  runsInferred,
}: RacePredictionFeatures): RacePredictionConfidence {
  if (completeness.stationsWithData >= 7 && completeness.hasRunData && !runsInferred) return "high";
  if (completeness.stationsWithData >= 4) return "medium";
  return "low";
}

/** Human label for the ranking cohort, e.g. "Open Men 40-44" / "Open Women (all ages)". */
function cohortLabel(
  division: RacePredictionFeatures["division"],
  gender: "male" | "female",
  ageGroup: string | null,
): string {
  const div = division === "pro" ? "Pro" : "Open";
  const g = gender === "male" ? "Men" : "Women";
  return ageGroup ? `${div} ${g} ${ageGroup}` : `${div} ${g} (all ages)`;
}

/** Percentile rank of a finish time vs the athlete's real-field cohort, or null
 *  when gender is withheld (no gendered field) or the cohort is missing. */
function buildPercentile(
  features: RacePredictionFeatures,
  totalFinishSeconds: number,
): RacePredictionPercentile | null {
  if (!features.resolvedGender) return null;
  const ranking = computeRanking(
    features.division,
    features.resolvedGender,
    features.resolvedAgeGroup,
    totalFinishSeconds,
  );
  if (!ranking) return null;
  return {
    fasterThanPct: ranking.fasterThanPct,
    cohortLabel: cohortLabel(features.division, features.resolvedGender, ranking.ageGroup),
    cohortSize: ranking.cohortSize,
    basis: ranking.basis,
  };
}

function buildFeaturePromptPayload(features: RacePredictionFeatures, readiness: RaceReadiness): unknown {
  return {
    division: features.division,
    gender: features.resolvedGender ?? "unspecified",
    genderAssumed: features.genderAssumed,
    ageGroup: features.resolvedAgeGroup ?? "all",
    weightUnit: features.weightUnit,
    transitionTotalSeconds: features.transitionSeconds,
    deterministicBaselineFinishSeconds: features.deterministicFinishSeconds,
    // Current training form (Form / TSB). Narrative-only: never used to change
    // the finish-time estimate (see system prompt rule).
    trainingReadiness: { tsb: readiness.tsb, status: readiness.status },
    segments: RACE_SEGMENTS.map((segment, i) => {
      const baseline = features.baselineSegments[i];
      const base = {
        index: segment.index,
        label: segment.label,
        kind: segment.kind,
        deterministicBaselineSeconds: baseline.estimatedSeconds,
        baselineBasis: baseline.basis,
        floorSeconds: baseline.floorSeconds,
      };
      if (segment.kind === "run") {
        const f = features.runFeature;
        return {
          ...base,
          ...(features.runsInferred ? { splitsFrom: "other runs" } : {}),
          loggedBestSeconds: f.bestSeconds,
          loggedMedianSeconds: f.medianSeconds,
          sampleSize: f.sampleSize,
          lastTrainedDaysAgo: f.lastTrainedDaysAgo,
        };
      }
      const f = features.stationFeatures[segment.exerciseName as HyroxStation];
      return {
        ...base,
        loggedBestSeconds: f.bestSeconds,
        loggedMedianSeconds: f.medianSeconds,
        sampleSize: f.sampleSize,
        lastTrainedDaysAgo: f.lastTrainedDaysAgo,
        loggedLoad: f.loggedLoadUserUnit,
        standardLoad: f.standardLoadUserUnit,
        loadRatio: f.loadRatio == null ? null : Number(f.loadRatio.toFixed(2)),
      };
    }),
  };
}

function buildDeterministicResponse(
  features: RacePredictionFeatures,
  storedGender: StoredGender,
  reason: RacePredictionAiUnavailableReason | null,
  readiness: RaceReadiness,
): RacePredictionResponse {
  const segments: RaceSegmentPrediction[] = features.baselineSegments.map((s) => ({
    index: s.index,
    kind: s.kind,
    exerciseName: s.exerciseName,
    label: s.label,
    estimatedSeconds: s.estimatedSeconds,
    basis: s.basis,
    confidence: deterministicSegmentConfidence(
      s.sampleSize,
      s.kind === "run" && features.runsInferred,
    ),
    sampleSize: s.sampleSize,
  }));

  return {
    totalFinishSeconds: features.deterministicFinishSeconds,
    segments,
    transitionSeconds: features.transitionSeconds,
    aiUsed: false,
    aiUnavailableReason: reason,
    overallConfidence: deterministicOverallConfidence(features),
    narrative: null,
    division: features.division,
    gender: storedGender,
    genderAssumed: features.genderAssumed,
    ageGroup: features.resolvedAgeGroup,
    ageGroupAssumed: features.ageGroupAssumed,
    percentile: buildPercentile(features, features.deterministicFinishSeconds),
    raceReadiness: readiness,
    dataCompleteness: features.dataCompleteness,
    generatedAt: new Date().toISOString(),
  };
}

function buildAiResponse(
  features: RacePredictionFeatures,
  storedGender: StoredGender,
  ai: z.infer<typeof racePredictionAiSchema>,
  readiness: RaceReadiness,
): RacePredictionResponse {
  // ⚡ Bolt Optimization: Replaced new Map(array.map(...)) with a loop to prevent intermediate array allocations.
  const aiByIndex = new Map<number, typeof ai.segments[0]>();
  for (const s of ai.segments) aiByIndex.set(s.index, s);

  let segmentSum = 0;
  const segments: RaceSegmentPrediction[] = features.baselineSegments.map((baseline) => {
    const aiSegment = aiByIndex.get(baseline.index);
    // Bound the model to the SAME field-anchored band as the deterministic
    // baseline: within [0.8, 1.5] × the cohort median for this segment (never
    // below the world-class floor, never above a sane ceiling). A model slip
    // therefore can't surface an implausible split (e.g. 2:30 wall balls) or
    // break consistency with the benchmark-based segments.
    const lower = Math.max(
      baseline.floorSeconds,
      Math.round(MIN_PERSONAL_FRACTION * baseline.benchmarkSeconds),
    );
    const upper = Math.min(3600, Math.round(MAX_PERSONAL_FRACTION * baseline.benchmarkSeconds));
    const estimatedSeconds = aiSegment
      ? clamp(Math.round(aiSegment.estimatedSeconds), lower, upper)
      : baseline.estimatedSeconds;
    segmentSum += estimatedSeconds;
    return {
      index: baseline.index,
      kind: baseline.kind,
      exerciseName: baseline.exerciseName,
      label: baseline.label,
      estimatedSeconds,
      // The model may blend logged data with benchmarks; fall back to the
      // deterministic basis when it didn't return this segment.
      basis: aiSegment ? aiSegment.basis : baseline.basis,
      confidence: aiSegment ? aiSegment.confidence : "low",
      sampleSize: baseline.sampleSize,
    };
  });

  // Anchor the headline on the cohort's real transition budget: the model may
  // add between 0.5× and 1.5× the data-derived transition total on top of its
  // 16-segment sum, but never less than the sum itself.
  const transition = features.transitionSeconds;
  const totalFinishSeconds = clamp(
    Math.round(ai.totalFinishSeconds),
    segmentSum + Math.round(0.5 * transition),
    segmentSum + Math.round(1.5 * transition),
  );

  return {
    totalFinishSeconds,
    segments,
    // The transition portion implied by THIS headline, so the breakdown
    // (16 splits + transition) always reconciles to the total.
    transitionSeconds: totalFinishSeconds - segmentSum,
    aiUsed: true,
    aiUnavailableReason: null,
    overallConfidence: ai.overallConfidence,
    // Plain text rendered as markdown on the client (rehypeSanitize). Match the
    // repo convention of swapping "&" → "and" to avoid stray HTML entities.
    narrative: ampersandsToAnd(ai.narrative).trim().slice(0, 1200),
    division: features.division,
    gender: storedGender,
    genderAssumed: features.genderAssumed,
    ageGroup: features.resolvedAgeGroup,
    ageGroupAssumed: features.ageGroupAssumed,
    percentile: buildPercentile(features, totalFinishSeconds),
    raceReadiness: readiness,
    dataCompleteness: features.dataCompleteness,
    generatedAt: new Date().toISOString(),
  };
}

/**
 * The shared AI gate (resolveAiBlocker) on the user already loaded with the
 * sets. Only its budget lookup can throw.
 */
async function resolveRacePredictionBlocker(
  user: { aiCoachEnabled?: boolean | null } | undefined,
  userId: string,
  log: RacePredictionLogger,
): Promise<RacePredictionAiUnavailableReason | null> {
  try {
    return await resolveAiBlocker(userId, () => Promise.resolve(user));
  } catch (err) {
    // A budget that can't be confirmed is not spent: the athlete gets the
    // deterministic prediction, flagged as an AI error, as when the provider
    // fails. It used to log the failure and make the call.
    // err is the budget-lookup failure and userId the internal id used for
    // correlation, as at the other budget-check call sites; no training data.
    // bearer:disable javascript_lang_logger_leak
    log.warn({ err, userId }, "[race-predictor] AI budget check failed; returning the deterministic prediction");
    return "ai_error";
  }
}

/**
 * Generate a HYROX finish-time prediction for the athlete. Always resolves to a
 * full response (AI-enhanced when available, deterministic otherwise).
 */
export async function generateRacePrediction(
  userId: string,
  log: RacePredictionLogger = defaultLogger,
): Promise<RacePredictionResponse> {
  const [user, sets] = await Promise.all([
    storage.users.getUser(userId),
    storage.analytics.getAllExerciseSetsWithDates(userId, undefined, undefined, { onlyTraining: true }),
  ]);

  const storedGender = normalizeStoredGender(user?.gender);
  const features = buildRacePredictionFeatures(sets ?? [], {
    division: user?.division ?? null,
    gender: storedGender,
    weightUnit: user?.weightUnit ?? "kg",
    distanceUnit: user?.distanceUnit ?? "km",
    // Age group drives the cohort benchmarks/ranking; prefer the general age
    // field (set for all athletes), fall back to MAF age, else null → the
    // all-ages division×gender cohort (review W17).
    ageGroup: deriveAgeGroupFromAge(user?.age ?? user?.mafAge ?? null),
  });

  // Current race-day form (TSB) → readiness band + taper guidance. Computed for
  // both the AI and deterministic paths so taper guidance never depends on AI.
  const readiness = await loadRaceReadiness(userId, user, sets ?? [], log);

  const blocker = await resolveRacePredictionBlocker(user, userId, log);
  if (blocker) {
    return buildDeterministicResponse(features, storedGender, blocker, readiness);
  }

  try {
    const response = await generateJsonText({
      systemInstruction: RACE_PREDICTOR_SYSTEM_PROMPT,
      messages: [{ role: "user", content: JSON.stringify(buildFeaturePromptPayload(features, readiness)) }],
      modelRole: "reasoning",
      label: "race-predictor",
      feature: "race-predictor",
      userId,
      timeoutMs: 90_000,
    });

    let raw: unknown;
    try {
      raw = JSON.parse(response.text || "{}");
    } catch (parseErr) {
      log.warn(
        { err: parseErr },
        "[race-predictor] AI JSON.parse failed; using deterministic baseline",
      );
      return buildDeterministicResponse(features, storedGender, "ai_error", readiness);
    }

    const parsed = racePredictionAiSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn(
        { issues: formatZodIssues(parsed.error.issues) },
        "[race-predictor] AI output failed validation; using deterministic baseline",
      );
      return buildDeterministicResponse(features, storedGender, "ai_error", readiness);
    }

    return buildAiResponse(features, storedGender, parsed.data, readiness);
  } catch (err) {
    log.error(
      { err, userId },
      "[race-predictor] AI generation failed; using deterministic baseline",
    );
    return buildDeterministicResponse(features, storedGender, "ai_error", readiness);
  }
}
