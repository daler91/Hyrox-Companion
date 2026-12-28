-- A plan day the athlete skipped and later put a workout on stayed skipped:
-- done on the timeline, which shows the workout, and skipped in every weekly
-- count and streak. A workout on the day now completes it
-- (server/storage/planDayStatus.ts); this moves the days already stored that
-- way, and drops the reason for a skip that didn't happen.
--
-- Safe to run again: a day it has moved is no longer skipped.
UPDATE "plan_days" d
SET "status" = 'completed', "skip_reason" = NULL
WHERE d.status = 'skipped'
  AND EXISTS (SELECT 1 FROM "workout_logs" l WHERE l.plan_day_id = d.id);
