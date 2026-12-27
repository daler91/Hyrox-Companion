import { env } from "../../env";
import { retryWithJitter, throwIfRetryableStatus } from "../../utils/httpRetry";
import { MICRO_DEFS } from "./micros";
import type { MappedFood } from "./types";
import { OZ_TO_GRAMS } from "./utils";

/**
 * USDA FoodData Central client. Turns a search term into a list of foods whose
 * macros are normalized to a PER-100-GRAM basis, ready to cache in the `foods`
 * table. This is the single place USDA's response shape and nutrient numbering
 * is interpreted — keep all of that here so a mis-scaling bug has one home.
 *
 * The AI architecture rule (BRD §7) does not apply here — these are real,
 * lab-verified numbers from USDA, not generated values.
 */

const FDC_SEARCH_URL = "https://api.nal.usda.gov/fdc/v1/foods/search";
const FDC_DETAIL_URL = "https://api.nal.usda.gov/fdc/v1/food";
const USDA_TIMEOUT_MS = 8_000;
const USDA_PAGE_SIZE = 25;

// USDA nutrient IDs — the `nutrientId` field in the API (e.g. 1008 for Energy),
// NOT the legacy nutrient *number* (Energy's number is "208"). The search
// response carries both, and we key off the id. Energy has several encodings:
// 1008 is the classic kcal; 2047/2048 are Atwater kcal on Foundation foods.
// 1062 (kJ) is deliberately absent so kilojoules are never read as calories.
const ENERGY_KCAL_IDS = ["1008", "2047", "2048"];
const PROTEIN_ID = "1003";
const CARB_ID = "1005";
const FAT_ID = "1004";
const FIBER_ID = "1079";

export interface UsdaFoodMapped {
  source: "usda";
  sourceId: string;
  name: string;
  brand: string | null;
  servingSizeG: number | null;
  caloriesPer100g: number | null;
  proteinPer100g: number | null;
  carbPer100g: number | null;
  fatPer100g: number | null;
  fiberPer100g: number | null;
  micros: Record<string, number> | null;
}

interface UsdaNutrient {
  // Search endpoint (flattened): nutrientId / value / unitName.
  nutrientId?: number | string;
  nutrientNumber?: string | number;
  unitName?: string;
  value?: number;
  // Detail endpoint (nested): nutrient.{id,unitName} + amount.
  nutrient?: { id?: number | string; unitName?: string };
  amount?: number;
}

interface UsdaLabelNutrient {
  value?: number;
}

interface UsdaSearchFood {
  fdcId?: number;
  description?: string;
  brandOwner?: string;
  brandName?: string;
  servingSize?: number;
  servingSizeUnit?: string;
  foodNutrients?: UsdaNutrient[];
  labelNutrients?: {
    calories?: UsdaLabelNutrient;
    protein?: UsdaLabelNutrient;
    carbohydrates?: UsdaLabelNutrient;
    fat?: UsdaLabelNutrient;
    fiber?: UsdaLabelNutrient;
  };
}

interface UsdaSearchResponse {
  foods?: UsdaSearchFood[];
}

// USDA returns nutrients in two shapes: the search endpoint flattens
// id/value/unit onto the entry, while the detail endpoint nests them under
// `nutrient` with the value in `amount`. Read through both so one matcher works.
function readId(n: UsdaNutrient): string {
  return String(n.nutrientId ?? n.nutrient?.id ?? "");
}
function readUnit(n: UsdaNutrient): string {
  return (n.unitName ?? n.nutrient?.unitName ?? "").toLowerCase();
}
function readValue(n: UsdaNutrient): number | null {
  if (typeof n.value === "number") return n.value;
  if (typeof n.amount === "number") return n.amount;
  return null;
}

type NutrientIndex = Map<string, UsdaNutrient[]>;

// A USDA food response is mapped through ~19 findNutrient() lookups (5 macro
// fields + 14 MICRO_DEFS), each previously doing its own O(N) linear scan over
// `foodNutrients` — Foundation foods report 100+ entries, so per food this was
// O(19*N). Building a nutrientId -> entries index once per food turns every
// lookup into an O(1) Map.get() (plus O(k) for same-id duplicates, k is
// almost always 1), dropping the per-food cost to O(N + 19) ≈ O(N).
function buildNutrientIndex(nutrients: UsdaNutrient[]): NutrientIndex {
  const index: NutrientIndex = new Map();
  for (const n of nutrients) {
    const id = readId(n);
    const bucket = index.get(id);
    if (bucket) bucket.push(n);
    else index.set(id, [n]);
  }
  return index;
}

/** Find the first nutrient matching one of `ids`, optionally unit-filtered. */
function findNutrient(
  index: NutrientIndex,
  ids: string[],
  opts: { unit?: string } = {},
): number | null {
  for (const id of ids) {
    const bucket = index.get(id);
    if (!bucket) continue;
    for (const n of bucket) {
      const value = readValue(n);
      if (value !== null && (!opts.unit || readUnit(n) === opts.unit)) return value;
    }
  }
  return null;
}

