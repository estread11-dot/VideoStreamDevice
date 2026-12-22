package com.example.videostreamdevice

import java.nio.ByteBuffer
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

/** Прямоугольник в целых точках (без android.graphics — чтобы проверять юнит-тестами). */
data class IRect(val x: Int, val y: Int, val w: Int, val h: Int) {
    fun offset(dx: Int, dy: Int) = IRect(x + dx, y + dy, w, h)
}

/**
 * Математика надписей поверх кадра: повороты между «прямым» кадром (как его увидит зритель)
 * и буфером камеры, перевод картинки в YUV с прозрачностью и смешивание с кадром камеры.
 *
 * Буфер камеры хранится в ориентации датчика; rotation — на сколько градусов по часовой
 * его нужно повернуть, чтобы кадр стал прямым (так же записывается пометка поворота в MP4).
 */
object OverlayMath {

    fun norm(rotation: Int) = ((rotation % 360) + 360) % 360

    /** Размер прямого кадра для буфера bw×bh. */
    fun displaySize(bw: Int, bh: Int, rotation: Int): Pair<Int, Int> =
        if (norm(rotation) % 180 == 0) bw to bh else bh to bw

    /** Прямоугольник на прямом кадре dw×dh -> тот же участок в буфере. */
    fun toBuffer(r: IRect, rotation: Int, dw: Int, dh: Int): IRect = when (norm(rotation)) {
        90 -> IRect(r.y, dw - r.x - r.w, r.h, r.w)
        180 -> IRect(dw - r.x - r.w, dh - r.y - r.h, r.w, r.h)
        270 -> IRect(dh - r.y - r.h, r.x, r.h, r.w)
        else -> r
    }

    /**
     * Матрица 3×3 (порядок как у android.graphics.Matrix.setValues): точка прямого кадра dw×dh -> точка буфера.
     */
    fun displayToBufferValues(rotation: Int, dw: Int, dh: Int): FloatArray = when (norm(rotation)) {
        90 -> floatArrayOf(0f, 1f, 0f, -1f, 0f, dw.toFloat(), 0f, 0f, 1f)
        180 -> floatArrayOf(-1f, 0f, dw.toFloat(), 0f, -1f, dh.toFloat(), 0f, 0f, 1f)
        270 -> floatArrayOf(0f, -1f, dh.toFloat(), 1f, 0f, 0f, 0f, 0f, 1f)
        else -> floatArrayOf(1f, 0f, 0f, 0f, 1f, 0f, 0f, 0f, 1f)
    }

    /** Картинка ARGB w×h в прямой ориентации -> та же картинка в ориентации буфера. */
    fun rotateArgb(src: IntArray, w: Int, h: Int, rotation: Int): Triple<IntArray, Int, Int> = when (norm(rotation)) {
        90 -> {
            val out = IntArray(w * h)
            for (j in 0 until h) for (i in 0 until w) out[(w - 1 - i) * h + j] = src[j * w + i]
            Triple(out, h, w)
        }
        180 -> {
            val out = IntArray(w * h)
            val n = w * h
            for (k in 0 until n) out[n - 1 - k] = src[k]
            Triple(out, w, h)
        }
        270 -> {
            val out = IntArray(w * h)
            for (j in 0 until h) for (i in 0 until w) out[i * h + (h - 1 - j)] = src[j * w + i]
            Triple(out, h, w)
        }
        else -> Triple(src, w, h)
    }

    // BT.601 «полный диапазон» (как у кадров камеры и JPEG).
    fun lumaOf(r: Int, g: Int, b: Int) = clamp((77 * r + 150 * g + 29 * b + 128) shr 8)
    fun cbOf(r: Int, g: Int, b: Int) = clamp(((-43 * r - 85 * g + 128 * b + 128) shr 8) + 128)
    fun crOf(r: Int, g: Int, b: Int) = clamp(((128 * r - 107 * g - 21 * b + 128) shr 8) + 128)

    private fun clamp(v: Int) = if (v < 0) 0 else if (v > 255) 255 else v

    /** d*(1-a) + s*a, a = 0…255. */
    fun mix(d: Int, s: Int, a: Int) = (d * (255 - a) + s * a + 127) / 255
}

/**
 * Картинка в YUV 4:2:0 с прозрачностью: яркость и прозрачность — по точкам, цвет — блоками 2×2.
 * rowFrom/rowTo — непрозрачная часть каждой строки (прозрачные края пропускаются).
 */
