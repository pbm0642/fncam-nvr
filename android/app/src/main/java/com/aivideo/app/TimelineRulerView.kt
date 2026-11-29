package com.aivideo.app

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.util.AttributeSet
import android.view.MotionEvent
import android.view.View
import android.view.animation.DecelerateInterpolator
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.floor

class TimelineRulerView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyleAttr: Int = 0
) : View(context, attrs, defStyleAttr) {

    private val bgPaint = Paint().apply { color = Color.parseColor("#14171C") }
    private val trackPaint = Paint().apply { color = Color.parseColor("#2A2E35") }
    private val hatchPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#383D46")
        strokeWidth = 1.8f
    }
    private val motionRecPaint = Paint().apply { color = Color.parseColor("#38BDF8") }
    private val autoRecPaint = Paint().apply { color = Color.parseColor("#2563EB") }
    private val eventPaint = Paint().apply { color = Color.parseColor("#F59E0B") }
    private val tickPaint = Paint().apply {
        color = Color.parseColor("#76808C")
        strokeWidth = 1.8f
    }
    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#9DA6B2")
        textSize = 31f
        textAlign = Paint.Align.CENTER
    }
    private val needlePaint = Paint().apply {
        color = Color.WHITE
        strokeWidth = 4f
    }

    private val timeFormat = SimpleDateFormat("HH:mm", Locale.getDefault())

    // Synology DS cam 9-level major tick intervals (in minutes):
    // Default = 30m (index 4); Zoom In 4x: 10m, 5m, 3m, 1m; Zoom Out 4x: 60m(1h), 120m(2h), 240m(4h), 480m(8h)
    private val majorStepsMin = intArrayOf(1, 3, 5, 10, 30, 60, 120, 240, 480)
    private var zoomIndex = 4 // default 30 min
    private var animatedMajorMin: Float = 30f
    private var zoomAnimator: ValueAnimator? = null
    private var scrollAnimator: ValueAnimator? = null

    private var currentEpochSec: Long = System.currentTimeMillis() / 1000L
    private var recordings: List<RecordingItem> = emptyList()
    private var events: List<EventItem> = emptyList()

    private var isDragging = false
    private var lastTouchX = 0f

    var onScrubbing: ((Long) -> Unit)? = null
    var onScrubFinished: ((Long) -> Unit)? = null

    fun setData(recs: List<RecordingItem>, evs: List<EventItem>) {
        recordings = recs
        events = evs
        invalidate()
    }

    fun setCurrentEpochSec(epochSec: Long) {
        if (!isDragging && scrollAnimator?.isRunning != true) {
            currentEpochSec = epochSec
            invalidate()
        }
    }

    fun animateToEpochSec(targetSec: Long, onTick: ((Long) -> Unit)? = null) {
        scrollAnimator?.cancel()
        val startSec = currentEpochSec
        if (startSec == targetSec) {
            onTick?.invoke(targetSec)
            invalidate()
            return
        }
        val delta = (targetSec - startSec).toDouble()
        scrollAnimator = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = 320L
            interpolator = DecelerateInterpolator()
            addUpdateListener { anim ->
                val f = anim.animatedValue as Float
                currentEpochSec = startSec + (delta * f).toLong()
                invalidate()
                onTick?.invoke(currentEpochSec)
            }
            start()
        }
    }

    fun getCurrentEpochSec(): Long = currentEpochSec

    fun currentZoomLabel(): String {
        val m = majorStepsMin[zoomIndex]
        return if (m >= 60) "${m / 60} 小时" else "${m} 分钟"
    }

    fun zoomIn(): Boolean {
        if (zoomIndex > 0) {
            zoomIndex--
            animateZoomTo(majorStepsMin[zoomIndex].toFloat())
            return true
        }
        return false
    }

    fun zoomOut(): Boolean {
        if (zoomIndex < majorStepsMin.size - 1) {
            zoomIndex++
            animateZoomTo(majorStepsMin[zoomIndex].toFloat())
            return true
        }
        return false
    }

    private fun animateZoomTo(targetMajorMin: Float) {
        zoomAnimator?.cancel()
        zoomAnimator = ValueAnimator.ofFloat(animatedMajorMin, targetMajorMin).apply {
            duration = 260L
            interpolator = DecelerateInterpolator()
            addUpdateListener { anim ->
                animatedMajorMin = anim.animatedValue as Float
                invalidate()
            }
            start()
        }
    }

    private fun secondsPerPixel(): Double {
        val w = width.coerceAtLeast(1)
        // Show ~2.8 major intervals across the screen width, matching DS cam density
        return (animatedMajorMin * 2.8 * 60.0) / w.toDouble()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val w = width.toFloat()
        val h = height.toFloat()
        if (w <= 0f || h <= 0f) return

        canvas.drawRect(0f, 0f, w, h, bgPaint)

        val trackTop = h * 0.44f
        val trackBottom = h * 0.96f
        canvas.drawRect(0f, trackTop, w, trackBottom, trackPaint)

        // Fine diagonal hatch lines matching DS cam timeline
        canvas.save()
        canvas.clipRect(0f, trackTop, w, trackBottom)
        var hx = -h
        val step = 11f
        while (hx < w + h) {
            canvas.drawLine(hx, trackBottom, hx + (trackBottom - trackTop), trackTop, hatchPaint)
            hx += step
        }
        canvas.restore()

        val spp = secondsPerPixel()
        val centerX = w / 2f
        val leftSec = currentEpochSec - (centerX * spp).toLong()
        val rightSec = currentEpochSec + (centerX * spp).toLong()

        // Draw recordings: bright sky-blue for motion, deep blue for continuous
        for (rec in recordings) {
            if (rec.endEpochSec < leftSec || rec.startEpochSec > rightSec) continue
            val sx = centerX + ((rec.startEpochSec - currentEpochSec) / spp).toFloat()
            val ex = centerX + ((rec.endEpochSec - currentEpochSec) / spp).toFloat()
            val paint = if (rec.type == "motion") motionRecPaint else autoRecPaint
            canvas.drawRect(
                sx.coerceAtLeast(0f),
                trackTop,
                ex.coerceAtMost(w).coerceAtLeast(sx + 5f),
                trackBottom,
                paint
            )
        }

        // Draw event indicator ticks along top edge of track
        for (ev in events) {
            if (ev.epochSec < leftSec || ev.epochSec > rightSec) continue
            val ex = centerX + ((ev.epochSec - currentEpochSec) / spp).toFloat()
            canvas.drawRect(ex - 2.5f, trackTop, ex + 2.5f, trackTop + 8f, eventPaint)
        }

        val majorMin = majorStepsMin[zoomIndex]
        val majorStepSec = majorMin * 60L
        val subdivisions = when (majorMin) {
            1 -> 4L      // 15s minor ticks
            3 -> 3L      // 1m minor ticks
            5 -> 5L      // 1m minor ticks
            10 -> 5L     // 2m minor ticks
            30 -> 3L     // 10m minor ticks
            60 -> 4L     // 15m minor ticks
            120 -> 4L    // 30m minor ticks
            240 -> 4L    // 1h minor ticks
            else -> 4L   // 2h minor ticks
        }
        val minorStepSec = (majorStepSec / subdivisions).coerceAtLeast(15L)

        val firstMinor = floor(leftSec.toDouble() / minorStepSec).toLong() * minorStepSec
        var t = firstMinor
        while (t <= rightSec + minorStepSec) {
            val x = centerX + ((t - currentEpochSec) / spp).toFloat()
            if (x >= -48f && x <= w + 48f) {
                val isMajor = (t % majorStepSec == 0L)
                val tickH = if (isMajor) 12f else 6f
                canvas.drawLine(x, trackTop - tickH, x, trackTop, tickPaint)
                if (isMajor) {
                    val label = synchronized(timeFormat) { timeFormat.format(Date(t * 1000L)) }
                    canvas.drawText(label, x, trackTop - 18f, textPaint)
                }
            }
            t += minorStepSec
        }

        // White center needle
        canvas.drawLine(centerX, trackTop - 6f, centerX, trackBottom, needlePaint)
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                scrollAnimator?.cancel()
                parent?.requestDisallowInterceptTouchEvent(true)
                isDragging = true
                lastTouchX = event.x
                return true
            }
            MotionEvent.ACTION_MOVE -> {
                val dx = event.x - lastTouchX
                lastTouchX = event.x
                val deltaSec = (-dx * secondsPerPixel()).toLong()
                if (deltaSec != 0L) {
                    currentEpochSec += deltaSec
                    val nowSec = System.currentTimeMillis() / 1000L
                    if (currentEpochSec > nowSec) currentEpochSec = nowSec
                    invalidate()
                    onScrubbing?.invoke(currentEpochSec)
                }
                return true
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                isDragging = false
                parent?.requestDisallowInterceptTouchEvent(false)
                onScrubFinished?.invoke(currentEpochSec)
                return true
            }
        }
        return super.onTouchEvent(event)
    }
}
