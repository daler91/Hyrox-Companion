import { timelineAnnotations, type TimelineEntry, workoutLogs } from "@shared/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "../../db";
import { TimelineStorage } from "../timeline";

vi.mock("../../db", () => ({
  db: {
    query: {
      trainingPlans: { findMany: vi.fn() },
      planDays: { findMany: vi.fn() },
      // Timeline reads resolve the athlete's own "today" from their stored
      // timezone; default to UTC so the pre-existing suites keep the exact
      // behaviour they were written against.
      users: { findFirst: vi.fn() },
    },
    select: vi.fn(),
  },
}));

// Avoid loading the real storage barrel (server/storage/index.ts), which eagerly
// constructs every storage class and triggers a circular import when this test
// imports ../timeline directly. Mirrors the pattern in plans.test.ts.
vi.mock("../../storage", () => ({ storage: {} }));

// Rows the mocked `db.select(...)` chains resolve to, set per test.
let linkedRows: unknown[] = [];
let standaloneRows: unknown[] = [];
let absenceRows: unknown[] = [];

// A chainable Drizzle-style query stub. Each builder method returns a real
// Promise (augmented with the builder methods), so `await query` uses the
// native Promise `then` rather than a hand-rolled thenable. workoutLogs queries
// resolve to linked vs standalone rows (standalone is the `.$dynamic()` branch);
// everything else (exercise_sets) resolves to [].
interface SelectChain extends Promise<unknown[]> {
  from(table: unknown): SelectChain;
  where(): SelectChain;
  orderBy(): SelectChain;
  $dynamic(): SelectChain;
  limit(): SelectChain;
}

function selectStub(): SelectChain {
  let table: unknown;
  let dynamic = false;
  const resolveRows = (): unknown[] => {
    if (table === workoutLogs) return dynamic ? standaloneRows : linkedRows;
    if (table === timelineAnnotations) return absenceRows;
    return []; // exercise_sets and anything else
  };
  const make = (): SelectChain => {
    const methods = {
      from(t: unknown) {
        table = t;
        return make();
      },
      where: () => make(),
      orderBy: () => make(),
      $dynamic: () => {
        dynamic = true;
        return make();
      },
      limit: () => make(),
    };
    // Promise.resolve().then(resolveRows) defers row resolution to a microtask,
    // by which point the synchronous builder chain has set table/dynamic.
    return Object.assign(Promise.resolve().then(resolveRows), methods);
  };
  return make();
}

const workoutStorage = {
  getExerciseSetsByWorkoutLogs: vi.fn().mockResolvedValue([]),
  getWorkoutStructuresByWorkoutLogs: vi.fn().mockResolvedValue(new Map()),
  getWorkoutStructuresByPlanDays: vi.fn().mockResolvedValue(new Map()),
};

/**
 * Shared per-test reset: clears mocks and fixture rows, wires the db stubs, and
 * returns a fresh TimelineStorage. Each suite passes just the plan rows and
 * timezone it cares about; `timezone: null` leaves users.findFirst unmocked for
 * suites that set it per test.
 */
function setupTimelineStorage(
  options: {
    plans?: { id: string; name: string; raceDate: string | null; retiredOn?: string | null }[];
    emptyPlanDays?: boolean;
    timezone?: string | null;
  } = {},
): TimelineStorage {
  vi.clearAllMocks();
  linkedRows = [];
  standaloneRows = [];
  absenceRows = [];
  const storage = new TimelineStorage(workoutStorage as never);
  vi.mocked(db.query.trainingPlans.findMany).mockResolvedValue((options.plans ?? []) as never);
  if (options.emptyPlanDays) {
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([] as never);
  }
  vi.mocked(db.select).mockImplementation(() => selectStub() as never);
  if (options.timezone !== null) {
    vi.mocked(db.query.users.findFirst).mockResolvedValue({
      userTimezone: options.timezone ?? "UTC",
    } as never);
  }
  return storage;
}