class YuvaImage(val w: Int, val h: Int) {
    val cw = (w + 1) / 2
    val ch = (h + 1) / 2
    val y = ByteArray(w * h)
    val a = ByteArray(w * h)
    val u = ByteArray(cw * ch)
    val v = ByteArray(cw * ch)
    val ca = ByteArray(cw * ch)
    val rowFrom = IntArray(h)
    val rowTo = IntArray(h)

    companion object {
        /** px — неумноженные на прозрачность ARGB (как отдаёт Bitmap.getPixels); opacity — общая прозрачность 0…1. */
        fun fromArgb(px: IntArray, w: Int, h: Int, opacity: Float): YuvaImage {
            val img = YuvaImage(w, h)
            val op = (max(0f, min(1f, opacity)) * 256).toInt()
            val su = IntArray(img.cw * img.ch)
            val sv = IntArray(img.cw * img.ch)
            val sa = IntArray(img.cw * img.ch)
            for (j in 0 until h) {
                var from = w
                var to = 0
                for (i in 0 until w) {
                    val c = px[j * w + i]
                    val alpha = ((c ushr 24) * op) shr 8
                    if (alpha == 0) continue
                    val r = (c shr 16) and 0xFF
                    val g = (c shr 8) and 0xFF
                    val b = c and 0xFF
                    val k = j * w + i
                    img.y[k] = OverlayMath.lumaOf(r, g, b).toByte()
                    img.a[k] = alpha.toByte()
                    if (i < from) from = i
                    to = i + 1
                    val ck = (j shr 1) * img.cw + (i shr 1)
                    sa[ck] += alpha
                    su[ck] += alpha * OverlayMath.cbOf(r, g, b)
                    sv[ck] += alpha * OverlayMath.crOf(r, g, b)
                }
                img.rowFrom[j] = from
                img.rowTo[j] = to
            }
            for (k in sa.indices) {
                val s = sa[k]
                if (s == 0) continue
                img.ca[k] = min(255, (s + 2) / 4).toByte()
                img.u[k] = (su[k] / s).toByte()
                img.v[k] = (sv[k] / s).toByte()
            }
            return img
        }
    }
}

/** Плоскости кадра YUV_420_888 (любые шаги строк и точек) — куда накладываются надписи. */
class YuvTarget(
    val y: ByteBuffer, val yRow: Int,
    val u: ByteBuffer, val uRow: Int, val uPix: Int,
    val v: ByteBuffer, val vRow: Int, val vPix: Int,
    val width: Int, val height: Int,
)

object YuvBlend {

    /**
     * Наложить участок (sx, sy, w, h) картинки [img] на кадр в точку (dx, dy) буфера.
     * [row] — рабочий массив не короче ширины кадра.
     */
    fun blend(img: YuvaImage, sx0: Int, sy0: Int, w0: Int, h0: Int, t: YuvTarget, dx0: Int, dy0: Int, row: ByteArray) {
        // Обрезка по краям кадра и картинки.
        var sx = sx0; var sy = sy0; var dx = dx0; var dy = dy0; var w = w0; var h = h0
        if (sx < 0) { dx -= sx; w += sx; sx = 0 }
        if (sy < 0) { dy -= sy; h += sy; sy = 0 }
        if (dx < 0) { sx -= dx; w += dx; dx = 0 }
        if (dy < 0) { sy -= dy; h += dy; dy = 0 }
        w = min(w, min(img.w - sx, t.width - dx))
        h = min(h, min(img.h - sy, t.height - dy))
        if (w <= 0 || h <= 0) return

        // Яркость — построчно, только непрозрачная часть строки.
        for (jj in 0 until h) {
            val sr = sy + jj
            val from = max(img.rowFrom[sr], sx)
            val to = min(img.rowTo[sr], sx + w)
            if (from >= to) continue
            val len = to - from
            val pos = (dy + jj) * t.yRow + dx + (from - sx)
            t.y.position(pos)
            t.y.get(row, 0, len)
            var k = sr * img.w + from
            for (i in 0 until len) {
                val a = img.a[k].toInt() and 0xFF
                if (a != 0) row[i] = OverlayMath.mix(row[i].toInt() and 0xFF, img.y[k].toInt() and 0xFF, a).toByte()
                k++
            }
            t.y.position(pos)
            t.y.put(row, 0, len)
        }
        t.y.rewind()

        // Цвет — блоками 2×2.
        val cx0 = dx shr 1
        val cy0 = dy shr 1
        val cx1 = min((dx + w + 1) shr 1, (t.width + 1) shr 1)
        val cy1 = min((dy + h + 1) shr 1, (t.height + 1) shr 1)
        for (cy in cy0 until cy1) {
            val scy = (sy + 2 * cy - dy) shr 1
            if (scy < 0 || scy >= img.ch) continue
            for (cx in cx0 until cx1) {
                val scx = (sx + 2 * cx - dx) shr 1
                if (scx < 0 || scx >= img.cw) continue
                val ck = scy * img.cw + scx
                val a = img.ca[ck].toInt() and 0xFF
                if (a == 0) continue
                val ui = cy * t.uRow + cx * t.uPix
                val vi = cy * t.vRow + cx * t.vPix
                t.u.put(ui, OverlayMath.mix(t.u.get(ui).toInt() and 0xFF, img.u[ck].toInt() and 0xFF, a).toByte())
                t.v.put(vi, OverlayMath.mix(t.v.get(vi).toInt() and 0xFF, img.v[ck].toInt() and 0xFF, a).toByte())
            }
        }
    }

