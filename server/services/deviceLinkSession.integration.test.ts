import {
  type ExerciseSet,
  exerciseSets,
  planDays,
  recycleBinItems,
  type StravaActivitySummary,
  trainingPlans,
  users,
  workoutLogs,
  workoutStructureBlocks,
  workoutStructureSteps,
} from "@shared/schema";
import { minutes } from "@shared/units";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { db } from "../db";
import { seedExerciseSet, seedUser } from "../storage/__tests__/integrationDb";
import {
  linkStandaloneDeviceLog,
  stravaSnapshot,
  unlinkDeviceActivity,
} from "./deviceActivityLink";
import { deviceActivitySetRow } from "./deviceActivitySets";
import { updatePlanDayStatus } from "./planService";
import { mapStravaActivityToWorkout } from "./stravaMapper";
import { assignWorkoutPlanDay } from "./workoutService";

/**
 * Linking a recording, and reopening its day, against the real schema: neither
 * may cost the athlete what they typed or what the watch measured.
 *
 *  - Linking an import deletes its row. The sets typed into it went too, and
 *    on a plan day the prescription was recorded as performed instead.
 *  - Reopening a day folded its newest log into the prescription and deleted
 *    it, a Garmin or Health Connect recording included.
 *
 * Cleans up only its own athlete rather than resetting the whole database.
 */

const ATHLETE = "link-session-athlete";
const DAY_DATE = "2026-06-01";

const WEIGHTS: StravaActivitySummary = {
  id: 782001,
  name: "Lunch Weights",
  type: "WeightTraining",
  sport_type: "WeightTraining",
  start_date: `${DAY_DATE}T11:00:00Z`,
  start_date_local: `${DAY_DATE}T12:00:00Z`,
  distance: 0,
  moving_time: 50 * 60,
  elapsed_time: 55 * 60,
  total_elevation_gain: 0,
  average_speed: 0,
  max_speed: 0,
};

const RUN: StravaActivitySummary = {
  ...WEIGHTS,
  id: 782002,
  name: "Morning Run",
  type: "Run",
  sport_type: "Run",
  distance: 6123,
  moving_time: 31 * 60,
  elapsed_time: 32 * 60,
  average_speed: 3.3,
  max_speed: 4.1,
};

async function removeAthlete(): Promise<void> {
  await db.delete(recycleBinItems).where(eq(recycleBinItems.userId, ATHLETE));
  // Sets, structure and days go with their log or plan, by cascade.
  await db.delete(workoutLogs).where(eq(workoutLogs.userId, ATHLETE));
  await db.delete(trainingPlans).where(eq(trainingPlans.userId, ATHLETE));
  await db.delete(users).where(eq(users.id, ATHLETE));
}

/** A plan day prescribing one `reps` x `weight` squat set per entry, sort orders 0, 1, ... */
async function squatDay(reps: readonly number[] = [5, 5, 5]) {
  const [plan] = await db
    .insert(trainingPlans)
    .values({ userId: ATHLETE, name: "Build", totalWeeks: 4, startDate: DAY_DATE })
    .returning();
  const [day] = await db
    .insert(planDays)
    .values({
      planId: plan.id,
      weekNumber: 1,
      dayName: "monday",
      focus: "Strength",
      mainWorkout: "Back squat 3x5 @ 100kg",
      notes: "Brace hard",
      scheduledDate: DAY_DATE,
      status: "planned",
    })
    .returning();
  await Promise.all(
    reps.map((count, index) =>
      seedExerciseSet({
        planDayId: day.id,
        exerciseName: "back_squat",
        category: "strength",
        setNumber: index + 1,
        reps: count,
        weight: 100,
        sortOrder: index,
      }),
    ),
  );
  return day;
}