function planDay(id: string, scheduledDate: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    planId: "plan-1",
    weekNumber: 1,
    dayName: "Monday",
    focus: "Strength",
    mainWorkout: "Back squat 3x5",
    accessory: null,
    notes: null,
    scheduledDate,
    status: "planned",
    aiSource: "generated",
    aiRationale: null,
    aiNoteUpdatedAt: null,
    aiInputsUsed: null,
    ...overrides,
  };
}

const RACE = "2026-07-11";

describe("TimelineStorage race-day derivation", () => {
  let storage: TimelineStorage;

  beforeEach(() => {
    storage = setupTimelineStorage({ plans: [{ id: "plan-1", name: "Plan", raceDate: RACE }] });
  });

  it("derives Race Day / Shakeout / Recovery for planned days and leaves normal days alone", async () => {
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([
      planDay("d-normal", "2026-07-01", { focus: "Easy Run" }),
      planDay("d-shakeout", "2026-07-10", { focus: "Intervals" }),
      planDay("d-race", RACE, { focus: "Upper Strength" }),
      planDay("d-recovery", "2026-07-12", { focus: "Tempo" }),
    ] as never);

    const entries = await storage.getTimeline("user-1");
    const byDate = (d: string) => entries.find((e) => e.date === d)!;

    expect(byDate(RACE).focus).toBe("Race Day");
    expect(byDate(RACE).exerciseSets ?? []).toHaveLength(0); // underlying exercises suppressed
    expect(byDate("2026-07-10").focus).toBe("Shakeout");
    expect(byDate("2026-07-12").focus).toBe("Recovery");
    expect(byDate("2026-07-01").focus).toBe("Easy Run"); // untouched
  });

  it("does NOT override a LOGGED workout that falls on the race date", async () => {
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([planDay("d-race", RACE)] as never);
    linkedRows = [
      logRow("log-1", {
        planDayId: "d-race",
        date: RACE,
        focus: "Race effort",
        mainWorkout: "Raced the HYROX and logged it",
        duration: 70,
        rpe: 9,
      }),
    ];

    const entries = await storage.getTimeline("user-1");
    const raceEntry = entries.find((e) => e.date === RACE)!;

    expect(raceEntry.type).toBe("logged");
    expect(raceEntry.focus).toBe("Race effort"); // the athlete's logged workout, not "Race Day"
  });

  // AI29 (CODEBASE_ANALYSIS_2026-10-03): the coach's upcoming-day view flags
  // the days whose text the race date generates, so it never saves it back.
  it("flags race-derived days in the coach's upcoming-day view", async () => {
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([
      planDay("d-normal", "2026-07-09", { focus: "Easy Run" }),
      planDay("d-shakeout", "2026-07-10", { focus: "Intervals" }),
      planDay("d-race", RACE, { focus: "Upper Strength" }),
    ] as never);

    const days = await storage.getUpcomingPlannedDays("user-1", 7);
    const byId = (id: string) => days.find((day) => day.planDayId === id)!;

    expect(byId("d-shakeout")).toMatchObject({ focus: "Shakeout", raceDerived: true });
    expect(byId("d-race")).toMatchObject({ focus: "Race Day", raceDerived: true });
    expect(byId("d-normal").focus).toBe("Easy Run");
    expect(byId("d-normal")).not.toHaveProperty("raceDerived");
  });
});

/** A workout-log row as the mocked select chains resolve it (standalone by default). */
function logRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    planId: null,
    planDayId: null,
    date: "2026-06-01",
    focus: "Easy Run",
    mainWorkout: "30 min Z2",
    accessory: null,
    notes: null,
    duration: 30,
    rpe: 5,
    source: "manual",
    calories: null,
    distanceMeters: null,
    elevationGain: null,
    avgHeartrate: null,
    maxHeartrate: null,
    avgSpeed: null,
    maxSpeed: null,
    avgCadence: null,
    avgWatts: null,
    sufferScore: null,
    plannedSetCount: null,
    actualSetCount: null,
    matchedSetCount: null,
    addedSetCount: null,
    removedSetCount: null,
    compliancePct: null,
    ...overrides,
  };
}