    /** Залить прямоугольник буфера цветом (Y, U, V) с прозрачностью a (0…255) — полоса бегущей строки. */
    fun fill(r0: IRect, yv: Int, uv: Int, vv: Int, a: Int, t: YuvTarget, row: ByteArray) {
        if (a <= 0) return
        val x = max(0, r0.x)
        val y = max(0, r0.y)
        val x2 = min(t.width, r0.x + r0.w)
        val y2 = min(t.height, r0.y + r0.h)
        if (x2 <= x || y2 <= y) return
        val len = x2 - x
        for (j in y until y2) {
            val pos = j * t.yRow + x
            t.y.position(pos)
            t.y.get(row, 0, len)
            for (i in 0 until len) row[i] = OverlayMath.mix(row[i].toInt() and 0xFF, yv, a).toByte()
            t.y.position(pos)
            t.y.put(row, 0, len)
        }
        t.y.rewind()
        for (cy in (y shr 1) until ((y2 + 1) shr 1)) {
            for (cx in (x shr 1) until ((x2 + 1) shr 1)) {
                val ui = cy * t.uRow + cx * t.uPix
                val vi = cy * t.vRow + cx * t.vPix
                t.u.put(ui, OverlayMath.mix(t.u.get(ui).toInt() and 0xFF, uv, a).toByte())
                t.v.put(vi, OverlayMath.mix(t.v.get(vi).toInt() and 0xFF, vv, a).toByte())
            }
        }
    }
}

/**
 * Расписание бегущей строки. Время t — секунды от начала записи.
 *  - ALWAYS: с момента startSec строка идёт без остановки, копия за копией;
 *  - ONCE: в момент startSec строка проходит [passes] раз и исчезает;
 *  - REPEAT: то же, что ONCE, и затем каждые periodSec секунд.
 * Текст въезжает справа (x = frameW) и уезжает за левый край; spacing — расстояние между началами копий.
 */
class TickerTiming(
    val mode: Int,
    val startSec: Double,
    periodSec: Double,
    val passes: Int,
    val frameW: Float,
    val textW: Float,
    val spacing: Float,
    val speed: Float,
) {
    /** Сколько длится один показ: от въезда первой копии до ухода последней. */
    val showSec: Double = (frameW + (max(1, passes) - 1) * spacing + textW) / speed.toDouble()
    val periodSec: Double = max(periodSec, showSec + 1.0)

    private fun showStart(t: Double): Double? {
        if (t < startSec) return null
        return when (mode) {
            ALWAYS -> startSec
            ONCE -> if (t - startSec <= showSec) startSec else null
            else -> {
                val s = startSec + floor((t - startSec) / periodSec) * periodSec
                if (t - s <= showSec) s else null
            }
        }
    }

    fun active(t: Double) = showStart(t) != null

    /** Координаты x видимых копий текста; возвращает их число (не больше out.size). */
    fun copies(t: Double, out: FloatArray): Int {
        val s = showStart(t) ?: return 0
        val base = frameW - ((t - s) * speed).toFloat()
        var n = 0
        val kFrom = if (mode == ALWAYS) max(0, ceil((-textW - base) / spacing).toInt()) else 0
        var k = kFrom
        while (n < out.size) {
            if (mode != ALWAYS && k >= max(1, passes)) break
            val x = base + k * spacing
            if (x >= frameW) break
            if (x + textW > 0f) out[n++] = x
            k++
        }
        return n
    }

    companion object {
        const val ALWAYS = 0
        const val ONCE = 1
        const val REPEAT = 2
    }
}
