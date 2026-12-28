import { dayDiff, planWeekOneMonday, weekdayName } from "@shared/dateUtils";
import { planDays, trainingPlans } from "@shared/schema";
import { eq } from "drizzle-orm";

import type { DbExecutor } from "../db";

/** Where a session sits in its plan: the week and weekday schedulePlan lays it out from. */
export interface PlanSlot {
  readonly weekNumber: number;
  readonly dayName: string;
}

/**
 * The plan week and weekday `date` falls in: schedulePlan's layout run
 * backwards. schedulePlan puts week W's session for a weekday on week 1's
 * Monday (the plan's start date), plus W minus the first week in weeks, plus
 * that weekday; so a session on `date` belongs to that date's week and
 * weekday. A date before week 1 counts as week 1.
 */
export function planSlotFor(planStartDate: string, firstWeek: number, date: string): PlanSlot {
  const weeksIn = Math.floor(dayDiff(planWeekOneMonday(planStartDate), date) / 7);
  return { weekNumber: firstWeek + Math.max(0, weeksIn), dayName: weekdayName(date) };
}

/** A plan day as its place in the plan is worked out from: its week, and its date if it has one. */
interface PlacedDay {
  readonly weekNumber: number | null;
  readonly scheduledDate: string | null;
}

/**
 * The number of the plan's first week, the one that starts on `weekOneMonday`:
 * what most of the scheduled days agree on, each day's own week less the weeks
 * since that Monday.
 *
 * Not simply the lowest week number left. The plan's start date stays where it
 * is when days are deleted, so with week 1's only session gone the lowest is 2,
 * and every session moved after that was filed a week too late: one moved
 * inside week 2 read "Week 3". The lowest number only answers for a plan with
 * nothing on the calendar from week 1 on.
 */
function firstPlanWeek(weekOneMonday: string, days: readonly PlacedDay[]): number {
  const votes = new Map<number, number>();
  let lowest = Infinity;
  for (const { weekNumber, scheduledDate } of days) {
    if (weekNumber === null) continue;
    lowest = Math.min(lowest, weekNumber);
    if (scheduledDate === null || scheduledDate < weekOneMonday) continue;
    const first = weekNumber - Math.floor(dayDiff(weekOneMonday, scheduledDate) / 7);
    votes.set(first, (votes.get(first) ?? 0) + 1);
  }
  const agreed = [...votes].sort(([a, votesA], [b, votesB]) => votesB - votesA || a - b).at(0);
  if (agreed) return Math.max(1, agreed[0]);
  return Number.isFinite(lowest) ? lowest : 1;
}

/**
 * The week and weekday a write that gives a plan day `scheduledDate` must set
 * with it (see planSlotFor), or undefined when it sets no date, clears the
 * date, or the plan has never been scheduled.
 *
 * Moves used to change the date alone, which left a session filed under the
 * week it came from: the timeline showed "Week 6" between two week-5 days, the
 * workout engine read the old week's plan phase, and rescheduling the plan put
 * the session back in its old slot.
 */
export async function planSlotForMove(
  executor: DbExecutor,
  planId: string,
  scheduledDate: string | null | undefined,
): Promise<PlanSlot | undefined> {
  if (typeof scheduledDate !== "string") return undefined;
  const days = await executor
    .select({
      startDate: trainingPlans.startDate,
      weekNumber: planDays.weekNumber,
      scheduledDate: planDays.scheduledDate,
    })
    .from(trainingPlans)
    .leftJoin(planDays, eq(planDays.planId, trainingPlans.id))
    .where(eq(trainingPlans.id, planId));
  const startDate = days.at(0)?.startDate;
  if (!startDate) return undefined;
  return planSlotFor(startDate, firstPlanWeek(planWeekOneMonday(startDate), days), scheduledDate);
}
