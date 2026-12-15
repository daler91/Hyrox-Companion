package com.fitai.coach.ui.analytics

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** The value axis, the labels along the bottom and the curve of a line, as the web's charts draw them. */
class AxisChartModelTest {
    @Test
    fun theValueAxisIsTheOneTheWebDraws() {
        // Each case is a chart on the web's Analytics page over the same data.
        assertEquals(listOf(0.0, 850.0, 1700.0, 2550.0, 3400.0), axisTicks(3225.0))
        assertEquals(listOf(0.0, 55.0, 110.0, 165.0, 220.0), axisTicks(215.0))
        assertEquals(listOf(0.0, 4.0, 8.0, 12.0, 16.0), axisTicks(15.0))
        assertEquals(listOf(0.0, 350.0, 700.0, 1050.0, 1400.0), axisTicks(1226.0))
        assertEquals(listOf(0.0, 30.0, 60.0, 90.0, 120.0), axisTicks(110.0))
        assertEquals(listOf(0.0, 25.0, 50.0, 75.0, 100.0), axisTicks(100.0))
        // A pace in seconds: 6:03 a kilometre tops out at 6:20.
        assertEquals(listOf(0.0, 95.0, 190.0, 285.0, 380.0), axisTicks(363.0))
    }

    @Test
    fun barsStandSideBySideFromZeroEachWithItsOwnRoundedTop() {
        assertEquals(
            listOf(BarSpan(series = 0, from = 0.0, to = 3.0, topmost = true), BarSpan(series = 2, from = 0.0, to = 5.0, topmost = true)),
            // The middle series logged nothing here, and a zero is no bar either.
            barSpans(listOf(3.0, null, 5.0, 0.0), stacked = false),
        )
    }

    @Test
    fun aStackBuildsOnWhatIsDrawnAndOnlyItsLastSegmentIsOnTop() {
        assertEquals(
            listOf(
                BarSpan(series = 0, from = 0.0, to = 2.0, topmost = false),
                BarSpan(series = 2, from = 2.0, to = 3.0, topmost = false),
                BarSpan(series = 3, from = 3.0, to = 7.0, topmost = true),
            ),
            // The empty series between two segments leaves no gap, and the trailing zero doesn't take the top.
            barSpans(listOf(2.0, null, 1.0, 4.0, 0.0), stacked = true),
        )
        assertEquals(listOf(BarSpan(series = 1, from = 0.0, to = 6.0, topmost = true)), barSpans(listOf(null, 6.0), stacked = true))
        assertEquals(emptyList(), barSpans(listOf(null, 0.0), stacked = true))
    }

    @Test
    fun aCountsAxisStaysOnWholeNumbers() {
        // One graded run in a week: the axis still runs 0 to 4, not 0 to 1 in quarters.
        assertEquals(listOf(0.0, 1.0, 2.0, 3.0, 4.0), axisTicks(1.0, wholeNumbers = true))
        assertEquals(listOf(0.0, 0.25, 0.5, 0.75, 1.0), axisTicks(1.0))
        assertEquals(listOf(0.0, 2.0, 4.0, 6.0, 8.0), axisTicks(7.0, wholeNumbers = true))
        // Nothing to draw yet still gets an axis.
        assertEquals(listOf(0.0, 1.0, 2.0, 3.0, 4.0), axisTicks(0.0))
    }

    @Test
    fun theTopTickAlwaysClearsTheTallestValue() {
        for (max in listOf(0.3, 1.0, 9.0, 10.0, 99.0, 100.0, 101.0, 999.0, 12_345.0, 1_000_000.0)) {
            val ticks = axisTicks(max)
            assertTrue(ticks.last() >= max, "top tick ${ticks.last()} under $max")
            assertEquals(5, ticks.size)
            assertEquals(0.0, ticks.first())
        }
    }

    @Test
    fun labelsThatWouldCollideAreThinnedBackFromTheNewest() {
        // Room for each: all four dates are named.
        assertEquals(setOf(0, 1, 2, 3), shownLabels(count = 4, slotWidth = 60f, labelWidth = 50f))
        // Ninety days in a phone's width: one in every seventeen, the last day among them.
        val shown = shownLabels(count = 90, slotWidth = 3f, labelWidth = 50f)
        assertTrue(89 in shown)
        assertEquals(listOf(89, 72, 55, 38, 21, 4), shown.sortedDescending())
        assertEquals(emptySet(), shownLabels(count = 0, slotWidth = 10f, labelWidth = 5f))
    }

    @Test
    fun aSmoothLineNeverOvershootsItsValues() {
        val xs = listOf(0f, 10f, 20f, 30f)
        // Level through a peak, so the curve doesn't rise above it.
        assertEquals(0f, monotoneSlopes(xs, listOf(0f, 10f, 0f, 10f))[1])
        // Level along a flat run, and at the ends of it.
        assertEquals(listOf(0f, 0f, 0f, 0f), monotoneSlopes(xs, listOf(5f, 5f, 5f, 5f)))
        // A steady climb keeps its slope throughout.
        assertEquals(listOf(1f, 1f, 1f, 1f), monotoneSlopes(xs, listOf(0f, 10f, 20f, 30f)))
        // A sharp step is held back: no slope is more than three times its chord's.
        val step = monotoneSlopes(xs, listOf(0f, 1f, 100f, 101f))
        assertTrue(step[1] <= 3 * 0.1f + 1e-4f, "slope into the step ${step[1]}")
        assertEquals(1, monotoneSlopes(listOf(0f), listOf(3f)).size)
    }
}
