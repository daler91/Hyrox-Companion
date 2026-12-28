import type { TimelineEntry } from "@shared/schema";

import type { FieldSource } from "./types";

/** Two parts of one workout, or one session that was recorded twice. */
export type CombineKind = "parts" | "sameSession";

/** A workout a device sync created, as opposed to one the athlete logged. */
function isImport(entry: TimelineEntry): boolean {
  return entry.source != null && entry.source !== "manual";
}

/**
 * The answer the dialog starts with. None once an import is involved: a run
 * typed in and recorded is one session, a recorded run and a typed lift are
 * two, and a wrong guess would double or drop half of the training.
 */
export function initialKind(entry1: TimelineEntry, entry2: TimelineEntry): CombineKind | null {
  return isImport(entry1) || isImport(entry2) ? null : "parts";
}

/** Which of the two the athlete wrote: the first, unless only the second is theirs. */
function athletesOwn(entry1: TimelineEntry, entry2: TimelineEntry): "entry1" | "entry2" {
  return isImport(entry1) && !isImport(entry2) ? "entry2" : "entry1";
}

/** What a text field starts as, until the athlete picks. */
export function defaultSource(
  kind: CombineKind | null,
  entry1: TimelineEntry,
  entry2: TimelineEntry,
  read: (entry: TimelineEntry) => string | null | undefined,
): FieldSource {
  if (kind !== "sameSession") return "both";
  const own = athletesOwn(entry1, entry2);
  // An import's "Run" adds nothing to the athlete's description of it.
  const ownText = read(own === "entry1" ? entry1 : entry2);
  return ownText ? own : "both";
}

/**
 * A figure of the combined workout: added up for two parts, and for one
 * session the athlete's own, or the recording's where they left it empty (as
 * the server works out the rest: server/services/combinedMetrics.ts).
 */
export function combinedAmount(
  kind: CombineKind,
  entry1: TimelineEntry,
  entry2: TimelineEntry,
  read: (entry: TimelineEntry) => number | null | undefined,
): number {
  if (kind === "parts") return (read(entry1) ?? 0) + (read(entry2) ?? 0);
  const [own, other] =
    athletesOwn(entry1, entry2) === "entry1" ? [entry1, entry2] : [entry2, entry1];
  return read(own) || read(other) || 0;
}
