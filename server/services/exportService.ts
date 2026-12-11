import type { GarminConnection, StravaConnection, StructureBlockInput } from "@shared/schema";
import {
  getStoredDistanceUnit,
  storedDistanceToDisplay,
  storedWeightToDisplay,
  type UnitPreferences,
} from "@shared/unitConversion";
import { formatMinutes, minutes } from "@shared/units";

import type { IStorage } from "../storage";

interface TimelineEntry {
  workoutLogId?: string | null;
  date?: string | null;
  type?: string | null;
  status?: string | null;
  focus?: string | null;
  mainWorkout?: string | null;
  accessory?: string | null;
  notes?: string | null;
  duration?: number | null;
  rpe?: number | null;
  exerciseSets?: StructureSetLike[] | null;
}

interface StructureSetLike {
  exerciseName: string;
  customLabel?: string | null;
  stepNumber?: number | null;
  blockId?: string | null;
  reps?: number | null;
  weight?: number | null;
  distance?: number | null;
  time?: number | null;
  weightUnit?: string | null;
  distanceUnit?: string | null;
}

/**
 * A set's weight and distance in the units the export labels them with (the
 * athlete's current preference), each read through the row's own unit stamp.
 * Printing the raw stored number showed a kg-to-lbs switcher's 140 kg set as
 * "140 lbs" (D41 (CODEBASE_ANALYSIS_2026-10-03)). An unstamped legacy row
 * passes through unchanged, as on every other read path.
 */
function setValuesInExportUnits(
  set: Pick<StructureSetLike, "weight" | "distance" | "weightUnit" | "distanceUnit">,
  preferences: UnitPreferences,
): { weight: number | null | undefined; distance: number | null | undefined } {
  const { weight, distance } = set;
  return {
    weight: weight == null ? weight : storedWeightToDisplay(weight, set, preferences),
    distance: distance == null ? distance : storedDistanceToDisplay(distance, set, preferences),
  };
}

/** The units every set value in the export is labelled with. */
function exportUnitPreferences(user: UnitPreferences | null | undefined): {
  weightUnit: string;
  distanceUnit: string;
} {
  return { weightUnit: user?.weightUnit ?? "kg", distanceUnit: user?.distanceUnit ?? "km" };
}

function structuredSummary(
  sets: StructureSetLike[] | null | undefined,
  preferences: UnitPreferences,
): string | null {
  if (sets == null || sets.length === 0) return null;
  const byBlock = new Map<string, StructureSetLike[]>();
  let legacySegment = 0;
  let previousLegacyName: string | null = null;
  for (const set of sets) {
    let key = set.blockId;
    if (key == null || key.length === 0) {
      const currentLegacyName = set.customLabel || set.exerciseName;
      const hasSameLegacyName = previousLegacyName === currentLegacyName;
      if (hasSameLegacyName === false) {
        legacySegment += 1;
        previousLegacyName = currentLegacyName;
      }
      key = `legacy-${legacySegment}-${currentLegacyName}`;
    } else {
      previousLegacyName = null;
    }
    const arr = byBlock.get(key) ?? [];
    arr.push(set);
    byBlock.set(key, arr);
  }
  const blocks: string[] = [];
  for (const blockSets of byBlock.values()) {
    blockSets.sort((a,b)=>(a.stepNumber ?? 0)-(b.stepNumber ?? 0));
    const parts = blockSets.map((s) => {
      const label = s.customLabel || s.exerciseName;
      const { weight, distance } = setValuesInExportUnits(s, preferences);
      const targetParts: string[] = [];
      if (s.reps == null) {
        // no-op
      } else {
        targetParts.push(`${s.reps} reps`);
      }
      if (weight == null) {
        // no-op
      } else {
        targetParts.push(`${weight}`);
      }
      if (distance == null) {
        // no-op
      } else {
        targetParts.push(`${distance}${getStoredDistanceUnit(preferences.distanceUnit)}`);
      }
      if (s.time == null) {
        // no-op
      } else {
        targetParts.push(formatMinutes(minutes(s.time)));
      }
      const targets = targetParts.join(" · ");
      if (targets.length === 0) return label;
      return `${label} (${targets})`;
    });
    blocks.push(parts.join(" -> "));
  }
  return blocks.join(" | ");
}

