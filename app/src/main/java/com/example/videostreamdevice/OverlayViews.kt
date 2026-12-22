package com.example.videostreamdevice

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.PorterDuff
import android.util.AttributeSet
import android.view.View
import androidx.camera.effects.Frame
import kotlin.math.min

/**
 * Надписи поверх изображения с камеры на экране телефона — ровно так, как они лягут в видео.
 * Кадр видео показывается целиком (по центру, с полями), поэтому надписи рисуются в той же области.
 */
class OverlayPreviewView @JvmOverloads constructor(ctx: Context, attrs: AttributeSet? = null) : View(ctx, attrs) {
    private var frameW = 0
    private var frameH = 0
    private var scene: OverlayScene? = null
    private var sceneKey = ""
    /** Секунды от начала записи (для бегущей строки); < 0 — запись не идёт. */
    var timeSource: () -> Double = { -1.0 }
    private val animate = Runnable { planNext(timeSource()) }

    init {
        isClickable = false
        isFocusable = false
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    }

    /** Размер прямого кадра видео (0 — не показывать). */
    fun setFrame(w: Int, h: Int) {
        if (w == frameW && h == frameH) {
            if (sceneKey != key()) invalidate()
            return
        }
        frameW = w
        frameH = h
        invalidate()
    }

    private fun key() = "${OverlayStore.version}|$frameW|$frameH"

    override fun onDraw(canvas: Canvas) {
        if (frameW <= 0 || frameH <= 0 || width == 0 || height == 0) return
        val k = key()
        if (k != sceneKey) {
            sceneKey = k
            scene = OverlayRenderer.build(context, OverlayStore.settings, frameW, frameH)
        }
        val s = scene ?: return
        val scale = min(width.toFloat() / frameW, height.toFloat() / frameH)
        val dx = (width - frameW * scale) / 2f
        val dy = (height - frameH * scale) / 2f
        val t = timeSource()
        canvas.save()
        canvas.translate(dx, dy)
        canvas.scale(scale, scale)
        // Бегущая строка не должна вылезать за кадр на поля по краям.
        canvas.clipRect(0f, 0f, frameW.toFloat(), frameH.toFloat())
        s.draw(canvas, t)
        canvas.restore()
        planNext(t)
    }

    /**
     * Следующий кадр бегущей строки. Пока её не видно, только проверяем время: запись могут начать и с другого
     * устройства, а показ бывает по расписанию. После рисования [t] — время этого кадра, а не новое: если показ
     * кончился только что, нужен ещё один кадр, без полосы, — иначе она осталась бы на экране.
     */
    private fun planNext(t: Double) {
        removeCallbacks(animate)
        val s = scene
        // Окно не на экране — ждать нечего: когда оно вернётся, нарисуем заново.
        if (s?.ticker == null || frameW <= 0 || windowVisibility != VISIBLE) return
        if (s.tickerActive(t)) postInvalidateOnAnimation() else postDelayed(animate, 200)
    }

    override fun onWindowVisibilityChanged(visibility: Int) {
        super.onWindowVisibilityChanged(visibility)
        if (visibility == VISIBLE) invalidate()
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(animate)
        super.onDetachedFromWindow()
    }
}

/**
 * Рисует надписи в каждый кадр записи в телефон (эффект CameraX OverlayEffect, видеочип телефона).
 * [timeOfFrame] — секунды от начала записи по времени кадра (нс), < 0 — запись не идёт.
 */
class OverlayEffectDrawer(private val ctx: Context, private val timeOfFrame: (Long) -> Double) {
    private var scene: OverlayScene? = null
    private var sceneKey = ""
    private var matrix = Matrix()
    private var matrixKey = ""

    fun draw(frame: Frame): Boolean {
        val canvas = frame.overlayCanvas
        canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR)
        val crop = frame.cropRect
        val r = frame.rotationDegrees
        val (dw, dh) = OverlayMath.displaySize(crop.width(), crop.height(), r)
        val k = "${OverlayStore.version}|$dw|$dh"
        if (k != sceneKey) {
            sceneKey = k
            scene = OverlayRenderer.build(ctx, OverlayStore.settings, dw, dh)
        }
        val s = scene ?: return true
        val mk = "$r|$dw|$dh"
        if (mk != matrixKey) {
            matrixKey = mk
            matrix = displayToBufferMatrix(r, dw, dh)
        }
        canvas.save()
        canvas.translate(crop.left.toFloat(), crop.top.toFloat())
        canvas.concat(matrix)
        s.draw(canvas, timeOfFrame(frame.timestampNanos))
        canvas.restore()
        return true
    }
}