describe("TimelineStorage standalone workout plan association", () => {
  let storage: TimelineStorage;

  beforeEach(() => {
    storage = setupTimelineStorage({
      plans: [
        { id: "plan-1", name: "Plan One", raceDate: null },
        { id: "plan-2", name: "Plan Two", raceDate: null },
      ],
      emptyPlanDays: true,
    });
  });

  it("leaves the wide snapshot and prescribed texts out of the over-fetched base read", async () => {
    await storage.getTimeline("user-1");

    const columns = Object.keys(vi.mocked(db.select).mock.calls.map(([fields]) => fields ?? {}).find((fields) => "mainWorkout" in fields) ?? {});
    expect(columns).toContain("notes");
    expect(columns).not.toContain("deviceActivity");
    expect(columns).not.toContain("prescribedMainWorkout");
  });

  it("tags a standalone workout that carries its own planId with the plan name", async () => {
    standaloneRows = [logRow("x", { planId: "plan-1" })];

    const entries = await storage.getTimeline("user-1");
    const entry = entries.find((e) => e.id === "log-x")!;

    expect(entry.planId).toBe("plan-1");
    expect(entry.planName).toBe("Plan One");
  });

  it("leaves a truly unattached workout (no planId) untagged", async () => {
    standaloneRows = [logRow("y", { planId: null })];

    const entries = await storage.getTimeline("user-1");
    const entry = entries.find((e) => e.id === "log-y")!;

    expect(entry.planId).toBeNull();
    expect(entry.planName).toBeNull();
  });

  it("forwards the selected plan filter to the standalone query, and omits it for All Plans", async () => {
    const spy = vi.spyOn(storage, "fetchStandaloneWorkouts");

    // Filtering by a specific plan must thread that planId into the standalone
    // fetch so other-plan workouts can be excluded (the bug: it never was).
    await storage.getTimeline("user-1", "plan-2");
    expect(spy).toHaveBeenLastCalledWith("user-1", "plan-2", undefined, undefined, undefined);

    // All Plans (no planId) leaves the standalone fetch unscoped.
    await storage.getTimeline("user-1");
    expect(spy).toHaveBeenLastCalledWith("user-1", undefined, undefined, undefined, undefined);
  });
});

describe("TimelineStorage logs linked to a plan day", () => {
  let storage: TimelineStorage;

  beforeEach(() => {
    storage = setupTimelineStorage({ plans: [{ id: "plan-1", name: "Plan One", raceDate: null }] });
  });

  it("shows every log linked to one plan day, the newest standing in for the day (C16)", async () => {
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([planDay("d-1", "2026-06-02")] as never);
    // Newest first, as the linked read orders them: an evening strength session
    // logged against the day the morning run had already completed.
    linkedRows = [
      logRow("evening", { planId: "plan-1", planDayId: "d-1", date: "2026-06-02", focus: "Strength" }),
      logRow("morning", { planId: "plan-1", planDayId: "d-1", date: "2026-06-02", focus: "Easy Run" }),
    ];

    const entries = await storage.getTimeline("user-1");

    expect(entries).toHaveLength(2);
    expect(entryFor(entries, "d-1")).toMatchObject({ id: "log-evening", type: "logged", workoutLogId: "evening" });
    // The other log is its own entry: tagged with its plan, but it does not
    // claim the plan day's slot (the client keys a card's identity on planDayId).
    const morning = entries.find((e) => e.id === "log-morning");
    expect(morning).toMatchObject({
      type: "logged",
      status: "completed",
      workoutLogId: "morning",
      focus: "Easy Run",
      planId: "plan-1",
      planName: "Plan One",
    });
    expect(morning?.planDayId).toBeUndefined();
    // Both are hydrated, so the export can title each one's sets.
    expect(workoutStorage.getExerciseSetsByWorkoutLogs).toHaveBeenCalledWith(
      expect.arrayContaining(["evening", "morning"]),
    );
  });

  it("reads logs on a retired plan's dropped days with the standalone logs, in All plans only (C17)", async () => {
    storage = setupTimelineStorage({
      plans: [
        { id: "plan-old", name: "Old block", raceDate: null, retiredOn: "2026-06-02" },
        { id: "plan-1", name: "Plan One", raceDate: null },
      ],
      emptyPlanDays: true,
    });
    const spy = vi.spyOn(storage, "fetchStandaloneWorkouts");
    // Its day is on the cutoff, so it has no plan-day entry to ride on.
    standaloneRows = [
      logRow("today", { planId: "plan-old", planDayId: "d-old-today", date: "2026-06-02" }),
    ];

    const entries = await storage.getTimeline("user-1");

    // The retired plan's dropped days are handed to the standalone read.
    expect(spy.mock.lastCall?.[4]).toBeDefined();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "log-today",
      type: "logged",
      status: "completed",
      workoutLogId: "today",
      planId: "plan-old",
      planName: "Old block",
    });
    expect(entries[0].planDayId).toBeUndefined();

    // Asking for the one plan keeps all its days, so the log comes through its
    // plan day there and must not be read a second time.
    await storage.getTimeline("user-1", "plan-old");
    expect(spy.mock.lastCall?.[4]).toBeUndefined();
  });

  it("keeps a cursor page to entries dated before the cursor, each id once (C43)", async () => {
    // A plan day read for its older log brings its newer stand-in entry with
    // it, which an earlier page already showed (CODEBASE_ANALYSIS_2026-10-03).
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([planDay("d-1", "2026-06-02")] as never);
    linkedRows = [
      logRow("newer", { planId: "plan-1", planDayId: "d-1", date: "2026-06-09" }),
      logRow("older", { planId: "plan-1", planDayId: "d-1", date: "2026-06-01" }),
    ];
    // The same log reached through both reads must still be one card.
    standaloneRows = [logRow("older", { planId: "plan-1", planDayId: "d-1", date: "2026-06-01" })];

    const page = await storage.getTimelinePage("user-1", { limit: 10, before: "2026-06-05" });

    expect(page.entries.map((entry) => entry.id)).toEqual(["log-older"]);
  });
});