/** `raw` as the sync imports it when nothing matches: the mapper's row and its synthesised set, if it has one. */
async function standaloneImport(raw: StravaActivitySummary) {
  const [imported] = await db
    .insert(workoutLogs)
    .values({
      ...mapStravaActivityToWorkout(raw, ATHLETE, "km"),
      deviceActivity: stravaSnapshot(raw, []),
    })
    .returning();
  const set = deviceActivitySetRow(imported, { distanceUnit: "km" });
  if (set) await db.insert(exerciseSets).values(set);
  return imported;
}

function typedSet(
  logId: string,
  exerciseName: string,
  setNumber: number,
  reps: number,
  weight: number,
) {
  return seedExerciseSet({
    workoutLogId: logId,
    exerciseName,
    category: "strength",
    setNumber,
    reps,
    weight,
    sortOrder: setNumber,
  });
}

/** A "Weight Training" import the athlete titled, described and typed 2x3 deadlifts into. */
async function typedWeightsImport() {
  const imported = await standaloneImport(WEIGHTS);
  await db
    .update(workoutLogs)
    .set({ focus: "Heavy pulls", prescribedMainWorkout: "Deadlift 2x3 @ 140", rpe: 9 })
    .where(eq(workoutLogs.id, imported.id));
  await typedSet(imported.id, "deadlift", 1, 3, 140);
  await typedSet(imported.id, "deadlift", 2, 3, 140);
  return imported;
}

/** A structure block with one step, on the log. */
async function typedBlock(logId: string) {
  const [block] = await db
    .insert(workoutStructureBlocks)
    .values({ workoutLogId: logId, sectionType: "main", formatType: "amrap" })
    .returning();
  await db
    .insert(workoutStructureSteps)
    .values({ blockId: block.id, stepNumber: 1, stepType: "work", exerciseName: "burpees" });
  return block;
}

async function setsOf(owner: { workoutLogId: string } | { planDayId: string }) {
  const rows = await db
    .select()
    .from(exerciseSets)
    .where(
      "workoutLogId" in owner
        ? eq(exerciseSets.workoutLogId, owner.workoutLogId)
        : eq(exerciseSets.planDayId, owner.planDayId),
    )
    .orderBy(asc(exerciseSets.sortOrder));
  return rows.map((set) => `${set.exerciseName} #${set.setNumber} ${set.reps}x${set.weight}`);
}

async function runsOf(logId: string) {
  const rows = await db
    .select({ distance: exerciseSets.distance, reps: exerciseSets.reps })
    .from(exerciseSets)
    .where(eq(exerciseSets.workoutLogId, logId))
    .orderBy(asc(exerciseSets.sortOrder));
  return rows.map((set) => set.distance ?? `${set.reps} reps`);
}

async function blocksOf(logId: string) {
  return await db
    .select({ id: workoutStructureBlocks.id, exerciseName: workoutStructureSteps.exerciseName })
    .from(workoutStructureBlocks)
    .innerJoin(workoutStructureSteps, eq(workoutStructureSteps.blockId, workoutStructureBlocks.id))
    .where(eq(workoutStructureBlocks.workoutLogId, logId));
}

async function logRow(logId: string) {
  const [row] = await db.select().from(workoutLogs).where(eq(workoutLogs.id, logId));
  return row;
}

async function dayRow(dayId: string) {
  const [row] = await db.select().from(planDays).where(eq(planDays.id, dayId));
  return row;
}

async function athleteLogs() {
  return await db.select().from(workoutLogs).where(eq(workoutLogs.userId, ATHLETE));
}

function link(deviceLogId: string, target: { planDayId: string } | { workoutLogId: string }) {
  return linkStandaloneDeviceLog({ userId: ATHLETE, deviceLogId, target });
}

function unlink(logId: string) {
  return unlinkDeviceActivity({ userId: ATHLETE, logId, distanceUnit: "km" });
}

function reopen(dayId: string) {
  return updatePlanDayStatus(dayId, { status: "planned" }, ATHLETE);
}

