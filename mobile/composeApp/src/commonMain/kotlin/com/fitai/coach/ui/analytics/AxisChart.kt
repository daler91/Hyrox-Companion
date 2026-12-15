package com.fitai.coach.ui.analytics

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.fitai.coach.ui.format.formatNumber
import com.fitai.coach.ui.theme.FitaiTheme

/**
 * One series of an [AxisChart]: a value for each place along the bottom (null
 * where there is none), its colour, and whether it is drawn as bars or a
 * line. A series on the [rightAxis] is measured against its own scale, read
 * off the chart's right edge.
 */
data class AxisSeries(
    val label: String,
    val values: List<Double?>,
    val color: Color,
    val bars: Boolean = true,
    val rightAxis: Boolean = false,
    /** A line is drawn through its values as a curve (the web's monotone lines), not corner to corner. */
    val smooth: Boolean = true,
    /** A line carries a dot at each value; off where there are too many to tell apart. */
    val dots: Boolean = true,
)

/** What an [AxisChart] is drawn against, beyond its series. */
data class AxisOptions(
    val height: Dp = 160.dp,
    /** Bars of several series sit on top of each other, not side by side. */
    val stacked: Boolean = false,
    /** A count's axis: no fractions. */
    val wholeNumbers: Boolean = false,
    /** Places along the bottom shaded behind their bars (a plan's deload weeks). */
    val shaded: Set<Int> = emptySet(),
    val format: (Double) -> String = ::formatNumber,
)

/**
 * A chart with its axes, as the web's Recharts ones are drawn: tick values
 * down the side over dashed rules, a label under each place that has room for
 * one, and bars with rounded tops or lines with a dot at each value. The
 * [description] reads the chart out, since a canvas says nothing itself.
 */
@Composable
fun AxisChart(
    xLabels: List<String>,
    series: List<AxisSeries>,
    description: String,
    modifier: Modifier = Modifier,
    options: AxisOptions = AxisOptions(),
) {
    val colors = FitaiTheme.colors
    val measurer = rememberTextMeasurer()
    val tick = FitaiTheme.typography.caption.copy(color = colors.textMuted)
    val grid = colors.border
    val shade = colors.muted
    Canvas(modifier.fillMaxWidth().height(options.height).semantics { contentDescription = description }) {
        if (xLabels.isEmpty()) return@Canvas
        val left = series.filterNot { it.rightAxis }
        val right = series.filter { it.rightAxis }
        val leftTicks = axisTicks(peak(left, options.stacked), options.wholeNumbers)
        val rightTicks = right.takeIf { it.isNotEmpty() }?.let { axisTicks(peak(it, stacked = false)) }
        val labels = FrameLabels(xLabels, leftTicks.map(options.format), rightTicks?.map(options.format))
        val frame = Frame.of(this, measurer, tick, labels, bands = series.any { it.bars })
        if (frame.bands) {
            options.shaded.forEach { slot -> drawRect(shade, Offset(frame.slotLeft(slot), frame.top), Size(frame.slot, frame.plotHeight)) }
        }
        drawRules(frame, leftTicks, grid)
        drawTickLabels(frame, measurer, tick, leftTicks.map(options.format), rightTicks?.map(options.format))
        drawBars(frame, left.filter { it.bars }, leftTicks.last(), options.stacked)
        left.filterNot { it.bars }.forEach { drawSeriesLine(frame, it, leftTicks.last()) }
        rightTicks?.let { ticks -> right.forEach { drawSeriesLine(frame, it, ticks.last()) } }
        drawBottomLabels(frame, measurer, tick, xLabels)
    }
}

/** The words a chart's frame makes room for: along the bottom, down the left, and down the right when it has a second axis. */
private data class FrameLabels(val bottom: List<String>, val left: List<String>, val right: List<String>?)