describe("TimelineStorage windowed hydration", () => {
  let storage: TimelineStorage;

  beforeEach(() => {
    storage = setupTimelineStorage({ emptyPlanDays: true });
  });

  it("hydrates exercise sets/structures ONLY for the windowed page", async () => {
    // Five standalone workouts, newest first once sorted; a limit-2 window must
    // hydrate exactly the two returned entries, not the whole merged set (the
    // regression: attachExerciseSets ran on the full 3x-over-fetched merge).
    standaloneRows = ["2026-06-05", "2026-06-04", "2026-06-03", "2026-06-02", "2026-06-01"].map(
      (date, i) => logRow(`w${i}`, { date }),
    );

    const entries = await storage.getTimeline("user-1", undefined, 2, 0);

    expect(entries.map((e) => e.id)).toEqual(["log-w0", "log-w1"]);
    expect(workoutStorage.getExerciseSetsByWorkoutLogs).toHaveBeenCalledTimes(1);
    expect(workoutStorage.getExerciseSetsByWorkoutLogs).toHaveBeenCalledWith(["w0", "w1"]);
    expect(workoutStorage.getWorkoutStructuresByWorkoutLogs).toHaveBeenCalledWith(["w0", "w1"]);
  });

  it("hydrates everything when no window is requested (export/email path)", async () => {
    standaloneRows = ["2026-06-05", "2026-06-04", "2026-06-03"].map((date, i) =>
      logRow(`w${i}`, { date }),
    );

    const entries = await storage.getTimeline("user-1");

    expect(entries).toHaveLength(3);
    expect(workoutStorage.getExerciseSetsByWorkoutLogs).toHaveBeenCalledWith(["w0", "w1", "w2"]);
  });
});

