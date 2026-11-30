package com.aivideo.app

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.util.AttributeSet
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.VelocityTracker
import android.view.View
import android.view.ViewConfiguration
import android.view.animation.DecelerateInterpolator
import android.widget.OverScroller
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.roundToInt

class TimelineRulerView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyleAttr: Int = 0
) : View(context, attrs, defStyleAttr) {

    private val density = resources.displayMetrics.density
    private fun dp(v: Float): Float = v * density

    private val bgPaint = Paint().apply { color = Color.parseColor("#111316") }
    private val trackPaint = Paint().apply { color = Color.parseColor("#2B2F36") }
    private val futureTrackPaint = Paint().apply { color = Color.parseColor("#21242A") }
    private val borderPaint = Paint().apply {
        color = Color.parseColor("#1C1F25")
        strokeWidth = dp(1f)
    }
    private val hatchPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#393E47")
        strokeWidth = dp(1.2f)
    }
    private val motionRecPaint = Paint().apply { color = Color.parseColor("#38B6FF") }
    private val autoRecPaint = Paint().apply { color = Color.parseColor("#2563EB") }
    private val tickPaint = Paint().apply {
        color = Color.parseColor("#6E7681")
        strokeWidth = dp(1f)
    }
    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#8C95A0")
        textSize = dp(11.5f)
        textAlign = Paint.Align.CENTER
    }
    private val needleShadowPaint = Paint().apply {
        color = Color.parseColor("#66000000")
        strokeWidth = dp(4.5f)
    }
    private val needlePaint = Paint().apply {
        color = Color.WHITE
        strokeWidth = dp(2.4f)
    }

    private val timeFormat = SimpleDateFormat("HH:mm", Locale.getDefault())

    // 9 档时间刻度（分钟）：默认 30 分钟
    private val majorStepsMin = intArrayOf(1, 3, 5, 10, 30, 60, 120, 240, 480)
    private var zoomIndex = 4
    private var animatedMajorMin: Float = 30f
    private var zoomAnimator: ValueAnimator? = null
    private var scrollAnimator: ValueAnimator? = null

    private var currentEpochSec: Long = System.currentTimeMillis() / 1000L
    private var recordings: List<RecordingItem> = emptyList()
    private var events: List<EventItem> = emptyList()

    private var isDragging = false
    private var isFlinging = false
    private var lastTouchX = 0f
    private var lastFlingX = 0

    private val scroller = OverScroller(context)
    private val minFlingVelocity = ViewConfiguration.get(context).scaledMinimumFlingVelocity
    private val maxFlingVelocity = ViewConfiguration.get(context).scaledMaximumFlingVelocity
    private var velocityTracker: VelocityTracker? = null

    var onScrubbing: ((Long) -> Unit)? = null
    var onScrubFinished: ((Long) -> Unit)? = null
    var onZoomChanged: ((String) -> Unit)? = null

    private val scaleDetector = ScaleGestureDetector(
        context,
        object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScale(detector: ScaleGestureDetector): Boolean {
                val factor = detector.scaleFactor
                if (factor > 0.01f) {
                    animatedMajorMin = (animatedMajorMin / factor).coerceIn(1f, 480f)
                    // Update nearest discrete zoom index
                    var bestIdx = zoomIndex
                    var bestDiff = Float.MAX_VALUE
                    majorStepsMin.forEachIndexed { idx, m ->
                        val diff = abs(m - animatedMajorMin)
                        if (diff < bestDiff) {
                            bestDiff = diff
                            bestIdx = idx
                        }
                    }
                    zoomIndex = bestIdx
                    invalidate()
                }
                return true
            }

            override fun onScaleEnd(detector: ScaleGestureDetector) {
                animateZoomTo(majorStepsMin[zoomIndex].toFloat())
                onZoomChanged?.invoke(currentZoomLabel())
            }
        }
    )

    fun setData(recs: List<RecordingItem>, evs: List<EventItem>) {
        recordings = recs
        events = evs
        invalidate()
    }

    fun setCurrentEpochSec(epochSec: Long) {
        if (!isDragging && !isFlinging && scrollAnimator?.isRunning != true) {
            currentEpochSec = epochSec
            invalidate()
        }
    }

    fun animateToEpochSec(targetSec: Long, onTick: ((Long) -> Unit)? = null) {
        scroller.forceFinished(true)
        isFlinging = false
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
        return (animatedMajorMin * 2.8 * 60.0) / w.toDouble()
    }

    override fun computeScroll() {
        if (scroller.computeScrollOffset()) {
            val curX = scroller.currX
            val dx = curX - lastFlingX
            lastFlingX = curX
            if (dx != 0) {
                val deltaSec = (-dx * secondsPerPixel()).toLong()
                currentEpochSec += deltaSec
                val nowSec = System.currentTimeMillis() / 1000L
                if (currentEpochSec > nowSec) {
                    currentEpochSec = nowSec
                    scroller.forceFinished(true)
                }
                onScrubbing?.invoke(currentEpochSec)
            }
            postInvalidateOnAnimation()
        } else if (isFlinging) {
            isFlinging = false
            onScrubFinished?.invoke(currentEpochSec)
        }
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val w = width.toFloat()
        val h = height.toFloat()
        if (w <= 0f || h <= 0f) return

        // Top dark ruler area
        canvas.drawRect(0f, 0f, w, h, bgPaint)

        val trackTop = h * 0.44f
        val trackBottom = h * 0.96f
        val trackHeight = trackBottom - trackTop

        // Track base
        canvas.drawRect(0f, trackTop, w, trackBottom, trackPaint)

        val spp = secondsPerPixel()
        val centerX = w / 2f
        val nowSec = System.currentTimeMillis() / 1000L
        val leftSec = currentEpochSec - (centerX * spp).toLong()
        val rightSec = currentEpochSec + (centerX * spp).toLong()

        // Fine 45-degree diagonal hatch lines
        canvas.save()
        canvas.clipRect(0f, trackTop, w, trackBottom)
        var hx = -trackHeight
        val hatchStep = dp(6.5f)
        while (hx < w + trackHeight) {
            canvas.drawLine(hx, trackBottom, hx + trackHeight, trackTop, hatchPaint)
            hx += hatchStep
        }

        // Darker shade for future area (right of current wall-clock time)
        val nowX = centerX + ((nowSec - currentEpochSec) / spp).toFloat()
        if (nowX < w) {
            canvas.drawRect(nowX.coerceAtLeast(0f), trackTop, w, trackBottom, futureTrackPaint)
        }

        // Draw recording blocks with 5dp minimum visual width for short clips
        val minBarWidthPx = dp(5f)
        for (rec in recordings) {
            if (rec.endEpochSec < leftSec - 60 || rec.startEpochSec > rightSec + 60) continue
            val rawSx = centerX + ((rec.startEpochSec - currentEpochSec) / spp).toFloat()
            val rawEx = centerX + ((rec.endEpochSec - currentEpochSec) / spp).toFloat()
            val widthPx = (rawEx - rawSx).coerceAtLeast(minBarWidthPx)
            val sx = rawSx.coerceAtLeast(0f)
            val ex = (rawSx + widthPx).coerceAtMost(w)
            if (ex <= 0f || sx >= w) continue
            val paint = if (rec.type == "motion") motionRecPaint else autoRecPaint
            canvas.drawRect(sx, trackTop, ex, trackBottom, paint)
        }
        canvas.restore()

        // Hairline top & bottom borders on track
        canvas.drawLine(0f, trackTop, w, trackTop, borderPaint)
        canvas.drawLine(0f, trackBottom, w, trackBottom, borderPaint)

        // Major & minor ticks + labels
        val majorMin = majorStepsMin[zoomIndex]
        val majorStepSec = majorMin * 60L
        val subdivisions = when (majorMin) {
            1 -> 4L
            3 -> 3L
            5 -> 5L
            10 -> 5L
            30 -> 3L
            else -> 4L
        }
        val minorStepSec = (majorStepSec / subdivisions).coerceAtLeast(15L)
        val firstMinor = floor(leftSec.toDouble() / minorStepSec).toLong() * minorStepSec
        var t = firstMinor
        while (t <= rightSec + minorStepSec) {
            val x = centerX + ((t - currentEpochSec) / spp).toFloat()
            if (x >= -48f && x <= w + 48f) {
                val isMajor = (t % majorStepSec == 0L)
                val tickH = if (isMajor) dp(5.5f) else dp(3f)
                canvas.drawLine(x, trackTop - tickH, x, trackTop, tickPaint)
                if (isMajor) {
                    val label = synchronized(timeFormat) { timeFormat.format(Date(t * 1000L)) }
                    canvas.drawText(label, x, trackTop - dp(9f), textPaint)
                }
            }
            t += minorStepSec
        }

        // Flush white center needle strictly inside the track height
        canvas.drawLine(centerX, trackTop, centerX, trackBottom, needleShadowPaint)
        canvas.drawLine(centerX, trackTop, centerX, trackBottom, needlePaint)
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        scaleDetector.onTouchEvent(event)
        if (scaleDetector.isInProgress) {
            isDragging = false
            return true
        }

        if (velocityTracker == null) {
            velocityTracker = VelocityTracker.obtain()
        }
        velocityTracker?.addMovement(event)

        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                scrollAnimator?.cancel()
                scroller.forceFinished(true)
                isFlinging = false
                parent?.requestDisallowInterceptTouchEvent(true)
                isDragging = true
                lastTouchX = event.x
                return true
            }
            MotionEvent.ACTION_MOVE -> {
                if (!isDragging) return true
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
                val vt = velocityTracker
                if (vt != null && event.actionMasked == MotionEvent.ACTION_UP) {
                    vt.computeCurrentVelocity(1000, maxFlingVelocity.toFloat())
                    val vx = vt.xVelocity.roundToInt()
                    if (abs(vx) > minFlingVelocity) {
                        isFlinging = true
                        lastFlingX = 0
                        scroller.fling(0, 0, vx, 0, -50000, 50000, 0, 0)
                        postInvalidateOnAnimation()
                    } else {
                        onScrubFinished?.invoke(currentEpochSec)
                    }
                } else {
                    onScrubFinished?.invoke(currentEpochSec)
                }
                velocityTracker?.recycle()
                velocityTracker = null
                return true
            }
        }
        return super.onTouchEvent(event)
    }
}
