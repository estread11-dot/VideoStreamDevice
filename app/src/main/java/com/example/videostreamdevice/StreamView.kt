package com.example.videostreamdevice

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.util.AttributeSet
import android.view.View
import kotlin.math.min

/**
 * Рисует кадр с учётом поворота, вписывая его целиком в экран (с чёрными полями,
 * пропорции сохраняются). Зеркалирование применяется только здесь, при показе,
 * — на запись на телефоне оно никак не влияет.
 */
class StreamView @JvmOverloads constructor(
    context: Context, attrs: AttributeSet? = null,
) : View(context, attrs) {

    private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
    private val drawMatrix = Matrix()
    private var bitmap: Bitmap? = null
    private var rotationDeg = 0

    var mirror: Boolean = false
        set(value) { field = value; invalidate() }

    /** Вызывать из главного потока. */
    fun setFrame(bmp: Bitmap, rotation: Int) {
        bitmap = bmp
        rotationDeg = ((rotation % 360) + 360) % 360
        invalidate()
    }

    fun clear() {
        bitmap = null
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        val b = bitmap ?: return
        val sideways = rotationDeg % 180 != 0
        val contentW = if (sideways) b.height else b.width
        val contentH = if (sideways) b.width else b.height
        val scale = min(width.toFloat() / contentW, height.toFloat() / contentH)

        drawMatrix.reset()
        drawMatrix.postTranslate(-b.width / 2f, -b.height / 2f)
        drawMatrix.postRotate(rotationDeg.toFloat())
        if (mirror) drawMatrix.postScale(-1f, 1f)
        drawMatrix.postScale(scale, scale)
        drawMatrix.postTranslate(width / 2f, height / 2f)
        canvas.drawBitmap(b, drawMatrix, paint)
    }
}
