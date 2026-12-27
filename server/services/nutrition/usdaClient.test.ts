import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../env", () => ({ env: { USDA_API_KEY: "test-key" } }));

// httpRetry mocked to strip backoff delays (manual mock in __mocks__/httpRetry).
vi.mock("../../utils/httpRetry");

import { env } from "../../env";
import { errResponse, ok as okResponse } from "./httpClientTestSupport";
import {
  fetchUsdaFoodById,
  fetchUsdaFoodDetail,
  mapUsdaSearchFood,
  searchUsdaFoods,
} from "./usdaClient";

describe("mapUsdaSearchFood", () => {
  it("maps a Foundation food's per-100g nutrients", () => {
    const mapped = mapUsdaSearchFood({
      fdcId: 100,
      description: "Banana, raw",
      // Real USDA search shape: the macro identifier lives in `nutrientId`
      // (1008, 1003, …); `nutrientNumber` is a different legacy code ("208", …).
      foodNutrients: [
        { nutrientId: 1008, nutrientNumber: "208", unitName: "KCAL", value: 89 },
        { nutrientId: 1003, nutrientNumber: "203", value: 1.1 },
        { nutrientId: 1005, nutrientNumber: "205", value: 22.8 },
        { nutrientId: 1004, nutrientNumber: "204", value: 0.3 },
        { nutrientId: 1079, nutrientNumber: "291", value: 2.6 },
      ],
      servingSize: 118,
      servingSizeUnit: "g",
    });
    expect(mapped).toMatchObject({
      source: "usda",
      sourceId: "100",
      name: "Banana, raw",
      brand: null,
      caloriesPer100g: 89,
      proteinPer100g: 1.1,
      carbPer100g: 22.8,
      fatPer100g: 0.3,
      fiberPer100g: 2.6,
      servingSizeG: 118,
    });
  });

  it("derives per-100g from Branded labelNutrients when foodNutrients is empty", () => {
    const mapped = mapUsdaSearchFood({
      fdcId: 200,
      description: "Protein Bar",
      brandOwner: "Acme",
      foodNutrients: [],
      servingSize: 30,
      servingSizeUnit: "g",
      labelNutrients: { calories: { value: 150 }, protein: { value: 30 } },
    });
    expect(mapped?.brand).toBe("Acme");
    expect(mapped?.caloriesPer100g).toBeCloseTo(500); // 150 / 30 * 100
    expect(mapped?.proteinPer100g).toBeCloseTo(100);
  });

  it("reads kcal (1008) but never the kJ duplicate (1062)", () => {
    expect(
      mapUsdaSearchFood({
        fdcId: 1,
        description: "x",
        foodNutrients: [{ nutrientId: 1062, nutrientNumber: "268", unitName: "kJ", value: 372 }],
      })?.caloriesPer100g,
    ).toBeNull();
    expect(
      mapUsdaSearchFood({
        fdcId: 1,
        description: "x",
        foodNutrients: [{ nutrientId: 1008, nutrientNumber: "208", unitName: "kcal", value: 89 }],
      })?.caloriesPer100g,
    ).toBe(89);
  });

  it("returns null per-nutrient when missing and null for an unusable record", () => {
    expect(
      mapUsdaSearchFood({ fdcId: 1, description: "x", foodNutrients: [] })?.proteinPer100g,
    ).toBeNull();
    expect(mapUsdaSearchFood({ description: "no id" })).toBeNull();
  });

  it("converts serving units to grams and skips volume units", () => {
    expect(
      mapUsdaSearchFood({
        fdcId: 1,
        description: "x",
        servingSize: 1,
        servingSizeUnit: "oz",
        foodNutrients: [],
      })?.servingSizeG,
    ).toBeCloseTo(28.349523125);
    expect(
      mapUsdaSearchFood({
        fdcId: 1,
        description: "x",
        servingSize: 100,
        servingSizeUnit: "ml",
        foodNutrients: [],
      })?.servingSizeG,
    ).toBeNull();
  });
});

describe("searchUsdaFoods", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    (env as { USDA_API_KEY?: string }).USDA_API_KEY = "test-key";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns [] without calling the API when no key is configured", async () => {
    (env as { USDA_API_KEY?: string }).USDA_API_KEY = undefined;
    const result = await searchUsdaFoods("banana");
    expect(result).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps a successful response", async () => {
    fetchMock.mockResolvedValue(
      okResponse({
        foods: [
          {
            fdcId: 1,
            description: "Banana",
            foodNutrients: [
              { nutrientId: 1008, nutrientNumber: "208", unitName: "kcal", value: 89 },
            ],
          },
        ],
      }),
    );
    const result = await searchUsdaFoods("banana");
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ sourceId: "1", name: "Banana", caloriesPer100g: 89 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("requires all query words for precision (requireAllWords)", async () => {
    fetchMock.mockResolvedValue(okResponse({ foods: [] }));
    await searchUsdaFoods("greek yogurt");
    const init = fetchMock.mock.calls[0][1] as { body: string };
    expect(JSON.parse(init.body)).toMatchObject({ requireAllWords: true, pageSize: 25 });
  });

  it("retries a 429 then succeeds", async () => {
    fetchMock
      .mockResolvedValueOnce(errResponse(429))
      .mockResolvedValueOnce(okResponse({ foods: [] }));
    const result = await searchUsdaFoods("x");
    expect(result).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws (without retrying) on a non-retryable 4xx", async () => {
    fetchMock.mockResolvedValue(errResponse(400));
    await expect(searchUsdaFoods("x")).rejects.toThrow(/HTTP 400/);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("retries transient network errors then gives up", async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
    await expect(searchUsdaFoods("x")).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(3); // initial + 2 retries
  });
});