/** The tallest value the axis must reach: the tallest stack when [stacked], else the tallest single value. */
private fun peak(series: List<AxisSeries>, stacked: Boolean): Double {
    val places = series.maxOfOrNull { it.values.size } ?: 0
    return when {
        stacked -> (0 until places).maxOfOrNull { place -> series.sumOf { it.values.getOrNull(place) ?: 0.0 } } ?: 0.0
        else -> series.maxOfOrNull { line -> line.values.maxOfOrNull { it ?: 0.0 } ?: 0.0 } ?: 0.0
    }
}

/** The plot's edges inside the canvas, once the tick labels have taken their gutters. */
private data class Edges(val left: Float, val right: Float, val top: Float, val bottom: Float)

/**
 * Where a value lands on the canvas. With [bands] each place is a slot a bar
 * stands in; without, the places run from the plot's left edge to its right,
 * as a line's do.
 */
private class Frame(edges: Edges, private val places: Int, val bands: Boolean) {
    val plotLeft = edges.left
    val plotRight = edges.right
    val top = edges.top
    val bottom = edges.bottom
    val plotHeight = bottom - top
    val slot = (plotRight - plotLeft) / if (bands) places else (places - 1).coerceAtLeast(1)

    fun slotLeft(place: Int) = plotLeft + place * slot

    fun centre(place: Int) = when {
        bands -> slotLeft(place) + slot / 2
        places == 1 -> (plotLeft + plotRight) / 2
        else -> slotLeft(place)
    }

    fun y(value: Double, max: Double): Float = bottom - (value / max).coerceIn(0.0, 1.0).toFloat() * plotHeight

    companion object {
        fun of(scope: DrawScope, measurer: TextMeasurer, style: TextStyle, labels: FrameLabels, bands: Boolean): Frame {
            fun widest(words: List<String>) = words.maxOf { measurer.measure(it, style).size.width }
            val gap = with(scope) { TICK_GAP.toPx() }
            val lineHeight = measurer.measure(labels.bottom.first(), style).size.height
            // A line's first and last labels are centred under the plot's edges: each needs half its width beyond them.
            val overhang = if (bands) 0f else measurer.measure(labels.bottom.last(), style).size.width / 2f
            val edges = Edges(
                left = widest(labels.left) + gap + if (bands) 0f else gap,
                right = scope.size.width - (labels.right?.let { widest(it) + gap } ?: overhang),
                // Half a line above the top rule, so its label isn't clipped.
                top = lineHeight / 2f,
                bottom = scope.size.height - lineHeight - gap,
            )
            return Frame(edges, places = labels.bottom.size, bands = bands)
        }
    }
}

private fun DrawScope.drawRules(frame: Frame, ticks: List<Double>, color: Color) {
    val dash = PathEffect.dashPathEffect(floatArrayOf(RULE_DASH.toPx(), RULE_DASH.toPx()))
    ticks.forEach { value ->
        val y = frame.y(value, ticks.last())
        drawLine(color, Offset(frame.plotLeft, y), Offset(frame.plotRight, y), strokeWidth = 1.dp.toPx(), pathEffect = dash)
    }
}

private fun DrawScope.drawTickLabels(frame: Frame, measurer: TextMeasurer, style: TextStyle, left: List<String>, right: List<String>?) {
    val gap = TICK_GAP.toPx()
    val count = left.size - 1
    left.forEachIndexed { i, label ->
        val text = measurer.measure(label, style)
        val y = frame.bottom - frame.plotHeight * i / count - text.size.height / 2f
        drawText(text, topLeft = Offset(frame.plotLeft - gap - text.size.width, y))
    }
    right?.forEachIndexed { i, label ->
        val text = measurer.measure(label, style)
        drawText(text, topLeft = Offset(frame.plotRight + gap, frame.bottom - frame.plotHeight * i / count - text.size.height / 2f))
    }
}

