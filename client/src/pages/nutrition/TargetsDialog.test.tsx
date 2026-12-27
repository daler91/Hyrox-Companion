import { calculateNutritionTarget } from "@shared/nutritionTargets";
import type { NutritionTarget } from "@shared/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api, type UserPreferences } from "@/lib/api";

import { TargetsDialog } from "./TargetsDialog";

vi.mock("@/lib/api", () => ({
  api: { nutrition: { setTarget: vi.fn() } },
  QUERY_KEYS: {
    nutritionTargets: ["/api/v1/nutrition/targets"],
    nutritionDayPrefix: ["/api/v1/nutrition/summary"],
    nutritionRangePrefix: ["/api/v1/nutrition/summary-range"],
    nutritionBlockPrefix: ["/api/v1/nutrition/block"],
    preferences: ["/api/v1/preferences"],
    trainingOverview: ["/api/v1/training-overview"],
  },
}));

const CURRENT: NutritionTarget = {
  id: "t1",
  userId: "u1",
  calories: 2000,
  proteinG: 150,
  carbG: null,
  fatG: null,
  periodizationEnabled: false,
  referenceUtss: null,
  carbGramsPerUtss: null,
  recoveryEnabled: false,
  recoveryProteinBumpFrac: null,
  preloadCarbGramsPerUtss: null,
  preloadDaysAhead: null,
  phaseAware: false,
  maxCarbDeltaG: null,
  effectiveFrom: "2026-06-01",
};

function renderDialog(
  current: NutritionTarget | null,
  onClose = vi.fn(),
  profile?: Partial<UserPreferences>,
  chronicAvg?: number,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  if (profile) queryClient.setQueryData(["/api/v1/preferences"], profile);
  if (chronicAvg != null) {
    queryClient.setQueryData(["/api/v1/training-overview"], { trainingLoad: { chronicAvg } });
  }
  const ui: ReactNode = <TargetsDialog open current={current} onClose={onClose} />;
  render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
  return { onClose };
}