interface ExerciseSetRow {
  date: string;
  workoutLogId: string;
  exerciseName: string;
  customLabel?: string | null;
  category: string;
  setNumber: number;
  reps?: number | null;
  weight?: number | null;
  distance?: number | null;
  time?: number | null;
  notes?: string | null;
  weightUnit?: string | null;
  distanceUnit?: string | null;
}

function buildWorkoutLogTitles(timeline: TimelineEntry[]): Record<string, string> {
  const titles: Record<string, string> = {};
  for (const entry of timeline) {
    if (entry.workoutLogId) titles[entry.workoutLogId] = entry.focus || "";
  }
  return titles;
}

/**
 * Strip third-party OAuth tokens from the Strava connection before export.
 * Tokens stay encrypted at rest specifically so a backup or memory dump
 * doesn't leak them; shipping the decrypted values out through the GDPR
 * data-export endpoint would defeat that purpose. The user owns their
 * Strava account directly — we hold tokens as a proxy, not as primary data.
 */
function scrubStravaConnection(conn: StravaConnection): Omit<StravaConnection, "accessToken" | "refreshToken"> & { tokensRedacted: true } {
  // Pull the secrets out and discard them. Other tooling reads
  // `tokensRedacted: true` as the marker that this object was scrubbed.
  const { accessToken: _accessToken, refreshToken: _refreshToken, ...rest } = conn;
  return { ...rest, tokensRedacted: true };
}

interface ScrubbedGarminConnection {
  garminDisplayName: GarminConnection["garminDisplayName"];
  lastSyncedAt: GarminConnection["lastSyncedAt"];
  lastError: GarminConnection["lastError"];
  tokenExpiresAt: GarminConnection["tokenExpiresAt"];
  createdAt: GarminConnection["createdAt"];
  credentialsRedacted: true;
}

/**
 * Strip the encrypted email/password and OAuth1/OAuth2 token blobs from the
 * Garmin connection before export. The user supplied these credentials
 * directly, so we have them on record — but exporting the ciphertext serves
 * no portability purpose (the key is not exported, by design) and is risky
 * if the export file is later mishandled.
 */
function scrubGarminConnection(conn: GarminConnection): ScrubbedGarminConnection {
  return {
    garminDisplayName: conn.garminDisplayName,
    lastSyncedAt: conn.lastSyncedAt,
    lastError: conn.lastError,
    tokenExpiresAt: conn.tokenExpiresAt,
    createdAt: conn.createdAt,
    credentialsRedacted: true,
  };
}

interface ScrubbedPushSubscription {
  endpoint: string;
}

/**
 * Keep only the user-facing endpoint URL of each push subscription. The
 * `p256dh` / `auth` keys are message-encryption secrets a malicious party
 * could use to push notifications to the user; they're not data the user
 * needs back, so we never include them in the export.
 */
function scrubPushSubscription(sub: { endpoint: string }): ScrubbedPushSubscription {
  return { endpoint: sub.endpoint };
}

/** Attach each plan's days, every one of them, with each day's workout structure. */
function attachPlanDays<P extends { id: string }, D extends { id: string; planId: string }>(
  plans: P[],
  days: D[],
  structures: Map<string, StructureBlockInput[]>,
) {
  const daysByPlan = new Map<string, (D & { structure: StructureBlockInput[] })[]>();
  for (const day of days) {
    const group = daysByPlan.get(day.planId) ?? [];
    group.push({ ...day, structure: structures.get(day.id) ?? [] });
    daysByPlan.set(day.planId, group);
  }
  return plans.map((plan) => ({ ...plan, days: daysByPlan.get(plan.id) ?? [] }));
}

