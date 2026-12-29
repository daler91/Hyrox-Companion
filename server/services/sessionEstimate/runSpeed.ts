// Plausible running speeds (m/s): ~1.1 ≈ 15:09/km … ~6.5 ≈ 2:34/km (elite).
//
// The floor was 1.8 (≈9:15/km), which is faster than plenty of people genuinely
// run. The stated purpose of this filter is removing mis-tagged cycling — and
// cycling is FAST, so the ceiling does that job; the floor was only discarding
// slow runners. A beginner at 9:30/km had every run dropped here, so they never
// reached MIN_SAMPLES and were permanently stuck on the generic pace, with more
// logging making no difference (audit M4).
const MIN_RUN_SPEED_MS = 1.1;
const MAX_RUN_SPEED_MS = 6.5;

/** Seconds per meter at `metersPerSecond`, or null when nobody runs at that speed. */
export function runSecPerMeter(metersPerSecond: number): number | null {
  return metersPerSecond >= MIN_RUN_SPEED_MS && metersPerSecond <= MAX_RUN_SPEED_MS
    ? 1 / metersPerSecond
    : null;
}