/**
 * Per-100g micronutrient map (FR-5.1). Each value is read unit-filtered to the
 * micro's expected USDA unit (mg or µg), so the stored value is already in the
 * micro's display unit (µg === mcg) with no conversion. Micros absent from this
 * food are omitted (not zeroed).
 */
function extractMicros(index: NutrientIndex): Record<string, number> | null {
  const micros: Record<string, number> = {};
  for (const def of MICRO_DEFS) {
    const value = findNutrient(index, [def.usdaId], { unit: def.usdaUnit });
    if (value !== null && value >= 0) micros[def.key] = value;
  }
  return Object.keys(micros).length > 0 ? micros : null;
}

/** Convert a USDA serving size to grams. Volume units (ml/l) are skipped in Phase 1. */
function servingToGrams(size?: number, unit?: string): number | null {
  if (typeof size !== "number" || !unit) return null;
  switch (unit.toLowerCase()) {
    case "g":
    case "gram":
    case "grams":
      return size;
    case "mg":
      return size / 1000;
    case "kg":
      return size * 1000;
    case "oz":
      return size * OZ_TO_GRAMS;
    case "lb":
      return size * 453.59237;
    default:
      return null;
  }
}

/**
 * Branded foods occasionally omit per-100g `foodNutrients` but carry
 * `labelNutrients` (per serving). When that happens and we know the serving in
 * grams, derive per-100g = labelValue / servingG * 100. Per-field, so it only
 * fills gaps the per-100g path left null.
 */
function withLabelFallback(mapped: UsdaFoodMapped, raw: UsdaSearchFood): UsdaFoodMapped {
  const label = raw.labelNutrients;
  const serving = mapped.servingSizeG;
  if (!label || !serving || serving <= 0) return mapped;
  const per100 = (n?: UsdaLabelNutrient): number | null =>
    typeof n?.value === "number" ? (n.value / serving) * 100 : null;
  return {
    ...mapped,
    caloriesPer100g: mapped.caloriesPer100g ?? per100(label.calories),
    proteinPer100g: mapped.proteinPer100g ?? per100(label.protein),
    carbPer100g: mapped.carbPer100g ?? per100(label.carbohydrates),
    fatPer100g: mapped.fatPer100g ?? per100(label.fat),
    fiberPer100g: mapped.fiberPer100g ?? per100(label.fiber),
  };
}

/** Map one USDA search result into our per-100g shape, or null if unusable. */
export function mapUsdaSearchFood(raw: UsdaSearchFood): UsdaFoodMapped | null {
  if (typeof raw.fdcId !== "number" || typeof raw.description !== "string") return null;
  const nutrients = Array.isArray(raw.foodNutrients) ? raw.foodNutrients : [];
  const index = buildNutrientIndex(nutrients);
  const mapped: UsdaFoodMapped = {
    source: "usda",
    sourceId: String(raw.fdcId),
    name: raw.description,
    brand: raw.brandOwner ?? raw.brandName ?? null,
    servingSizeG: servingToGrams(raw.servingSize, raw.servingSizeUnit),
    caloriesPer100g: findNutrient(index, ENERGY_KCAL_IDS, { unit: "kcal" }),
    proteinPer100g: findNutrient(index, [PROTEIN_ID]),
    carbPer100g: findNutrient(index, [CARB_ID]),
    fatPer100g: findNutrient(index, [FAT_ID]),
    fiberPer100g: findNutrient(index, [FIBER_ID]),
    micros: extractMicros(index),
  };
  return withLabelFallback(mapped, raw);
}

/**
 * Search USDA FoodData Central. Returns [] (no network call) when no API key is
 * configured, so the caller degrades to locally-cached foods (NFR-5). Retries
 * transient 429/5xx/network errors; a non-transient failure propagates so the
 * orchestrator can flag `apiDegraded`.
 */
export async function searchUsdaFoods(
  query: string,
  opts: { signal?: AbortSignal } = {},
): Promise<UsdaFoodMapped[]> {
  const apiKey = env.USDA_API_KEY;
  if (!apiKey) return [];

  const url = `${FDC_SEARCH_URL}?api_key=${encodeURIComponent(apiKey)}`;
  const body = JSON.stringify({
    query,
    dataType: ["Foundation", "SR Legacy", "Branded"],
    pageSize: USDA_PAGE_SIZE,
    // Require every query word in the food's description so a broad full-text match
    // (e.g. "banana" hitting "smoothie, contains banana") doesn't return off-topic
    // foods. The orchestrator's relevance gate + ranking then refine name/brand fit.
    requireAllWords: true,
  });

  const raw = await retryWithJitter(
    async () => {
      // Fresh timeout per attempt; combine with any caller-supplied signal.
      const timeout = AbortSignal.timeout(USDA_TIMEOUT_MS);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal,
      });
      throwIfRetryableStatus(res);
      if (!res.ok) {
        throw new Error(`USDA search failed with HTTP ${res.status}`);
      }
      return (await res.json()) as UsdaSearchResponse;
    },
    { retries: 2, label: "usda" },
  );

  const foods = Array.isArray(raw.foods) ? raw.foods : [];
  return foods.map(mapUsdaSearchFood).filter((f): f is UsdaFoodMapped => f !== null);
}