export async function generateJSON(userId: string, storage: IStorage) {
  // Fetch everything in parallel — independent queries against tables the
  // user owns. Each helper is already scoped to userId on its own. Which
  // section carries each user-owned table is pinned by the closed-world sweep
  // in exportService.test.ts (P7, CODEBASE_ANALYSIS_2026-10-03).
  const [
    user,
    timeline,
    plans,
    planDays,
    allExerciseSets,
    chatMessages,
    coachingMaterials,
    customExercises,
    timelineAnnotations,
    athleteFacts,
    stravaConn,
    garminConn,
    pushSubs,
    deviceTokens,
    aiUsageLogs,
    nutrition,
    userKeyed,
  ] = await Promise.all([
    storage.users.getUser(userId),
    storage.timeline.getTimeline(userId),
    storage.plans.listTrainingPlans(userId),
    storage.dataExport.listPlanDaysWithSets(userId),
    storage.dataExport.listLoggedExerciseSets(userId),
    storage.users.getAllChatMessagesForExport(userId),
    storage.coaching.listCoachingMaterials(userId),
    storage.users.getCustomExercises(userId),
    storage.timelineAnnotations.list(userId),
    storage.athleteFacts.list(userId),
    storage.users.getStravaConnection(userId),
    storage.users.getGarminConnection(userId),
    storage.push.getSubscriptionsForUser(userId),
    storage.push.listDeviceTokensForExport(userId),
    storage.aiUsage.listForUser(userId),
    storage.dataExport.listNutrition(userId),
    storage.dataExport.listUserKeyedRows(userId),
  ]);
  // Needs the day ids, so it cannot join the wave above.
  const planDayStructures = await storage.workouts.getWorkoutStructuresByPlanDays(planDays.map((day) => day.id));

  const workoutLogTitles = buildWorkoutLogTitles(timeline);
  const unitPreferences = exportUnitPreferences(user);

  const exerciseSetRows = allExerciseSets.map((s: ExerciseSetRow) => ({
    date: s.date,
    workoutTitle: workoutLogTitles[s.workoutLogId] || "",
    exerciseName: s.exerciseName,
    customLabel: s.customLabel,
    category: s.category,
    setNumber: s.setNumber,
    reps: s.reps,
    ...setValuesInExportUnits(s, unitPreferences),
    time: s.time,
    notes: s.notes,
  }));

  return {
    // Bump if a future change rearranges or renames top-level keys so
    // downstream consumers (the user, GDPR portability tooling) can detect
    // which schema they're reading.
    exportFormatVersion: 1 as const,
    exportedAt: new Date().toISOString(),
    profile: user ?? null,
    // W26 — make the unit context of the exported values explicit (never SI;
    // see the unit-storage sentinel in shared/unitConversion.ts). `exerciseSets`
    // is converted into these units through each row's stamp (D41); `timeline`
    // and `plans` carry the raw stored rows with their own per-row stamps.
    unitPreferences,
    timeline,
    // Each plan with ALL its days: the timeline above shows only scheduled days
    // inside a plan's lifetime, so a never-scheduled import was missing.
    plans: attachPlanDays(plans, planDays, planDayStructures),
    exerciseSets: exerciseSetRows,
    chatMessages,
    coachingMaterials,
    customExercises,
    timelineAnnotations,
    // The athlete card, retired facts included: all of it is the athlete's own words.
    athleteFacts,
    connections: {
      strava: stravaConn ? scrubStravaConnection(stravaConn) : null,
      garmin: garminConn ? scrubGarminConnection(garminConn) : null,
    },
    pushSubscriptions: pushSubs.map(scrubPushSubscription),
    // Native app installs registered for push: platform, token, the build
    // that registered it and when. The token identifies the install the way a
    // browser subscription's endpoint does, so it is the athlete's to see.
    deviceTokens,
    aiUsageLogs,
    nutrition,
    weeklyReviews: userKeyed.weeklyReviews,
    // Heart-rate/pace series per session (health data).
    workoutStreams: userKeyed.workoutStreams,
    planDayMoves: userKeyed.planDayMoves,
    planAdjustmentProposals: userKeyed.planAdjustmentProposals,
    consents: userKeyed.consents,
    trainingStyleHistory: userKeyed.trainingStyleHistory,
    analyticsResults: userKeyed.analyticsResults,
    maf: userKeyed.maf,
    // Deleted records still held until their recycle-bin expiry.
    recycleBin: userKeyed.recycleBin,
  };
}

