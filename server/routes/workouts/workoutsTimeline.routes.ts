import type { TimelineEntry } from "@shared/schema";
import { type Request, type Response, Router } from "express";

import { isAuthenticated } from "../../clerkAuth";
import { DEFAULT_TIMELINE_LIMIT, DEFAULT_TIMELINE_PAGE_SIZE } from "../../constants";
import { asyncHandler, parsePagination, rateLimiter } from "../../routeUtils";
import { withSessionDerivedFields } from "../../services/sessionDerivedFields";
import { withSessionEstimates } from "../../services/sessionEstimate/timelineSessionEstimates";
import { withCoachNotes } from "../../services/timelineCoachNotes";
import { storage } from "../../storage";
import { getUserId } from "../../types";

type TimelineQuery = { planId?: string; limit?: string; offset?: string; before?: string };
type TimelineRequest = Request<Record<string, never>, Record<string, never>, Record<string, never>, TimelineQuery>;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Cursor-paged timeline (P3). The body stays a plain `TimelineEntry[]`; when
 * older entries exist the exclusive date bound for the next page is surfaced
 * in the `X-Next-Cursor` header (same shape as `/chat/history`), and the
 * client echoes it back as `?before=`. The first page (no `before`) is
 * anchored on the athlete's today, see `TimelineStorage.getTimelinePage`.
 * `offset` is the pre-cursor contract and still windows the flat merge with
 * no cursor header, so nothing that sends it breaks. Upcoming planned entries
 * carry `sessionEstimate` (see withSessionEstimates), entries with notes
 * `coachNotes` (see withCoachNotes), and every entry its `dayKind`, with
 * `avgCadenceUnit` and `mafCompliance` where they apply (see
 * withSessionDerivedFields).
 */
/** What every page of entries gets before it is sent. */
async function enrich(
  userId: string,
  entries: TimelineEntry[],
  athleteRead: ReturnType<typeof storage.users.getUser>,
): Promise<TimelineEntry[]> {
  // ⚡ Bolt: one user-row read shared by both enrichers. Before, the estimate
  // step ran its own getUser, so any page with an upcoming planned day (most
  // first pages) ran the same `SELECT * FROM users WHERE id = $1` twice.
  const [estimated, athlete] = await Promise.all([withSessionEstimates(userId, entries, athleteRead), athleteRead]);
  return withSessionDerivedFields(withCoachNotes(estimated), athlete);
}

/**
 * ⚡ Bolt: start the athlete's `users` read alongside the timeline load
 * instead of after it. The row depends only on `userId`, and `enrich` always
 * needs it, so it used to add one sequential round trip after the three waves
 * of timeline queries. Now it overlaps them, which takes that round trip off
 * the critical path of every page without an upcoming plan day ("load older"
 * pages and athletes with no plan), where nothing else ran beside it. The
 * no-op catch only keeps a rejected read from going unhandled if the timeline
 * load throws first; `enrich` still awaits the original promise, so a failed
 * read fails the request exactly as before.
 */
function startAthleteRead(userId: string): ReturnType<typeof storage.users.getUser> {
  const read = Promise.resolve(storage.users.getUser(userId));
  read.catch(() => undefined);
  return read;
}

export function registerWorkoutTimelineRoutes(router: Router): void {
  router.get("/api/v1/timeline", isAuthenticated, rateLimiter("timeline", 60), asyncHandler(async (req: TimelineRequest, res: Response) => {
    const userId = getUserId(req);
    const { planId, before } = req.query;
    const pagination = parsePagination(req.query, res, { defaultLimit: DEFAULT_TIMELINE_PAGE_SIZE });
    if (!pagination) return;
    const limit = Math.min(pagination.limit, DEFAULT_TIMELINE_LIMIT);

    if (pagination.offset !== undefined) {
      const athleteRead = startAthleteRead(userId);
      const entries = await storage.timeline.getTimeline(userId, planId, limit, pagination.offset);
      res.json(await enrich(userId, entries, athleteRead));
      return;
    }
    if (before !== undefined && !ISO_DATE.test(before)) {
      res.status(400).json({ error: "Invalid before", code: "BAD_REQUEST" });
      return;
    }

    const athleteRead = startAthleteRead(userId);
    const page = await storage.timeline.getTimelinePage(userId, { planId, limit, before });
    if (page.nextCursor) res.setHeader("X-Next-Cursor", page.nextCursor);
    res.json(await enrich(userId, page.entries, athleteRead));
  }));
}
