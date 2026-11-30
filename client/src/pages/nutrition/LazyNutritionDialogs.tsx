import { type ComponentProps, type ReactNode, Suspense, useState } from "react";

import { FeatureErrorBoundaryWrapper } from "@/components/FeatureErrorBoundaryWrapper";
import { lazyWithReload } from "@/lib/lazyWithReload";

// Perf: the Nutrition page always mounts these four editors closed. They are
// opened rarely (setting targets, creating a custom food or recipe), but a
// static import put them and `macroTargetForm` (~40 kB of source) in the
// Nutrition route chunk on every visit. Lazy-loading them moves that code into
// chunks fetched on first open. The everyday flows (LogFoodDialog, barcode,
// describe/review meal) stay eager. See the 2026-11-28 entry in .jules/bolt.md.
const TargetsDialog = lazyWithReload(() =>
  import("./TargetsDialog").then((m) => ({ default: m.TargetsDialog })),
);
const MealTargetDialog = lazyWithReload(() =>
  import("./MealTargetDialog").then((m) => ({ default: m.MealTargetDialog })),
);
const RecipeBuilderDialog = lazyWithReload(() =>
  import("./RecipeBuilderDialog").then((m) => ({ default: m.RecipeBuilderDialog })),
);
const CustomFoodDialog = lazyWithReload(() =>
  import("./CustomFoodDialog").then((m) => ({ default: m.CustomFoodDialog })),
);

// Perf: the log-food sheet and the AI meal-review sheet are the page's
// everyday flows, so they are deferred rather than latched: they mount with
// the page and their chunk is fetched right after the first render. Keeping
// them out of the route chunk takes them, Radix Select, Tabs and the macro
// preview rows off the first download (Nutrition static closure
// 159.0 kB / 55.5 kB gzip -> 106.5 kB / 38.2 kB gzip; 2026-11-30 bolt.md entry).
const LogFoodDialog = lazyWithReload(() =>
  import("./LogFoodDialog").then((m) => ({ default: m.LogFoodDialog })),
);
const ParsedMealReviewSheet = lazyWithReload(() =>
  import("./ParsedMealReviewSheet").then((m) => ({ default: m.ParsedMealReviewSheet })),
);

/**
 * Mounts immediately (so the chunk is requested on the first render) behind
 * its own Suspense boundary, so loading never suspends the whole page. Open
 * state lives in the parent, so a tap that beats the chunk still opens the
 * sheet once it arrives.
 */
function Deferred({
  featureName,
  children,
}: Readonly<{ featureName: string; children: ReactNode }>) {
  return (
    <FeatureErrorBoundaryWrapper featureName={featureName}>
      <Suspense fallback={null}>{children}</Suspense>
    </FeatureErrorBoundaryWrapper>
  );
}

export function DeferredLogFoodDialog(props: Readonly<ComponentProps<typeof LogFoodDialog>>) {
  return (
    <Deferred featureName="Log food">
      <LogFoodDialog {...props} />
    </Deferred>
  );
}

export function DeferredParsedMealReviewSheet(
  props: Readonly<ComponentProps<typeof ParsedMealReviewSheet>>,
) {
  return (
    <Deferred featureName="Meal review">
      <ParsedMealReviewSheet {...props} />
    </Deferred>
  );
}

/**
 * Renders nothing (and requests no chunk) until `open` first turns true, then
 * stays mounted so the Radix close animation and in-dialog state behave as
 * they did when the dialog was eager.
 */
function OpenLatch({
  open,
  featureName,
  children,
}: Readonly<{ open: boolean; featureName: string; children: ReactNode }>) {
  const [hasOpened, setHasOpened] = useState(open);
  // Set during render so the dialog mounts in the same commit that opens it.
  if (open && !hasOpened) setHasOpened(true);
  if (!hasOpened) return null;
  return (
    <FeatureErrorBoundaryWrapper featureName={featureName}>
      <Suspense fallback={null}>{children}</Suspense>
    </FeatureErrorBoundaryWrapper>
  );
}

export function LazyTargetsDialog(props: Readonly<ComponentProps<typeof TargetsDialog>>) {
  return (
    <OpenLatch open={props.open} featureName="Nutrition targets">
      <TargetsDialog {...props} />
    </OpenLatch>
  );
}

export function LazyMealTargetDialog(props: Readonly<ComponentProps<typeof MealTargetDialog>>) {
  return (
    <OpenLatch open={props.state !== null} featureName="Meal target">
      <MealTargetDialog {...props} />
    </OpenLatch>
  );
}

export function LazyRecipeBuilderDialog(
  props: Readonly<ComponentProps<typeof RecipeBuilderDialog>>,
) {
  return (
    <OpenLatch open={props.open} featureName="Recipe builder">
      <RecipeBuilderDialog {...props} />
    </OpenLatch>
  );
}

export function LazyCustomFoodDialog(props: Readonly<ComponentProps<typeof CustomFoodDialog>>) {
  return (
    <OpenLatch open={props.state !== null} featureName="Custom food">
      <CustomFoodDialog {...props} />
    </OpenLatch>
  );
}