const CSV_FORMULA_CHARACTERS = /^[+\-=@|\t\r]/;
// 🛡️ Sentinel: `\r` must force quoting too. Excel, LibreOffice and Sheets treat
// a bare CR as a row break, so an unquoted `ok\r=cmd|'/C calc'!A0` split into a
// new row whose first cell is a live formula — CSV_FORMULA_CHARACTERS only
// inspects the start of the whole value, never the start of that second line.
const CSV_QUOTABLE_CHARACTERS = /[,\r\n"]/;

function escapeCsv(val: string | null | undefined): string {
  if (val == null) return "";
  const rawStr = String(val);

  // CSV Injection protection: prepend a single quote if the value starts with a character
  // that could be interpreted as a formula in spreadsheet software (=, +, -, @, |).
  const formulaProtected = CSV_FORMULA_CHARACTERS.test(rawStr) ? `'${rawStr}` : rawStr;

  const escaped = formulaProtected.replaceAll('"', '""');
  // If the value contains characters that require quoting (comma, newline, or double quote), wrap it in quotes.
  return CSV_QUOTABLE_CHARACTERS.test(escaped) ? `"${escaped}"` : escaped;
}

function generateTimelineCsvRows(timeline: TimelineEntry[], preferences: UnitPreferences): string[] {
  const rows: string[] = [];
  for (const entry of timeline) {
    rows.push([
      escapeCsv(entry.date),
      escapeCsv(entry.type),
      escapeCsv(entry.status),
      escapeCsv(entry.focus),
      escapeCsv(structuredSummary(entry.exerciseSets, preferences) ?? entry.mainWorkout),
      escapeCsv(entry.accessory),
      escapeCsv(entry.notes),
      entry.duration == null ? "" : String(entry.duration),
      entry.rpe == null ? "" : String(entry.rpe),
    ].join(","));
  }
  return rows;
}

function generateExerciseSetsCsvRows(
  allExerciseSets: ExerciseSetRow[],
  workoutLogTitles: Record<string, string>,
  preferences: UnitPreferences,
): string[] {
  const rows: string[] = [];
  for (const s of allExerciseSets) {
    const { weight, distance } = setValuesInExportUnits(s, preferences);
    rows.push([
      escapeCsv(s.date),
      escapeCsv(workoutLogTitles[s.workoutLogId] || ""),
      escapeCsv(s.customLabel || s.exerciseName),
      escapeCsv(s.category),
      String(s.setNumber),
      s.reps == null ? "" : String(s.reps),
      weight == null ? "" : String(weight),
      distance == null ? "" : String(distance),
      s.time == null ? "" : String(s.time),
      escapeCsv(s.notes),
    ].join(","));
  }
  return rows;
}

export async function generateCSV(userId: string, storage: IStorage): Promise<string> {
  const [user, timeline, allExerciseSets] = await Promise.all([
    storage.users.getUser(userId),
    storage.timeline.getTimeline(userId),
    storage.analytics.getAllExerciseSetsWithDates(userId),
  ]);

  const unitPreferences = exportUnitPreferences(user);
  const csvRows = ["Date,Type,Status,Focus,Main Workout,Accessory,Notes,Duration,RPE"];
  csvRows.push(...generateTimelineCsvRows(timeline, unitPreferences));

  if (allExerciseSets.length > 0) {
    const workoutLogTitles = buildWorkoutLogTitles(timeline);
    // W26 — label the Weight column with the user's stored unit so the spreadsheet
    // export is self-describing. Distance needs the same treatment: it is stored
    // in the athlete's OWN unit, so a miles athlete's feet were exported under a
    // "(m)" header (audit H16). The comment here used to assert metres outright.
    // Each row's value is converted into these labelled units (D41).
    const { weightUnit } = unitPreferences;
    const distanceLabel = getStoredDistanceUnit(unitPreferences.distanceUnit);
    csvRows.push(
      "",
      "--- EXERCISE SETS (Per-Set Data) ---",
      `Date,Workout,Exercise,Category,Set #,Reps,Weight (${weightUnit}),Distance (${distanceLabel}),Time (min),Notes`,
      ...generateExerciseSetsCsvRows(allExerciseSets, workoutLogTitles, unitPreferences)
    );
  }

  return csvRows.join("\n");
}