describe("fetchUsdaFoodDetail", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    (env as { USDA_API_KEY?: string }).USDA_API_KEY = "test-key";
  });
  afterEach(() => vi.unstubAllGlobals());

  const detail = okResponse;

  it("maps foodPortions to label + grams (label precedence; skips no-gram)", async () => {
    fetchMock.mockResolvedValue(
      detail({
        foodPortions: [
          { gramWeight: 240, portionDescription: "1 cup" },
          { gramWeight: 30, amount: 1, measureUnit: { name: "tablespoon" } },
          { gramWeight: 0, portionDescription: "skip me" },
        ],
      }),
    );
    expect((await fetchUsdaFoodDetail("123"))?.portions).toEqual([
      { label: "1 cup", grams: 240 },
      { label: "1 tablespoon", grams: 30 },
    ]);
  });

  // One ounce logged three: SR Legacy foods put the unit in the modifier, and
  // its amount was dropped.
  it("keeps a portion's amount wherever USDA puts the unit", async () => {
    const undetermined = { id: 9999, name: "undetermined" };
    fetchMock.mockResolvedValue(
      detail({
        foodPortions: [
          { gramWeight: 85, amount: 3, modifier: "oz", measureUnit: undetermined },
          { gramWeight: 58, amount: 0.5, modifier: "cup", measureUnit: undetermined },
          { gramWeight: 165, amount: 1, modifier: "sliced", measureUnit: { name: "cup" } },
          // Survey foods: the words say it all, and the modifier is a code.
          { gramWeight: 101, portionDescription: "1 small", modifier: "61667" },
          { gramWeight: 12, amount: 1, modifier: "61667", measureUnit: undetermined },
          { gramWeight: 28, modifier: "slice", measureUnit: undetermined },
        ],
      }),
    );
    expect((await fetchUsdaFoodDetail("123"))?.portions).toEqual([
      { label: "3 oz", grams: 85 },
      { label: "0.5 cup", grams: 58 },
      { label: "1 cup sliced", grams: 165 },
      { label: "1 small", grams: 101 },
      { label: "slice", grams: 28 },
    ]);
  });

  it("returns no portions when the food has none", async () => {
    fetchMock.mockResolvedValue(detail({}));
    expect((await fetchUsdaFoodDetail("123"))?.portions).toEqual([]);
  });

  // PF11 (CODEBASE_ANALYSIS_2026-10-03): portions and micros used to be two
  // requests for the same URL.
  it("maps the food and its portions from one request", async () => {
    fetchMock.mockResolvedValue(
      detail({
        fdcId: 123,
        description: "Granola bar",
        foodNutrients: [{ nutrient: { id: 1093, unitName: "MG" }, amount: 79 }],
        foodPortions: [{ gramWeight: 40, portionDescription: "1 bar" }],
      }),
    );
    const result = await fetchUsdaFoodDetail("123");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result?.portions).toEqual([{ label: "1 bar", grams: 40 }]);
    expect(result?.food).toMatchObject({ source: "usda", sourceId: "123", name: "Granola bar" });
    expect(result?.food?.micros).toMatchObject({ sodium: 79 });
  });

  it("returns null on API error (best-effort)", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({}),
      headers: { get: () => null },
    });
    expect(await fetchUsdaFoodDetail("123")).toBeNull();
  });

  it("returns null when no API key is configured", async () => {
    (env as { USDA_API_KEY?: string }).USDA_API_KEY = undefined;
    expect(await fetchUsdaFoodDetail("123")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("fetchUsdaFoodById", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    (env as { USDA_API_KEY?: string }).USDA_API_KEY = "test-key";
  });
  afterEach(() => vi.unstubAllGlobals());

  const detail = okResponse;

  it("maps the detail endpoint's nested nutrients, including micros", async () => {
    fetchMock.mockResolvedValue(
      detail({
        fdcId: 123,
        description: "Spinach, raw",
        foodNutrients: [
          { nutrient: { id: 1008, unitName: "KCAL" }, amount: 23 },
          { nutrient: { id: 1003, unitName: "G" }, amount: 2.9 },
          { nutrient: { id: 1093, unitName: "MG" }, amount: 79 },
        ],
      }),
    );
    const m = await fetchUsdaFoodById("123");
    expect(m).toMatchObject({
      source: "usda",
      sourceId: "123",
      name: "Spinach, raw",
      caloriesPer100g: 23,
      proteinPer100g: 2.9,
    });
    expect(m?.micros).toMatchObject({ sodium: 79 });
  });

  it("returns null without an API key (no call)", async () => {
    (env as { USDA_API_KEY?: string }).USDA_API_KEY = undefined;
    expect(await fetchUsdaFoodById("123")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns null on an API error (best-effort)", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({}),
      headers: { get: () => null },
    });
    expect(await fetchUsdaFoodById("123")).toBeNull();
  });
});
