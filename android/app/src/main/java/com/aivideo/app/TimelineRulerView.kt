package com.aivideo.app

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.util.AttributeSet
import android.view.MotionEvent
import android.view.View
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

    private val zoomWindowsMin = intArrayOf(15, 30, 60, 120, 240)
    private var zoomIndex = 2 // default 60 min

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
        if (!isDragging) {
            currentEpochSec = epochSec
            invalidate()
        }
    }

    fun getCurrentEpochSec(): Long = currentEpochSec

    fun zoomIn(): Boolean {
        if (zoomIndex > 0) {
            zoomIndex--
            invalidate()
            return true
        }
        return false
    }

    fun zoomOut(): Boolean {
        if (zoomIndex < zoomWindowsMin.size - 1) {
            zoomIndex++
            invalidate()
            return true
        }
        return false
    }

    private fun secondsPerPixel(): Double {
        val w = width.coerceAtLeast(1)
        return (zoomWindowsMin[zoomIndex] * 60.0) / w.toDouble()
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

        val majorStepSec = when (zoomWindowsMin[zoomIndex]) {
            15 -> 300L
            30 -> 600L
            60 -> 1800L
            120 -> 3600L
            else -> 7200L
        }
        val minorStepSec = majorStepSec / 3L

        val firstMinor = floor(leftSec.toDouble() / minorStepSec).toLong() * minorStepSec
        var t = firstMinor
        while (t <= rightSec + minorStepSec) {
            val x = centerX + ((t - currentEpochSec) / spp).toFloat()
            if (x >= -40f && x <= w + 40f) {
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
