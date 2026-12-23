package com.example.videostreamdevice

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.random.Random

class OverlayMathTest {

    private fun applyMatrix(m: FloatArray, x: Float, y: Float) =
        Pair(m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5])

    @Test
    fun displaySizeSwapsForQuarterTurns() {
        assertEquals(1920 to 1080, OverlayMath.displaySize(1920, 1080, 0))
        assertEquals(1080 to 1920, OverlayMath.displaySize(1920, 1080, 90))
        assertEquals(1920 to 1080, OverlayMath.displaySize(1920, 1080, 180))
        assertEquals(1080 to 1920, OverlayMath.displaySize(1920, 1080, -90))
    }

    /** Прямоугольник, переведённый в буфер, совпадает с образом его углов под матрицей (для холста CameraX). */
    @Test
    fun toBufferAgreesWithMatrix() {
        val rnd = Random(1)
        for (rot in intArrayOf(0, 90, 180, 270)) {
            val (dw, dh) = if (rot % 180 == 0) 64 to 36 else 36 to 64
            val m = OverlayMath.displayToBufferValues(rot, dw, dh)
            repeat(200) {
                val w = 1 + rnd.nextInt(dw - 1)
                val h = 1 + rnd.nextInt(dh - 1)
                val r = IRect(rnd.nextInt(dw - w + 1), rnd.nextInt(dh - h + 1), w, h)
                val b = OverlayMath.toBuffer(r, rot, dw, dh)
                val pts = listOf(applyMatrix(m, r.x.toFloat(), r.y.toFloat()), applyMatrix(m, (r.x + r.w).toFloat(), (r.y + r.h).toFloat()))
                val x0 = min(pts[0].first, pts[1].first); val x1 = max(pts[0].first, pts[1].first)
                val y0 = min(pts[0].second, pts[1].second); val y1 = max(pts[0].second, pts[1].second)
                assertEquals("rot $rot $r", IRect(x0.toInt(), y0.toInt(), (x1 - x0).toInt(), (y1 - y0).toInt()), b)
                // Буфер — в пределах кадра в ориентации датчика.
                val (bw, bh) = OverlayMath.displaySize(dw, dh, rot)
                assertTrue(b.x >= 0 && b.y >= 0 && b.x + b.w <= bw && b.y + b.h <= bh)
            }
        }
    }

    /** Повёрнутая картинка: каждая точка оказывается там, куда toBuffer переводит её место на прямом кадре. */
    @Test
    fun rotateArgbAgreesWithToBuffer() {
        val w = 5
        val h = 3
        val src = IntArray(w * h) { it + 1 }
        for (rot in intArrayOf(0, 90, 180, 270)) {
            val (out, ow, oh) = OverlayMath.rotateArgb(src, w, h, rot)
            assertEquals(OverlayMath.displaySize(w, h, rot), ow to oh)
            for (j in 0 until h) for (i in 0 until w) {
                val b = OverlayMath.toBuffer(IRect(i, j, 1, 1), rot, w, h)
                assertEquals("rot $rot ($i,$j)", src[j * w + i], out[b.y * ow + b.x])
            }
        }
    }

    @Test
    fun yuvConversionOfBasicColors() {
        assertEquals(255, OverlayMath.lumaOf(255, 255, 255))
        assertEquals(128, OverlayMath.cbOf(255, 255, 255))
        assertEquals(128, OverlayMath.crOf(255, 255, 255))
        assertEquals(0, OverlayMath.lumaOf(0, 0, 0))
        // Красный: яркость ≈ 76, Cr — максимум.
        assertEquals(77, OverlayMath.lumaOf(255, 0, 0), 1)
        assertEquals(255, OverlayMath.crOf(255, 0, 0), 1)
        assertEquals(85, OverlayMath.cbOf(255, 0, 0), 1)
        assertEquals(100, OverlayMath.mix(100, 200, 0))
        assertEquals(200, OverlayMath.mix(100, 200, 255))
        assertEquals(150, OverlayMath.mix(100, 200, 128), 1)
    }

    private fun assertEquals(expected: Int, actual: Int, delta: Int) =
        assertTrue("expected $expected±$delta, got $actual", abs(expected - actual) <= delta)

    /** Большая картинка переводится по частям; результат тот же, что и сразу целиком, при любом повороте. */
    @Test
    fun yuvaImageInPartsIsTheSame() {
        val rnd = Random(3)
        for ((w, h) in listOf(1 to 1, 7 to 5, YuvaImage.PART to 6, YuvaImage.PART + 1 to 9, 3 * YuvaImage.PART - 3 to 4)) {
            // Прозрачные, полупрозрачные и сплошные точки вперемешку.
            val px = IntArray(w * h) { if (rnd.nextInt(3) == 0) 0 else rnd.nextInt() }
            for (rot in intArrayOf(0, 90, 180, 270)) {
                val (rp, rw, rh) = OverlayMath.rotateArgb(px, w, h, rot)
                val whole = YuvaImage.fromArgb(rp, rw, rh, 0.7f)
                val parts = YuvaImage.fromColumns(w, h, rot, 0.7f) { x, n -> IntArray(n * h) { px[it / n * w + x + it % n] } }
                val name = "$w×$h, rot $rot"
                assertEquals(name, whole.w to whole.h, parts.w to parts.h)
                for ((a, b) in listOf(whole.y to parts.y, whole.u to parts.u, whole.v to parts.v, whole.a to parts.a, whole.ca to parts.ca)) {
                    org.junit.Assert.assertArrayEquals(name, a, b)
                }
                org.junit.Assert.assertArrayEquals(name, whole.rowFrom, parts.rowFrom)
                org.junit.Assert.assertArrayEquals(name, whole.rowTo, parts.rowTo)
            }
        }
    }

    @Test
    fun yuvaImageSkipsTransparentEdges() {
        val w = 6
        val h = 2
        val px = IntArray(w * h)
        px[2] = 0xFFFFFFFF.toInt()
        px[3] = 0x80FF0000.toInt()
        val img = YuvaImage.fromArgb(px, w, h, 1f)
        assertEquals(2, img.rowFrom[0])
        assertEquals(4, img.rowTo[0])
        assertTrue(img.rowFrom[1] >= img.rowTo[1]) // вторая строка пустая
        assertEquals(255, img.y[2].toInt() and 0xFF)
        assertEquals(255, img.a[2].toInt() and 0xFF)
        assertEquals(128, img.a[3].toInt() and 0xFF)
        // Блок цвета 2×2 (колонки 2–3): прозрачность — средняя по блоку.
        assertEquals((255 + 128 + 2) / 4, img.ca[1].toInt() and 0xFF)
        // Общая прозрачность 50 %.
        val half = YuvaImage.fromArgb(px, w, h, 0.5f)
        assertEquals(127, half.a[2].toInt() and 0xFF)
    }

    /** Кадр 4:2:0: I420 (шаг точки 1) или NV12 (U и V через одну, шаг 2). */
    private class Frame(val w: Int, val h: Int, semiPlanar: Boolean) {
        val yRow = w + 8
        val y: ByteBuffer = ByteBuffer.allocateDirect(yRow * h)
        val u: ByteBuffer
        val v: ByteBuffer
        val uRow: Int
        val pix: Int

        init {
            for (i in 0 until y.capacity()) y.put(i, 16)
            if (semiPlanar) {
                uRow = w + 8
                pix = 2
                val uv = ByteBuffer.allocateDirect(uRow * h / 2)
                for (i in 0 until uv.capacity()) uv.put(i, 128.toByte())
                u = uv.duplicate()
                v = uv.duplicate().apply { position(1) }.slice()
            } else {
                uRow = w / 2 + 4
                pix = 1
                u = ByteBuffer.allocateDirect(uRow * h / 2)
                v = ByteBuffer.allocateDirect(uRow * h / 2)
                for (i in 0 until u.capacity()) { u.put(i, 128.toByte()); v.put(i, 128.toByte()) }
            }
        }

        val target get() = YuvTarget(y, yRow, u, uRow, pix, v, uRow, pix, w, h)
        fun yAt(x: Int, yy: Int) = y.get(yy * yRow + x).toInt() and 0xFF
        fun uAt(x: Int, yy: Int) = u.get((yy / 2) * uRow + (x / 2) * pix).toInt() and 0xFF
        fun vAt(x: Int, yy: Int) = v.get((yy / 2) * uRow + (x / 2) * pix).toInt() and 0xFF
    }

    @Test
    fun blendOpaqueSquareIntoBothLayouts() {
        for (semi in listOf(false, true)) {
            val f = Frame(16, 8, semi)
            val img = YuvaImage.fromArgb(IntArray(16) { 0xFFFF0000.toInt() }, 4, 4, 1f)
            YuvBlend.blend(img, 0, 0, 4, 4, f.target, 2, 2, ByteArray(16))
            val yRed = OverlayMath.lumaOf(255, 0, 0)
            for (yy in 0 until 8) for (x in 0 until 16) {
                val inside = x in 2..5 && yy in 2..5
                assertEquals("semi=$semi ($x,$yy)", if (inside) yRed else 16, f.yAt(x, yy))
                assertEquals(if (inside) OverlayMath.crOf(255, 0, 0) else 128, f.vAt(x, yy))
                assertEquals(if (inside) OverlayMath.cbOf(255, 0, 0) else 128, f.uAt(x, yy))
            }
            assertEquals(0, f.y.position())
        }
    }

    @Test
    fun blendClipsAtFrameEdges() {
        val f = Frame(8, 4, true)
        val img = YuvaImage.fromArgb(IntArray(6 * 4) { 0xFFFFFFFF.toInt() }, 6, 4, 1f)
        // Частично за левым верхним и за правым нижним краем — без исключений.
        YuvBlend.blend(img, 0, 0, 6, 4, f.target, -3, -2, ByteArray(8))
        YuvBlend.blend(img, 0, 0, 6, 4, f.target, 6, 2, ByteArray(8))
        assertEquals(255, f.yAt(0, 0))
        assertEquals(255, f.yAt(2, 1))
        assertEquals(16, f.yAt(3, 0))
        assertEquals(16, f.yAt(3, 2))
        assertEquals(255, f.yAt(7, 3))
        assertEquals(16, f.yAt(5, 3))
        // Участок картинки (кусок бегущей строки).
        val g = Frame(8, 4, false)
        YuvBlend.blend(img, 4, 0, 2, 4, g.target, 0, 0, ByteArray(8))
        assertEquals(255, g.yAt(1, 3))
        assertEquals(16, g.yAt(2, 0))
    }

    @Test
    fun fillBandWithAlpha() {
        val f = Frame(8, 4, false)
        YuvBlend.fill(IRect(0, 2, 8, 2), 0, 128, 128, 128, f.target, ByteArray(8))
        assertEquals(16, f.yAt(3, 1))
        assertEquals(8, f.yAt(3, 2), 1)
        assertEquals(8, f.yAt(7, 3), 1)
        // За пределами кадра — ничего.
        YuvBlend.fill(IRect(-5, -5, 3, 3), 0, 0, 0, 255, f.target, ByteArray(8))
        assertEquals(16, f.yAt(0, 0))
    }

    @Test
    fun tickerOncePassesAcrossFrame() {
        val t = TickerTiming(TickerTiming.ONCE, startSec = 10.0, periodSec = 300.0, passes = 1,
            frameW = 1000f, textW = 500f, spacing = 800f, speed = 100f)
        val xs = FloatArray(8)
        assertFalse(t.active(9.9))
        assertEquals(0, t.copies(9.9, xs))
        assertEquals(15.0, t.showSec, 1e-9) // (1000 + 500) / 100
        assertTrue(t.active(10.0))
        assertEquals(0, t.copies(10.0, xs)) // ещё за правым краем
        assertEquals(1, t.copies(11.0, xs))
        assertEquals(900f, xs[0], 1e-3f)
        assertEquals(1, t.copies(24.9, xs))
        assertTrue(xs[0] + 500f > 0f)
        assertFalse(t.active(25.1))
        assertFalse(t.active(400.0))
    }

    @Test
    fun tickerRepeatsAndPasses() {
        val t = TickerTiming(TickerTiming.REPEAT, startSec = 5.0, periodSec = 60.0, passes = 3,
            frameW = 1000f, textW = 300f, spacing = 700f, speed = 200f)
        // Показ: (1000 + 2·700 + 300) / 200 = 13.5 с.
        assertEquals(13.5, t.showSec, 1e-9)
        val xs = FloatArray(8)
        assertTrue(t.active(5.0 + 60.0 + 1.0))
        assertFalse(t.active(5.0 + 30.0))
        // Через 6 с после начала: копии в 1000−1200 = −200, +700 = 500, третья (1200) ещё не въехала.
        val n = t.copies(11.0, xs)
        assertEquals(2, n)
        assertEquals(-200f, xs[0], 1e-3f)
        assertEquals(500f, xs[1], 1e-3f)
        // Период не короче показа.
        val fast = TickerTiming(TickerTiming.REPEAT, 0.0, 1.0, 1, 1000f, 300f, 700f, 200f)
        assertTrue(fast.periodSec >= fast.showSec + 1.0)
    }

    @Test
    fun tickerAlwaysFillsFrameAfterLongTime() {
        val t = TickerTiming(TickerTiming.ALWAYS, startSec = 0.0, periodSec = 0.0, passes = 1,
            frameW = 1920f, textW = 900f, spacing = 1500f, speed = 190f)
        val xs = FloatArray(16)
        for (sec in listOf(30.0, 3600.0, 7.5 * 3600)) {
            val n = t.copies(sec, xs)
            assertTrue("t=$sec n=$n", n in 1..3)
            for (i in 0 until n) {
                assertTrue(xs[i] < 1920f && xs[i] + 900f > 0f)
                if (i > 0) assertEquals(1500f, xs[i] - xs[i - 1], 0.6f)
            }
        }
    }

    private fun assertEquals(expected: Double, actual: Double, delta: Double) = org.junit.Assert.assertEquals(expected, actual, delta)
    private fun assertEquals(expected: Float, actual: Float, delta: Float) = org.junit.Assert.assertEquals(expected, actual, delta)
    private fun assertEquals(expected: Any?, actual: Any?) = org.junit.Assert.assertEquals(expected, actual)
    private fun assertEquals(msg: String, expected: Any?, actual: Any?) = org.junit.Assert.assertEquals(msg, expected, actual)
}