describe("TimelineStorage athlete-local today", () => {
  let storage: TimelineStorage;

  beforeEach(() => {
    storage = setupTimelineStorage({
      plans: [{ id: "plan-1", name: "Plan", raceDate: null }],
      timezone: null, // each test mocks users.findFirst itself
    });
    // 2026-07-21T01:00Z is still 2026-07-20 18:00 in Los Angeles: the athlete's
    // evening, before their session's day is over.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-21T01:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Each row: the athlete's stored timezone and a single plan day, against the
  // frozen 2026-07-21T01:00Z clock above.
  it.each([
    {
      // Under the old UTC-derived today ("2026-07-21") this read "missed".
      name: "does NOT mark today's plan day missed for an athlete west of UTC",
      timezone: "America/Los_Angeles",
      scheduledDate: "2026-07-20",
      status: "planned",
    },
    {
      name: "still marks a genuinely past plan day missed",
      timezone: "America/Los_Angeles",
      scheduledDate: "2026-07-19",
      status: "missed",
    },
    {
      // UTC today is 2026-07-21, so the day reads missed — the pre-fix
      // behaviour, which is the correct degradation. The read must not throw.
      name: "falls back to UTC when the stored timezone is unusable",
      timezone: "Mars/Olympus_Mons",
      scheduledDate: "2026-07-20",
      status: "missed",
    },
  ])("$name", async ({ timezone, scheduledDate, status }) => {
    vi.mocked(db.query.users.findFirst).mockResolvedValue({ userTimezone: timezone } as never);
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([
      planDay("d-1", scheduledDate),
    ] as never);

    const entries = await storage.getTimeline("user-1");

    expect(entries.find((e) => e.date === scheduledDate)!.status).toBe(status);
  });
});

describe("TimelineStorage declared absences", () => {
  let storage: TimelineStorage;

  beforeEach(() => {
    storage = setupTimelineStorage({ plans: [{ id: "plan-1", name: "Plan", raceDate: null }] });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-21T12:00:00Z")); // today = 2026-07-21 UTC
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const injuryWeek = [{ startDate: "2026-07-13", endDate: "2026-07-19" }];

  // Each row: the athlete's declared absences and one plan day, read back from a
  // clock frozen on 2026-07-21.
  it.each([
    {
      name: "does not read a past day inside a declared absence as missed",
      absences: injuryWeek,
      day: { date: "2026-07-15", overrides: {} },
      status: "planned",
      excused: true,
    },
    {
      // The realistic order of events: the athlete gets hurt, the nightly sweep
      // writes `missed` all week, and only afterwards do they log the injury.
      name: "un-reads a day the sweep already stamped missed before the annotation existed",
      absences: injuryWeek,
      day: { date: "2026-07-15", overrides: { status: "missed" } },
      status: "planned",
      excused: true,
    },
    {
      // Travel booked for next week. Nothing has been missed yet, so the day is
      // simply still planned — there is nothing to forgive.
      name: "does not mark a FUTURE day inside a booked absence as excused",
      absences: [{ startDate: "2026-07-27", endDate: "2026-07-31" }],
      day: { date: "2026-07-28", overrides: {} },
      status: "planned",
      excused: undefined,
    },
    {
      name: "leaves every day alone for an athlete with no annotations",
      absences: [],
      day: { date: "2026-07-15", overrides: {} },
      status: "missed",
      excused: undefined,
    },
  ])("$name", async ({ absences, day, status, excused }) => {
    absenceRows = absences;
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([
      planDay("d-1", day.date, day.overrides),
    ] as never);

    const [entry] = await storage.getTimeline("user-1");

    expect(entry.status).toBe(status);
    expect(entry.excused).toBe(excused);
  });

  it("still marks a past day OUTSIDE the absence as missed", async () => {
    absenceRows = injuryWeek;
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([
      planDay("d-before", "2026-07-12"),
      planDay("d-after", "2026-07-20"),
    ] as never);

    const entries = await storage.getTimeline("user-1");
    const byDate = (d: string) => entries.find((e) => e.date === d)!;

    // The boundaries are inclusive, so the days either side of the range are
    // genuinely outside it and stay missed.
    expect(byDate("2026-07-12").status).toBe("missed");
    expect(byDate("2026-07-12").excused).toBeUndefined();
    expect(byDate("2026-07-20").status).toBe("missed");
  });

  it("covers the first and last day of the range", async () => {
    absenceRows = injuryWeek;
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([
      planDay("d-first", "2026-07-13"),
      planDay("d-last", "2026-07-19"),
    ] as never);

    const entries = await storage.getTimeline("user-1");

    expect(entries.every((e) => e.excused === true)).toBe(true);
  });

  it("leaves a completed or explicitly skipped day showing what the athlete did", async () => {
    absenceRows = injuryWeek;
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([
      planDay("d-trained", "2026-07-15", { status: "completed" }),
      planDay("d-skipped", "2026-07-16", { status: "skipped" }),
    ] as never);

    const entries = await storage.getTimeline("user-1");
    const byDate = (d: string) => entries.find((e) => e.date === d)!;

    // Training through an injury week is still training, and an explicit skip
    // is a decision they made — neither gets overwritten with "not counted".
    expect(byDate("2026-07-15").status).toBe("completed");
    expect(byDate("2026-07-15").excused).toBeUndefined();
    expect(byDate("2026-07-16").status).toBe("skipped");
    expect(byDate("2026-07-16").excused).toBeUndefined();
  });

  it("threads the volunteered skip reason onto the entry, and omits it otherwise", async () => {
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([
      planDay("d-skip", "2026-07-15", { status: "skipped", skipReason: "injured" }),
      planDay("d-plain", "2026-07-16", { status: "skipped" }),
    ] as never);

    const entries = await storage.getTimeline("user-1");
    const byDate = (d: string) => entries.find((e) => e.date === d)!;

    // This is what collectRecentSkips reads to tell the coach WHY.
    expect(byDate("2026-07-15").skipReason).toBe("injured");
    expect(byDate("2026-07-16").skipReason).toBeUndefined();
  });
});

/** The entry for a plan day, failing the test by name when it is missing. */
function entryFor(entries: TimelineEntry[], planDayId: string): TimelineEntry {
  const found = entries.find((entry) => entry.planDayId === planDayId);
  if (!found) throw new Error(`no timeline entry for plan day ${planDayId}`);
  return found;
}

describe("TimelineStorage priority tiers and missed-session recovery", () => {
  let storage: TimelineStorage;

  beforeEach(() => {
    storage = setupTimelineStorage({ plans: [{ id: "plan-1", name: "Plan", raceDate: RACE }] });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-08T12:00:00Z")); // today = 2026-07-08 UTC
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("carries the athlete's tier, infers one for unmarked days, and gives rest days none", async () => {
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([
      planDay("d-marked", "2026-07-06", { focus: "Easy run", priority: "key" }),
      planDay("d-tempo", "2026-07-07", { focus: "Tempo run" }),
      planDay("d-rest", "2026-07-09", { focus: "Rest", mainWorkout: "Complete rest or light walk" }),
      // The derived race-day card is key whatever the day underneath was marked.
      planDay("d-race", RACE, { focus: "Easy run", priority: "optional" }),
    ] as never);

    const entries = await storage.getTimeline("user-1");
    const byId = (id: string) => entryFor(entries, id);

    expect(byId("d-marked").priority).toBe("key");
    expect(byId("d-tempo").priority).toBe("key");
    expect(byId("d-rest").priority).toBeUndefined();
    expect(byId("d-race").priority).toBe("key");
  });

  it("shows a let-go only while the day reads missed, and a fold's origin wherever it goes", async () => {
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([
      planDay("d-let-go", "2026-07-06", { status: "missed", recovery: "let_go" }),
      // A stale let-go on a completed day is not shown.
      planDay("d-stale", "2026-07-05", { status: "completed", recovery: "let_go" }),
      planDay("d-folded", "2026-07-09", { status: "planned", recovery: "folded", missedOn: "2026-07-07" }),
      planDay("d-open", "2026-07-04", { status: "missed" }),
      // Logged after the let-go, then the log deleted: stored planned, shown
      // missed — an open miss again, as it will be once the sweep clears it.
      planDay("d-unlogged", "2026-07-03", { status: "planned", recovery: "let_go" }),
    ] as never);

    const entries = await storage.getTimeline("user-1");
    const byId = (id: string) => entryFor(entries, id);

    expect(byId("d-let-go")).toMatchObject({ status: "missed", recovery: "let_go" });
    expect(byId("d-stale").recovery).toBeUndefined();
    expect(byId("d-unlogged").status).toBe("missed");
    expect(byId("d-unlogged").recovery).toBeUndefined();
    expect(byId("d-folded")).toMatchObject({ status: "planned", recovery: "folded", missedOn: "2026-07-07" });
    // Written for a Monday, it now sits on Thursday, and says so.
    expect(byId("d-folded").dayName).toBe("Thursday");
    expect(byId("d-open").recovery).toBeUndefined();
  });

  it("asks only about a recent, undecided miss of a real session in a live plan", async () => {
    storage = setupTimelineStorage({
      plans: [
        { id: "plan-1", name: "Plan", raceDate: RACE },
        { id: "plan-old", name: "Old block", raceDate: null, retiredOn: "2026-07-03" },
        { id: "plan-raced", name: "Last race", raceDate: "2026-07-04" },
      ],
    });
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([
      planDay("d-recent", "2026-07-06", { status: "missed" }),
      // Not swept yet, but past: missed all the same.
      planDay("d-unswept", "2026-07-07"),
      // Seven days back is the last day that can still move; eight is history.
      planDay("d-week", "2026-07-01", { status: "missed" }),
      planDay("d-old", "2026-06-30", { status: "missed" }),
      planDay("d-let-go", "2026-07-05", { status: "missed", recovery: "let_go" }),
      planDay("d-rest", "2026-07-04", { status: "missed", focus: "Rest", mainWorkout: "Complete rest" }),
      planDay("d-retired", "2026-07-05", { planId: "plan-old" }),
      // The day after that plan's race reads as post-race recovery, set by the race.
      planDay("d-post-race", "2026-07-06", { planId: "plan-raced", status: "missed" }),
    ] as never);

    const entries = await storage.getTimeline("user-1");
    const byId = (id: string) => entryFor(entries, id);

    expect(byId("d-recent").recoverable).toBe(true);
    expect(byId("d-unswept")).toMatchObject({ status: "missed", recoverable: true });
    expect(byId("d-week").recoverable).toBe(true);
    for (const id of ["d-old", "d-let-go", "d-rest", "d-retired"]) {
      expect(byId(id).recoverable).toBeUndefined();
    }
    expect(byId("d-post-race")).toMatchObject({ status: "missed", raceDerived: true });
    expect(byId("d-post-race").recoverable).toBeUndefined();
    expect(byId("d-recent").raceDerived).toBeUndefined();
  });

  it("offers to take a move back only while the session is upcoming and its miss recent", async () => {
    const undoFrom = (date: string) => ({
      scheduledDate: date,
      status: "missed",
      recovery: null,
      missedOn: null,
      deletedSets: [],
      scaledSets: [],
      previous: null,
    });
    const moved = (id: string, date: string, missedOn: string, overrides: Record<string, unknown> = {}) =>
      planDay(id, date, { recovery: "folded", missedOn, recoveryUndo: undoFrom(missedOn), ...overrides });
    vi.mocked(db.query.planDays.findMany).mockResolvedValue([
      moved("d-upcoming", "2026-07-09", "2026-07-06"),
      moved("d-today", "2026-07-08", "2026-07-06", { recovery: "shortened" }),
      // Back there, the card would no longer ask about it.
      moved("d-stale", "2026-07-10", "2026-06-29"),
      // Done, or missed again on its new day: it has moved on.
      moved("d-done", "2026-07-08", "2026-07-06", { status: "completed" }),
      moved("d-missed-again", "2026-07-07", "2026-07-05", { status: "missed" }),
      // Moved before undo was recorded.
      planDay("d-no-record", "2026-07-09", { recovery: "folded", missedOn: "2026-07-06" }),
    ] as never);

    const entries = await storage.getTimeline("user-1");
    const byId = (id: string) => entryFor(entries, id);

    expect(byId("d-upcoming").recoveryUndoable).toBe(true);
    expect(byId("d-today").recoveryUndoable).toBe(true);
    for (const id of ["d-stale", "d-done", "d-missed-again", "d-no-record"]) {
      expect(byId(id).recoveryUndoable, id).toBeUndefined();
    }
  });
});