private fun DrawScope.drawBars(frame: Frame, series: List<AxisSeries>, max: Double, stacked: Boolean) {
    if (series.isEmpty()) return
    val columns = if (stacked) 1 else series.size
    val width = (frame.slot * BAR_SHARE / columns).coerceAtMost(MAX_BAR.toPx())
    // A sliver of a bar keeps a shoulder no wider than itself.
    val radius = CornerRadius(BAR_RADIUS.toPx().coerceAtMost(width / 2))
    val places = series.maxOf { it.values.size }
    for (place in 0 until places) {
        var base = 0.0
        series.forEachIndexed { column, line ->
            val value = line.values.getOrNull(place)?.takeIf { it > 0 } ?: return@forEachIndexed
            val x = frame.centre(place) - width * columns / 2 + if (stacked) 0f else column * width
            val top = frame.y(base + value, max)
            // A sliver of the card between the segments of a stack, as the web strokes them apart.
            val bottom = frame.y(base, max) - if (stacked && base > 0) SEGMENT_GAP.toPx() else 0f
            // Only the bar on top of its stack has rounded shoulders.
            val topmost = !stacked || series.drop(column + 1).none { (it.values.getOrNull(place) ?: 0.0) > 0 }
            val corner = if (topmost) radius else CornerRadius.Zero
            val bar = RoundRect(Rect(x, top, x + width, bottom), topLeft = corner, topRight = corner)
            drawPath(Path().apply { addRoundRect(bar) }, line.color.copy(alpha = BAR_ALPHA))
            if (stacked) base += value
        }
    }
}

private fun DrawScope.drawSeriesLine(frame: Frame, line: AxisSeries, max: Double) {
    val points = line.values.mapIndexedNotNull { place, value -> value?.let { Offset(frame.centre(place), frame.y(it, max)) } }
    if (points.size > 1) {
        val path = if (line.smooth) {
            curveThrough(points)
        } else {
            Path().apply {
                points.forEachIndexed { i, p ->
                    if (i ==
                        0
                    ) {
                        moveTo(p.x, p.y)
                    } else {
                        lineTo(p.x, p.y)
                    }
                }
            }
        }
        drawPath(path, line.color, style = Stroke(width = LINE_WIDTH.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round))
    }
    if (line.dots) points.forEach { drawCircle(line.color, DOT_RADIUS.toPx(), it) }
}

/** A curve through [points] that never overshoots them: a cubic between each pair, leaving and arriving on its [monotoneSlopes]. */
private fun curveThrough(points: List<Offset>): Path {
    val slopes = monotoneSlopes(points.map { it.x }, points.map { it.y })
    return Path().apply {
        moveTo(points.first().x, points.first().y)
        for (i in 1 until points.size) {
            val from = points[i - 1]
            val to = points[i]
            // A third of the way along each slope: the Bézier form of a cubic through the two points.
            val third = (to.x - from.x) / CURVE_THIRD
            cubicTo(from.x + third, from.y + slopes[i - 1] * third, to.x - third, to.y - slopes[i] * third, to.x, to.y)
        }
    }
}

private fun DrawScope.drawBottomLabels(frame: Frame, measurer: TextMeasurer, style: TextStyle, labels: List<String>) {
    val widest = labels.maxOf { measurer.measure(it, style).size.width }
    val shown = shownLabels(labels.size, frame.slot, widest + LABEL_GAP.toPx())
    labels.forEachIndexed { place, label ->
        if (place !in shown) return@forEachIndexed
        val text = measurer.measure(label, style)
        val x = (frame.centre(place) - text.size.width / 2f).coerceIn(0f, size.width - text.size.width)
        drawText(text, topLeft = Offset(x, size.height - text.size.height))
    }
}

private val TICK_GAP = 6.dp
private val RULE_DASH = 3.dp
private val MAX_BAR = 40.dp
private val BAR_RADIUS = 4.dp
private val LINE_WIDTH = 2.dp
private val DOT_RADIUS = 3.dp
private val LABEL_GAP = 8.dp
private val SEGMENT_GAP = 1.dp

/** How much of its place a bar (or group of bars) fills. */
private const val BAR_SHARE = 0.8f

/** The web's fillOpacity on a bar. */
private const val BAR_ALPHA = 0.8f
private const val CURVE_THIRD = 3f
