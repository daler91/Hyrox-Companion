package com.fitai.coach.ui.analytics

import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.pow
import kotlin.math.round
import kotlin.math.sqrt

/** How many steps the value axis is cut into: five ticks, zero included, as the web's charts draw. */
private const val AXIS_STEPS = 4

/** Below ten, a step is rounded to tenths of its magnitude; above, to twentieths (Recharts' getFormatStep). */
private const val FINE_SCALE = 0.05
private const val COARSE_SCALE = 0.1

/** Floating-point slack: 0.85 / 0.05 is 17.000000000000004, which must not round up to 18. */
private const val EPSILON = 1e-9
private const val TEN = 10.0
private const val ROUNDING = 1e6

/**
 * The value axis the web's charts draw for a series that peaks at [max]:
 * five ticks from zero, at a step rounded up to a tidy number, so the top tick
 * clears the tallest bar (Recharts' nice ticks: 3,300 gives 0, 850, 1,700,
 * 2,550, 3,400). [wholeNumbers] keeps a count's axis off fractions.
 */
fun axisTicks(max: Double, wholeNumbers: Boolean = false): List<Double> {
    val step = when {
        max <= 0 -> 1.0
        else -> {
            val rough = max / AXIS_STEPS
            val digits = floor(log10(rough)).toInt() + 1
            val unit = TEN.pow(digits)
            val scale = if (digits == 1) COARSE_SCALE else FINE_SCALE
            ceil(rough / unit / scale - EPSILON) * scale * unit
        }
    }
    val tidy = if (wholeNumbers) ceil(step - EPSILON).coerceAtLeast(1.0) else step
    return (0..AXIS_STEPS).map { round(it * tidy * ROUNDING) / ROUNDING }
}

/** One bar at a place, or one segment of its stack: whose it is, the values it spans, and whether it is the one on top. */
internal data class BarSpan(val series: Int, val from: Double, val to: Double, val topmost: Boolean)

/**
 * The bars standing at one place, from each series' value there: side by
 * side from zero, or when [stacked] each on the one before it. A value that
 * is missing or not above zero draws nothing, and leaves no gap in a stack.
 */
internal fun barSpans(values: List<Double?>, stacked: Boolean): List<BarSpan> {
    val drawn = values.mapIndexedNotNull { series, value -> value?.takeIf { it > 0 }?.let { series to it } }
    var base = 0.0
    return drawn.mapIndexed { i, (series, value) ->
        val from = if (stacked) base else 0.0
        base += value
        BarSpan(series, from, from + value, topmost = !stacked || i == drawn.lastIndex)
    }
}

/** A curve's control points may not swing further than this past its chord, or it overshoots (Fritsch–Carlson). */
private const val TANGENT_LIMIT = 3.0

/**
 * The slope of a smooth line at each of its points, so that the curve drawn
 * through them never rises above or dips below the values either side (the
 * web's "monotone" lines): level at a peak or trough, the mean of the slopes
 * either side elsewhere, held back where that would overshoot. [xs] must
 * rise; both lists are the same length.
 */
fun monotoneSlopes(xs: List<Float>, ys: List<Float>): List<Float> {
    if (xs.size < 2) return List(xs.size) { 0f }
    val chords = xs.indices.drop(1).map { i -> ((ys[i] - ys[i - 1]) / (xs[i] - xs[i - 1])).toDouble() }
    val slopes = MutableList(xs.size) { i ->
        when {
            i == 0 -> chords.first()
            i == xs.lastIndex -> chords.last()
            chords[i - 1] * chords[i] <= 0 -> 0.0
            else -> (chords[i - 1] + chords[i]) / 2
        }
    }
    chords.forEachIndexed { i, chord ->
        if (chord == 0.0) {
            slopes[i] = 0.0
            slopes[i + 1] = 0.0
        } else {
            val before = slopes[i] / chord
            val after = slopes[i + 1] / chord
            val reach = sqrt(before * before + after * after)
            if (reach > TANGENT_LIMIT) {
                slopes[i] = TANGENT_LIMIT / reach * before * chord
                slopes[i + 1] = TANGENT_LIMIT / reach * after * chord
            }
        }
    }
    return slopes.map { it.toFloat() }
}

/**
 * Which of [count] labels along the bottom are drawn when each needs
 * [labelWidth] of the [slotWidth] it sits under: every one that fits, evenly
 * spaced back from the last, so the newest day is always named (Recharts
 * hides the ticks that would overlap, keeping the end).
 */
fun shownLabels(count: Int, slotWidth: Float, labelWidth: Float): Set<Int> {
    if (count <= 0) return emptySet()
    val every = if (slotWidth <= 0f) count else ceil(labelWidth / slotWidth - EPSILON.toFloat()).toInt().coerceAtLeast(1)
    return (count - 1 downTo 0 step every).toSet()
}
