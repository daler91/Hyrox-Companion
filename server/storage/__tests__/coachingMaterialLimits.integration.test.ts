import {
  MAX_COACHING_MATERIALS,
  MAX_COACHING_MATERIALS_TOTAL_CHARS,
} from "@shared/coachingMaterials";
import { coachingMaterials, users } from "@shared/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "../../db";
import type { AppError } from "../../errors";
import { storage } from "../index";
import { resetIntegrationDb, seedUser } from "./integrationDb";

/**
 * What an athlete may keep, against real Postgres: the caps are counted in SQL
 * and hold under a lock, neither of which a mocked database can show.
 */
describe("coaching material caps (real Postgres)", () => {
  const ALICE = "limits-alice";
  const BOB = "limits-bob";
  const OVER = { code: "COACHING_MATERIAL_LIMIT", status: 409 };

  beforeEach(async () => {
    await resetIntegrationDb();
    await seedUser(ALICE);
    await seedUser(BOB);
  });

  afterAll(async () => {
    await resetIntegrationDb();
  });

  const add = (userId: string, content = "Easy days easy.") =>
    storage.coaching.createCoachingMaterial({ userId, title: "Notes", content, type: "document" });

  /** Rows as an account may already hold them, written past the caps. */
  async function alreadyKeeps(userId: string, materials: number, charsEach: number) {
    const rows = Array.from({ length: materials }, () => ({
      userId,
      title: "Old",
      content: "x".repeat(charsEach),
    }));
    await db.insert(coachingMaterials).values(rows);
  }

  const countOf = async (userId: string) =>
    (await db.select().from(coachingMaterials).where(eq(coachingMaterials.userId, userId))).length;

  /** Resolves once this many connections are stuck behind another transaction's lock. */
  async function untilStuck(connections: number) {
    await vi.waitFor(
      async () => {
        const { rows } = await db.execute<{ stuck: number }>(
          sql`select count(*)::int as stuck from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`,
        );
        expect(rows[0].stuck).toBe(connections);
      },
      { timeout: 2_000 },
    );
  }

  /**
   * How an upload of Alice's ends, and a second write that starts while it is
   * half done. Just starting the two together proves nothing: the first has
   * committed before the second has a connection. An insert checks its user's
   * row, so holding that row stops the upload after it has counted what she
   * keeps and before it has added to it.
   */
  async function overlapping(upload: () => Promise<unknown>, second: () => Promise<unknown>) {
    const outcome = (write: Promise<unknown>) =>
      write.then(
        () => "kept",
        (error: AppError) => error.code,
      );
    const { outcomes } = await db.transaction(async (tx) => {
      await tx.select().from(users).where(eq(users.id, ALICE)).for("update");
      const first = outcome(upload());
      await untilStuck(1);
      const last = outcome(second());
      await untilStuck(2);
      return { outcomes: Promise.all([first, last]) };
    });
    return await outcomes;
  }

  it("refuses one material more than the cap, and only for that athlete", async () => {
    await alreadyKeeps(ALICE, MAX_COACHING_MATERIALS - 1, 10);

    await add(ALICE);
    await expect(add(ALICE)).rejects.toMatchObject(OVER);

    expect(await countOf(ALICE)).toBe(MAX_COACHING_MATERIALS);
    await expect(add(BOB)).resolves.toMatchObject({ userId: BOB });
  });

  it("refuses text that would pass the total, and takes text that just fits", async () => {
    await alreadyKeeps(ALICE, 1, MAX_COACHING_MATERIALS_TOTAL_CHARS - 5);

    await expect(add(ALICE, "123456")).rejects.toMatchObject(OVER);
    await expect(add(ALICE, "12345")).resolves.toMatchObject({ content: "12345" });
  });

  it("lets only one of two overlapping uploads through when there is room for one", async () => {
    await alreadyKeeps(ALICE, MAX_COACHING_MATERIALS - 1, 10);

    const outcomes = await overlapping(
      () => add(ALICE),
      () => add(ALICE),
    );

    expect(outcomes).toEqual(["kept", OVER.code]);
    expect(await countOf(ALICE)).toBe(MAX_COACHING_MATERIALS);
  });

  it("counts an upload still being written against an edit that overlaps it", async () => {
    await alreadyKeeps(ALICE, 1, MAX_COACHING_MATERIALS_TOTAL_CHARS - 10);
    const { id } = await add(ALICE, "1");

    // Nine characters are left. Either write adds five.
    const outcomes = await overlapping(
      () => add(ALICE, "12345"),
      () => storage.coaching.updateCoachingMaterial(id, { content: "123456" }, ALICE),
    );

    expect(outcomes).toEqual(["kept", OVER.code]);
  });

  it("counts an edit's growth, not its whole length", async () => {
    await alreadyKeeps(ALICE, 1, MAX_COACHING_MATERIALS_TOTAL_CHARS - 5);
    const { id } = await add(ALICE, "1234");
    const edit = (content: string) =>
      storage.coaching.updateCoachingMaterial(id, { content }, ALICE);

    await expect(edit("12345")).resolves.toMatchObject({ content: "12345" });
    await expect(edit("123456")).rejects.toMatchObject(OVER);
  });

  it("still lets an athlete who is over a cap shorten, rename and re-save what they have", async () => {
    // An emoji is one character to Postgres and two to JavaScript, so counting
    // the two sides differently would read an unchanged text as growth.
    const text = `${"x".repeat(MAX_COACHING_MATERIALS_TOTAL_CHARS)}🏃`;
    const [{ id }] = await db
      .insert(coachingMaterials)
      .values({ userId: ALICE, title: "Old", content: text })
      .returning({ id: coachingMaterials.id });
    const edit = (updates: { title?: string; content?: string }) =>
      storage.coaching.updateCoachingMaterial(id, updates, ALICE);

    await expect(edit({ content: text })).resolves.toMatchObject({ id });
    await expect(edit({ title: "Renamed" })).resolves.toMatchObject({ title: "Renamed" });
    await expect(edit({ content: "short" })).resolves.toMatchObject({ content: "short" });
  });

  it("answers an edit of another athlete's material as if it weren't there", async () => {
    const { id } = await add(BOB);

    await expect(
      storage.coaching.updateCoachingMaterial(id, { content: "x" }, ALICE),
    ).resolves.toBeUndefined();
    await expect(storage.coaching.getCoachingMaterial(id, BOB)).resolves.toMatchObject({
      content: "Easy days easy.",
    });
  });
});