// USDA food-detail portions (FR-2.4): "1 cup" → grams. Only the /food/{id}
// detail endpoint (format=full) carries foodPortions; the search endpoint doesn't.

interface UsdaFoodPortion {
  amount?: number;
  gramWeight?: number;
  modifier?: string;
  portionDescription?: string;
  measureUnit?: { name?: string };
}

interface UsdaDetailBody {
  foodPortions?: UsdaFoodPortion[];
}

/**
 * GET the /food/{fdcId} detail endpoint (format=full) with the shared
 * per-attempt timeout + transient retry, parsing the body as `T`. Returns null
 * (no network call) when no API key is configured; any other failure propagates
 * for the caller's best-effort catch.
 */
async function fetchUsdaDetail<T>(fdcId: string, opts: { signal?: AbortSignal }): Promise<T | null> {
  const apiKey = env.USDA_API_KEY;
  if (!apiKey) return null;
  const url = `${FDC_DETAIL_URL}/${encodeURIComponent(fdcId)}?api_key=${encodeURIComponent(apiKey)}&format=full`;

  return retryWithJitter(
    async () => {
      const timeout = AbortSignal.timeout(USDA_TIMEOUT_MS);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      const res = await fetch(url, { signal });
      throwIfRetryableStatus(res);
      if (!res.ok) throw new Error(`USDA detail failed with HTTP ${res.status}`);
      return (await res.json()) as T;
    },
    { retries: 1, label: "usda-detail" },
  );
}

/**
 * What a portion's grams weigh, quantity included. Survey foods say it in full
 * in `portionDescription` ("1 cup"), with a numeric code for a modifier. The
 * others send an `amount` beside a unit, and SR Legacy foods put that unit in
 * the modifier: 3 "oz" at 85 g, which lost its 3 and read "oz = 85 g".
 */
function portionLabel(p: UsdaFoodPortion): string | null {
  const description = p.portionDescription?.trim();
  if (description) return description;
  const unit = p.measureUnit?.name?.trim() ?? "";
  const modifier = p.modifier?.trim() ?? "";
  const measure = [
    unit.toLowerCase() === "undetermined" ? "" : unit,
    /^\d+$/u.test(modifier) ? "" : modifier,
  ]
    .filter(Boolean)
    .join(" ");
  if (!measure) return null;
  return typeof p.amount === "number" && p.amount > 0 ? `${p.amount} ${measure}` : measure;
}

/** A detail response's named portions, e.g. "1 cup" → grams; skips any without a positive weight or a label. */
function mapUsdaPortions(raw: UsdaDetailBody): { label: string; grams: number }[] {
  const portions = Array.isArray(raw.foodPortions) ? raw.foodPortions : [];
  const out: { label: string; grams: number }[] = [];
  for (const portion of portions) {
    const grams = portion.gramWeight;
    if (typeof grams !== "number" || !Number.isFinite(grams) || grams <= 0) continue;
    const label = portionLabel(portion);
    if (label) out.push({ label, grams });
  }
  return out;
}

/** What one read of a food's detail endpoint gives the food-detail open. */
export interface UsdaFoodDetail {
  /** The food in our per-100g shape, micros included; null if the body was unusable. */
  food: MappedFood | null;
  /** Its named portions; [] when it has none, which is common for Branded foods. */
  portions: { label: string; grams: number }[];
}

/**
 * Read a USDA food's detail once for both things the food-detail open
 * backfills: named portions and the full micronutrient set. Fetching them
 * separately sent the same request twice. PF11 (CODEBASE_ANALYSIS_2026-10-03)
 * Best-effort: null on any error or a key-less config, so the caller can tell
 * "USDA did not answer" from "USDA has no portions or micros for this food".
 */
export async function fetchUsdaFoodDetail(
  fdcId: string,
  opts: { signal?: AbortSignal } = {},
): Promise<UsdaFoodDetail | null> {
  try {
    const raw = await fetchUsdaDetail<UsdaSearchFood & UsdaDetailBody>(fdcId, opts);
    if (!raw) return null; // key-less config
    return { food: mapUsdaSearchFood(raw), portions: mapUsdaPortions(raw) };
  } catch {
    return null;
  }
}

/**
 * Fetch a single USDA food's full detail by fdcId and map to our per-100g shape.
 * The detail endpoint carries a far richer `foodNutrients` set than search
 * (notably most micronutrients), so this backs both micro enrichment (FR-5.1, on
 * food-detail open) and the cache-staleness refresh. Best-effort: null on any
 * error or a key-less config. Reuses `mapUsdaSearchFood` — its nutrient reader
 * already reads through the detail endpoint's nested `nutrient`/`amount` shape.
 */
export async function fetchUsdaFoodById(
  fdcId: string,
  opts: { signal?: AbortSignal } = {},
): Promise<MappedFood | null> {
  try {
    const raw = await fetchUsdaDetail<UsdaSearchFood>(fdcId, opts);
    return raw ? mapUsdaSearchFood(raw) : null;
  } catch {
    return null;
  }
}