const PRESCRIBED = ["back_squat #1 5x100", "back_squat #2 5x100", "back_squat #3 5x100"];
const DEADLIFTS = ["deadlift #1 3x140", "deadlift #2 3x140"];

beforeEach(async () => {
  await removeAthlete();
  await seedUser(ATHLETE);
});

afterAll(async () => {
  await removeAthlete();
});

describe("linking an import the athlete typed the session into, to a plan day", () => {
  it("logs the sets they typed, not the prescription, and measures those against the plan", async () => {
    const day = await squatDay();
    const imported = await typedWeightsImport();

    const linked = await link(imported.id, { planDayId: day.id });

    expect(await setsOf({ workoutLogId: linked.id })).toEqual(DEADLIFTS);
    expect(linked).toMatchObject({
      focus: "Strength",
      rpe: 9,
      deviceLinkSource: "manual",
      plannedSetCount: 3,
      actualSetCount: 2,
      compliancePct: 0,
    });
    // The title and the description they typed go onto the notes.
    expect(linked.notes).toBe("Brace hard\nStrava: Lunch Weights\nHeavy pulls\nDeadlift 2x3 @ 140");
    expect((await dayRow(day.id)).status).toBe("completed");
    expect(await athleteLogs()).toHaveLength(1);
  });

  it("and off it again: the recording has its sets back and the day is planned", async () => {
    const day = await squatDay();
    const linked = await link((await typedWeightsImport()).id, { planDayId: day.id });

    const { log, standalone } = await unlink(linked.id);

    expect(log).toBeNull();
    expect(await setsOf({ workoutLogId: standalone.id })).toEqual(DEADLIFTS);
    expect(standalone).toMatchObject({ rpe: 9, planDayId: null });
    expect(standalone.notes).toContain("Deadlift 2x3 @ 140");
    expect((await dayRow(day.id)).status).toBe("planned");
    expect(await athleteLogs()).toHaveLength(1);
  });

  it("then rated, and off it again: the day's log keeps the session", async () => {
    const day = await squatDay();
    const linked = await link((await typedWeightsImport()).id, { planDayId: day.id });
    await db
      .update(workoutLogs)
      .set({ notes: "Back felt good" })
      .where(eq(workoutLogs.id, linked.id));

    const { log, standalone } = await unlink(linked.id);

    expect(log).toMatchObject({ id: linked.id, source: "manual", notes: "Back felt good" });
    expect(await setsOf({ workoutLogId: linked.id })).toEqual(DEADLIFTS);
    expect(await setsOf({ workoutLogId: standalone.id })).toEqual([]);
    expect((await dayRow(day.id)).status).toBe("completed");
  });

  it("and reopening the day: the prescription is untouched and the recording has its sets back", async () => {
    const day = await squatDay();
    const linked = await link((await typedWeightsImport()).id, { planDayId: day.id });

    await reopen(day.id);

    expect(await setsOf({ planDayId: day.id })).toEqual(PRESCRIBED);
    expect(await dayRow(day.id)).toMatchObject({
      status: "planned",
      mainWorkout: "Back squat 3x5 @ 100kg",
    });
    expect(await logRow(linked.id)).toBeUndefined();
    const [released] = await athleteLogs();
    expect(released).toMatchObject({ stravaActivityId: String(WEIGHTS.id), planDayId: null });
    expect(await setsOf({ workoutLogId: released.id })).toEqual(DEADLIFTS);
  });

  it("brings a structure along with its steps, and hands it back", async () => {
    const day = await squatDay();
    const imported = await standaloneImport(WEIGHTS);
    const block = await typedBlock(imported.id);

    const linked = await link(imported.id, { planDayId: day.id });

    expect(await blocksOf(linked.id)).toEqual([{ id: block.id, exerciseName: "burpees" }]);
    // None of the prescription beside it.
    expect(await setsOf({ workoutLogId: linked.id })).toEqual([]);

    const { log, standalone } = await unlink(linked.id);

    expect(log).toBeNull();
    expect(await blocksOf(standalone.id)).toEqual([{ id: block.id, exerciseName: "burpees" }]);
  });

  it("counts a run typed onto the recording once, before and after", async () => {
    const day = await squatDay();
    const imported = await standaloneImport(RUN);
    await typedSet(imported.id, "strides", 1, 6, 0);

    const linked = await link(imported.id, { planDayId: day.id });
    expect(await runsOf(linked.id)).toEqual([6123, "6 reps"]);

    const { standalone } = await unlink(linked.id);
    expect(await runsOf(standalone.id)).toEqual([6123, "6 reps"]);
  });

  it("keeps a distance the athlete corrected on the recording, rather than adding the watch's again", async () => {
    const day = await squatDay();
    const imported = await standaloneImport(RUN);
    await db
      .update(exerciseSets)
      .set({ distance: 6500, version: 2 })
      .where(eq(exerciseSets.workoutLogId, imported.id));

    const linked = await link(imported.id, { planDayId: day.id });
    expect(await runsOf(linked.id)).toEqual([6500]);

    const { standalone } = await unlink(linked.id);
    expect(await runsOf(standalone.id)).toEqual([6500]);
  });

  it("still copies the prescription when the athlete typed nothing on the import", async () => {
    const day = await squatDay();

    const linked = await link((await standaloneImport(WEIGHTS)).id, { planDayId: day.id });

    expect(await setsOf({ workoutLogId: linked.id })).toEqual(PRESCRIBED);
    expect(linked.notes).toBe("Brace hard\nStrava: Lunch Weights");
  });
});

