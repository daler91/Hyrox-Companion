import type { FuellingRangeResponse } from "@shared/schema";
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { api, QUERY_KEYS } from "@/lib/api";

// ⚡ Bolt: the Timeline only needs this one query. It lives apart from
// `./useNutrition` so the Timeline route doesn't download the rest of that
// module (about 19 kB of source: every Nutrition query and mutation). The
// Nutrition route still gets it through the `./useNutrition` re-export.

/**
 * Per-day fuelling progress over a date range, for the Timeline home-screen chips
 * (Phase 2). One request for the rows on screen. `refetchOnMount` keeps the
 * chips fresh when returning to the Timeline after logging elsewhere. The range
 * moves as the athlete scrolls (PF7, CODEBASE_ANALYSIS_2026-10-03), so the last
 * range's days stay up while the next loads rather than every chip blinking out.
 */
export function useFuellingRange(from: string, to: string, enabled = true) {
  return useQuery<FuellingRangeResponse>({
    queryKey: QUERY_KEYS.nutritionRange(from, to),
    queryFn: () => api.nutrition.getFuellingRange(from, to),
    enabled: enabled && from.length > 0 && to.length > 0,
    staleTime: 60_000,
    refetchOnMount: true,
    placeholderData: keepPreviousData,
  });
}