describe("TargetsDialog", () => {
  beforeEach(() => vi.clearAllMocks());

  it("seeds fields from the current target and saves parsed values", async () => {
    const user = userEvent.setup();
    vi.mocked(api.nutrition.setTarget).mockResolvedValue(CURRENT);
    const { onClose } = renderDialog(CURRENT);

    expect(screen.getByTestId("input-target-calories")).toHaveValue(2000);

    await user.clear(screen.getByTestId("input-target-calories"));
    await user.type(screen.getByTestId("input-target-calories"), "2200");
    await user.click(screen.getByTestId("button-save-targets"));

    await waitFor(() => expect(api.nutrition.setTarget).toHaveBeenCalledTimes(1));
    expect(api.nutrition.setTarget).toHaveBeenCalledWith(
      expect.objectContaining({ calories: 2200, proteinG: 150, carbG: null, fatG: null }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("disables save when no field is set", () => {
    renderDialog(null);
    expect(screen.getByTestId("button-save-targets")).toBeDisabled();
  });

  it("persists the adaptive (recovery + phase) knobs when periodisation is on", async () => {
    const user = userEvent.setup();
    const periodized: NutritionTarget = {
      ...CURRENT,
      carbG: 250,
      periodizationEnabled: true,
      referenceUtss: 50,
      carbGramsPerUtss: 2.5,
      recoveryEnabled: true,
      phaseAware: true,
    };
    vi.mocked(api.nutrition.setTarget).mockResolvedValue(periodized);
    renderDialog(periodized);

    // Both the load and the adaptive toggles seed on from the saved target.
    expect(screen.getByTestId("switch-periodize")).toBeChecked();
    expect(screen.getByTestId("switch-adaptive")).toBeChecked();

    await user.click(screen.getByTestId("button-save-targets"));

    await waitFor(() => expect(api.nutrition.setTarget).toHaveBeenCalledTimes(1));
    expect(api.nutrition.setTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        periodizationEnabled: true,
        recoveryEnabled: true,
        phaseAware: true,
        preloadCarbGramsPerUtss: expect.any(Number),
        preloadDaysAhead: expect.any(Number),
      }),
    );
  });

  // CL33 (CODEBASE_ANALYSIS_2026-10-03): the slope, cap and pre-load derive
  // from the carb baseline, so a new baseline must not copy the old ones.
  it("re-bases the periodisation knobs onto a new carb baseline", async () => {
    const user = userEvent.setup();
    // The defaults for a 400 g baseline at the assumed 50 UTSS reference.
    const periodized: NutritionTarget = {
      ...CURRENT,
      carbG: 400,
      periodizationEnabled: true,
      referenceUtss: 50,
      carbGramsPerUtss: 4,
      recoveryEnabled: true,
      recoveryProteinBumpFrac: 0.15,
      preloadCarbGramsPerUtss: 2,
      preloadDaysAhead: 1,
      phaseAware: true,
      maxCarbDeltaG: 300,
    };
    vi.mocked(api.nutrition.setTarget).mockResolvedValue(periodized);
    renderDialog(periodized);

    await user.clear(screen.getByTestId("input-target-carbG"));
    await user.type(screen.getByTestId("input-target-carbG"), "150");
    await user.click(screen.getByTestId("button-save-targets"));

    await waitFor(() => {
      expect(api.nutrition.setTarget).toHaveBeenCalledTimes(1);
    });
    expect(api.nutrition.setTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        carbG: 150,
        referenceUtss: 50,
        carbGramsPerUtss: 1.5,
        preloadCarbGramsPerUtss: 0.8,
        maxCarbDeltaG: 112.5,
        recoveryProteinBumpFrac: 0.15,
        preloadDaysAhead: 1,
      }),
    );
  });

  // The placeholder reference saved without any history used to be kept as if it
  // were the athlete's own, however often the dialog was re-opened and saved.
  describe("a target scaled from the assumed typical day", () => {
    const ASSUMED: NutritionTarget = {
      ...CURRENT,
      carbG: 350,
      periodizationEnabled: true,
      referenceUtss: 50,
      carbGramsPerUtss: 3.5,
      recoveryEnabled: true,
      recoveryProteinBumpFrac: 0.15,
      preloadCarbGramsPerUtss: 1.8,
      preloadDaysAhead: 1,
      phaseAware: true,
      maxCarbDeltaG: 262.5,
    };

    async function save() {
      vi.mocked(api.nutrition.setTarget).mockResolvedValue(ASSUMED);
      await userEvent.setup().click(screen.getByTestId("button-save-targets"));
      await waitFor(() => {
        expect(api.nutrition.setTarget).toHaveBeenCalledTimes(1);
      });
      return vi.mocked(api.nutrition.setTarget).mock.calls[0][0];
    }

    it("is calibrated by saving again once there is training, and says so", async () => {
      renderDialog(ASSUMED, vi.fn(), undefined, 30);
      expect(screen.getByTestId("periodize-will-calibrate")).toBeInTheDocument();
      expect(screen.queryByTestId("periodize-reference-assumed")).not.toBeInTheDocument();

      expect(await save()).toMatchObject({
        carbG: 350,
        referenceUtss: 30,
        carbGramsPerUtss: 5.8,
        preloadCarbGramsPerUtss: 2.9,
      });
    });

    it("stays as it is while there is none", async () => {
      renderDialog(ASSUMED, vi.fn(), undefined, 0);
      expect(screen.queryByTestId("periodize-will-calibrate")).not.toBeInTheDocument();
      expect(screen.getByTestId("periodize-reference-assumed")).toBeInTheDocument();

      expect(await save()).toMatchObject({ referenceUtss: 50, carbGramsPerUtss: 3.5 });
    });

    it("says nothing of a target already calibrated, and keeps it", async () => {
      const measured = { ...ASSUMED, referenceUtss: 30, carbGramsPerUtss: 5.8 };
      renderDialog(measured, vi.fn(), undefined, 80);
      expect(screen.queryByTestId("periodize-will-calibrate")).not.toBeInTheDocument();

      expect(await save()).toMatchObject({ referenceUtss: 30, carbGramsPerUtss: 5.8 });
    });
  });

  // CL64 (CODEBASE_ANALYSIS_2026-10-03): a lose/gain goal with no rate set
  // calculates at onboarding's 0.25 kg/week, not at maintenance.
  describe("Calculate from profile", () => {
    const PROFILE: Partial<UserPreferences> = {
      bodyweightKg: 80,
      heightCm: 180,
      age: 30,
      gender: "male",
      activityLevel: "moderate",
      weightGoalDirection: "lose",
      weightGoalRateKgPerWeek: null,
    };
    const BODY = {
      bodyweightKg: 80,
      heightCm: 180,
      ageYears: 30,
      sex: "male",
      activityLevel: "moderate",
      goalDirection: "lose",
    } as const;

    /** Calculate from `profile` and return the calories field it fills. */
    async function calculateFrom(profile: Partial<UserPreferences>) {
      const user = userEvent.setup();
      renderDialog(null, vi.fn(), profile);
      await user.click(screen.getByTestId("button-calculate-targets"));
      return screen.getByTestId("input-target-calories");
    }

    it("applies onboarding's default rate to a lose goal with no rate", async () => {
      const onboarding = calculateNutritionTarget({ ...BODY, goalRateKgPerWeek: 0.25 });
      const maintenance = calculateNutritionTarget({ ...BODY, goalRateKgPerWeek: 0 });
      expect(onboarding.calories).toBeLessThan(maintenance.calories);

      expect(await calculateFrom(PROFILE)).toHaveValue(onboarding.calories);
    });

    it("treats a saved rate of 0 on a lose goal as unset, as onboarding does", async () => {
      const onboarding = calculateNutritionTarget({ ...BODY, goalRateKgPerWeek: 0.25 });
      expect(await calculateFrom({ ...PROFILE, weightGoalRateKgPerWeek: 0 })).toHaveValue(
        onboarding.calories,
      );
    });

    it("keeps a saved rate", async () => {
      const saved = calculateNutritionTarget({ ...BODY, goalRateKgPerWeek: 0.5 });
      expect(await calculateFrom({ ...PROFILE, weightGoalRateKgPerWeek: 0.5 })).toHaveValue(
        saved.calories,
      );
    });

    it("calculates maintenance with no rate for a maintain goal", async () => {
      const maintenance = calculateNutritionTarget({
        ...BODY,
        goalDirection: "maintain",
        goalRateKgPerWeek: 0,
      });
      expect(await calculateFrom({ ...PROFILE, weightGoalDirection: "maintain" })).toHaveValue(
        maintenance.calories,
      );
    });
  });
});