describe("linking an import the athlete typed the session into, to a log of theirs", () => {
  async function ownLog(source: Partial<typeof workoutLogs.$inferInsert> = {}) {
    const [log] = await db
      .insert(workoutLogs)
      .values({
        userId: ATHLETE,
        date: DAY_DATE,
        focus: "Gym",
        mainWorkout: "gym",
        source: "manual",
        ...source,
      })
      .returning();
    return log;
  }

  it("puts the sets on a log that has none, and takes them back off it", async () => {
    const own = await ownLog();

    const linked = await link((await typedWeightsImport()).id, { workoutLogId: own.id });
    expect(linked.id).toBe(own.id);
    expect(await setsOf({ workoutLogId: own.id })).toEqual(DEADLIFTS);

    const { log, standalone } = await unlink(own.id);
    expect(log).toMatchObject({ id: own.id, focus: "Gym", stravaActivityId: null });
    expect(await setsOf({ workoutLogId: own.id })).toEqual([]);
    expect(await setsOf({ workoutLogId: standalone.id })).toEqual(DEADLIFTS);
  });

  it("puts them after the log's own, numbered on, and takes exactly those back off", async () => {
    const own = await ownLog();
    await typedSet(own.id, "deadlift", 1, 5, 120);
    await typedSet(own.id, "back_squat", 1, 5, 100);

    await link((await typedWeightsImport()).id, { workoutLogId: own.id });
    expect(await setsOf({ workoutLogId: own.id })).toEqual([
      "deadlift #1 5x120",
      "back_squat #1 5x100",
      "deadlift #2 3x140",
      "deadlift #3 3x140",
    ]);

    const { standalone } = await unlink(own.id);
    expect(await setsOf({ workoutLogId: own.id })).toEqual([
      "deadlift #1 5x120",
      "back_squat #1 5x100",
    ]);
    expect(await setsOf({ workoutLogId: standalone.id })).toEqual(DEADLIFTS);
  });

  it("does not put the recording's own run beside sets the log already has", async () => {
    const own = await ownLog();
    await typedSet(own.id, "back_squat", 1, 5, 100);
    const imported = await standaloneImport(RUN);
    await typedSet(imported.id, "strides", 1, 6, 0);

    await link(imported.id, { workoutLogId: own.id });
    expect(await setsOf({ workoutLogId: own.id })).toEqual([
      "back_squat #1 5x100",
      "strides #1 6x0",
    ]);

    const { standalone } = await unlink(own.id);
    expect(await runsOf(standalone.id)).toEqual([6123, "6 reps"]);
  });

  it.each<{ corrected: string; values: Pick<Partial<ExerciseSet>, "distance" | "time"> }>([
    { corrected: "distance", values: { distance: 6500 } },
    { corrected: "time", values: { time: minutes(34) } },
    { corrected: "distance and time", values: { distance: 6500, time: minutes(34) } },
  ])(
    "carries a run whose $corrected they corrected, beside the sets of the log",
    async ({ values }) => {
      const own = await ownLog();
      await typedSet(own.id, "back_squat", 1, 5, 100);
      const imported = await standaloneImport(RUN);
      const [corrected] = await db
        .update(exerciseSets)
        .set({ ...values, version: 2 })
        .where(eq(exerciseSets.workoutLogId, imported.id))
        .returning();
      const runOn = async (logId: string) => {
        const rows = await db
          .select()
          .from(exerciseSets)
          .where(eq(exerciseSets.workoutLogId, logId));
        return rows
          .filter((set) => set.exerciseName === corrected.exerciseName)
          .map(({ id, distance, time }) => ({ id, distance, time }));
      };
      const { id, distance, time } = corrected;

      await link(imported.id, { workoutLogId: own.id });
      expect(await runOn(own.id)).toEqual([{ id, distance, time }]);

      // Their numbers go back with the recording, not the watch's.
      const { standalone } = await unlink(own.id);
      expect(await runOn(own.id)).toEqual([]);
      expect(await runOn(standalone.id)).toEqual([{ id, distance, time }]);
    },
  );

  it("leaves the plan day's prescription alone on reopen when the log had no sets of its own", async () => {
    const day = await squatDay();
    const own = await ownLog({ planDayId: day.id, planId: day.planId });
    await db.update(planDays).set({ status: "completed" }).where(eq(planDays.id, day.id));

    const linked = await link((await typedWeightsImport()).id, { planDayId: day.id });
    expect(linked).toMatchObject({ id: own.id, plannedSetCount: 3, actualSetCount: 2 });
    await reopen(day.id);

    expect(await setsOf({ planDayId: day.id })).toEqual(PRESCRIBED);
    const [released] = await athleteLogs();
    expect(await setsOf({ workoutLogId: released.id })).toEqual(DEADLIFTS);
  });
});

describe("reopening a day a recording was attached to with the plan-day picker", () => {
  it.each([
    ["Garmin", { source: "garmin", garminActivityId: "garmin-782" }],
    ["Health Connect", { source: "health_connect", healthConnectId: "hc-782" }],
    ["Strava", { source: "strava", stravaActivityId: "782009" }],
  ])("keeps the %s recording, and the day's session as it was planned", async (_name, ids) => {
    const day = await squatDay();
    const [recording] = await db
      .insert(workoutLogs)
      .values({
        userId: ATHLETE,
        date: DAY_DATE,
        focus: "running",
        mainWorkout: "10.1 km, 49m",
        avgHeartrate: 151,
        ...ids,
      })
      .returning();
    await assignWorkoutPlanDay(recording.id, day.id, ATHLETE);
    expect((await dayRow(day.id)).status).toBe("completed");

    await reopen(day.id);

    expect(await logRow(recording.id)).toMatchObject({
      ...ids,
      planDayId: null,
      planId: null,
      avgHeartrate: 151,
      compliancePct: null,
    });
    expect(await dayRow(day.id)).toMatchObject({
      status: "planned",
      focus: "Strength",
      mainWorkout: "Back squat 3x5 @ 100kg",
      notes: "Brace hard",
    });
    expect(await setsOf({ planDayId: day.id })).toEqual(PRESCRIBED);
  });
});
