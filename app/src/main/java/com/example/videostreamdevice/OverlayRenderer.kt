package com.example.videostreamdevice

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.util.Log
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Готовая картинка надписи на прямом кадре: где стоит и с какой прозрачностью. */
class OverlayElement(val bitmap: Bitmap, val x: Int, val y: Int, val alpha: Float)

/** Бегущая строка: картинка текста, полоса и расписание. */
class TickerLayer(
    val strip: Bitmap,
    val bandTop: Int,
    val bandH: Int,
    val textTop: Int,
    val band: Boolean,
    val bandColor: Int,
    val timing: TickerTiming,
)

/**
 * Надписи для кадра определённого размера (в прямой ориентации, как увидит зритель).
 * Объект не потокобезопасен: у каждого потока, который рисует, — свой экземпляр.
 */
class OverlayScene(val width: Int, val height: Int, val elements: List<OverlayElement>, val ticker: TickerLayer?) {
    private val paint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG)
    private val bandPaint = Paint()
    private val xs = FloatArray(16)

    val isEmpty get() = elements.isEmpty() && ticker == null

    /** Нарисовать на холсте в координатах прямого кадра. [t] — секунды от начала записи (< 0 — запись не идёт). */
    fun draw(canvas: Canvas, t: Double) {
        val tk = ticker
        if (tk != null && t >= 0) {
            if (tk.band && tk.timing.active(t)) {
                bandPaint.color = tk.bandColor
                canvas.drawRect(0f, tk.bandTop.toFloat(), width.toFloat(), (tk.bandTop + tk.bandH).toFloat(), bandPaint)
            }
            paint.alpha = 255
            val n = tk.timing.copies(t, xs)
            for (i in 0 until n) canvas.drawBitmap(tk.strip, xs[i], tk.textTop.toFloat(), paint)
        }
        for (e in elements) {
            paint.alpha = (e.alpha * 255).roundToInt().coerceIn(0, 255)
            canvas.drawBitmap(e.bitmap, e.x.toFloat(), e.y.toFloat(), paint)
        }
    }

    /** Бегущая строка сейчас на экране (чтобы перерисовывать предпросмотр). */
    fun tickerActive(t: Double) = ticker != null && t >= 0 && ticker.timing.active(t)
}

/** Рисует надписи по настройкам. */
object OverlayRenderer {
    private const val TAG = "OverlayRenderer"
    /** Скорость бегущей строки, размеров букв в секунду: медленно / обычно / быстро. */
    private val SPEEDS = floatArrayOf(2.5f, 4f, 6f)

    /** @return null — показывать нечего. */
    fun build(ctx: Context, s: OverlaySettings, w: Int, h: Int): OverlayScene? {
        if (w < 16 || h < 16) return null
        val short = min(w, h)
        val margin = (s.margin / 100f * short).roundToInt()

        // Бегущая строка — у края кадра; подпись и логотип у того же края сдвигаются, чтобы не перекрываться.
        var ticker: TickerLayer? = null
        var reserveTop = 0
        var reserveBottom = 0
        if (s.ticker.visible()) {
            val st = s.ticker.style.copy(plate = false)
            // Несколько строк текста идут друг за другом через «•».
            val line = lettering(s.ticker.text.split('\n').map { it.trim() }.filter { it.isNotEmpty() }.joinToString("   •   "), st)
            // Размер букв — один на всё, что от него зависит: ширину строки, полосу, скорость и расстояние между копиями.
            val maxStrip = TextFit.MAX_STRIP * short
            val ts = TextFit.stripSize(st.size / 100f * short, maxStrip) { Look(ctx, st, it).blockWidth(listOf(line)) }
            val strip = renderText(Look(ctx, st, ts), listOf(line), -1, maxStrip)
            if (strip != null) {
                val pad = (0.22f * ts).roundToInt()
                val bandH = strip.height + 2 * pad
                val bandTop = when {
                    s.ticker.top && s.ticker.band -> 0
                    s.ticker.top -> margin
                    s.ticker.band -> h - bandH
                    else -> h - margin - bandH
                }
                val speed = SPEEDS[(s.ticker.speed - 1).coerceIn(0, 2)] * ts
                val gap = max(0.3f * w, 4f * ts)
                val timing = TickerTiming(
                    mode = s.ticker.mode,
                    startSec = s.ticker.startSec.toDouble(),
                    periodSec = s.ticker.everyMin * 60.0,
                    passes = s.ticker.passes,
                    frameW = w.toFloat(),
                    textW = strip.width.toFloat(),
                    spacing = strip.width + gap,
                    speed = speed,
                )
                ticker = TickerLayer(strip, bandTop, bandH, bandTop + pad, s.ticker.band, s.ticker.bandColor, timing)
                val gapPx = max(4, margin / 2)
                if (s.ticker.top) reserveTop = bandTop + bandH + gapPx - margin else reserveBottom = (h - bandTop) + gapPx - margin
                reserveTop = max(0, reserveTop)
                reserveBottom = max(0, reserveBottom)
            }
        }

        // Логотип и подпись: если они в одном углу, логотип стоит дальше от края.
        class Item(val bmp: Bitmap, val anchor: Anchor, val alpha: Float)
        val items = ArrayList<Item>()
        if (s.logo.enabled) renderLogo(ctx, s.logo, short, h / 2)?.let { items.add(Item(it, s.logo.anchor, s.logo.opacity)) }
        if (s.caption.visible()) {
            val st = s.caption.style
            val lines = lettering(s.caption.text, st).split('\n').map { it.trimEnd() }.dropLastWhile { it.isBlank() }
            // Подпись, набранная для горизонтального кадра, в вертикальный может не поместиться: переносим строки.
            val maxW = w - 2 * margin
            val maxH = h - 2 * margin - reserveTop - reserveBottom
            val fit = TextFit.block(lines, st.size / 100f * short, maxW, maxH) { Look(ctx, st, it) }
            renderText(Look(ctx, st, fit.size), fit.lines, s.caption.anchor.align, maxW)?.let {
                items.add(Item(it, s.caption.anchor, s.caption.opacity))
            }
        }
        val elements = ArrayList<OverlayElement>()
        for (anchor in Anchor.entries) {
            val group = items.filter { it.anchor == anchor }
            if (group.isEmpty()) continue
            val gap = max(2, margin / 2)
            // Сверху: логотип, под ним подпись. Снизу: подпись у края, логотип над ней.
            var y = if (anchor.top) margin + reserveTop else h - margin - reserveBottom
            val ordered = if (anchor.top) group else group.reversed()
            for (it in ordered) {
                val bw = it.bmp.width
                val bh = it.bmp.height
                val x = when (anchor.align) {
                    -1 -> margin
                    0 -> (w - bw) / 2
                    else -> w - margin - bw
                }
                val top = if (anchor.top) y else y - bh
                elements.add(OverlayElement(it.bmp, x, top, it.alpha))
                y = if (anchor.top) y + bh + gap else y - bh - gap
            }
        }
        if (elements.isEmpty() && ticker == null) return null
        return OverlayScene(w, h, elements, ticker)
    }

    private fun lettering(text: String, st: TextStyle) = if (st.caps) text.uppercase() else text

    /** Как выглядит текст, если буквы — [ts] точек: кисть, высота строки и поля вокруг букв. */
    private class Look(ctx: Context, val st: TextStyle, val ts: Float) : TextMeasure {
        val fill = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply {
            textSize = ts
            color = st.color
            letterSpacing = st.spacing
            FontCatalog.apply(ctx, this, FontCatalog.find(ctx, st.font), st.weight, st.italic)
        }
        val outline = if (st.outline) st.outlineWidth / 100f * ts else 0f
        val shadowR = if (st.shadow) 0.09f * ts else 0f
        val shadowD = if (st.shadow) 0.05f * ts else 0f
        val ascent: Float
        override val lineH: Float
        override val padX: Float
        override val padY: Float

        init {
            val fm = fill.fontMetrics
            ascent = fm.ascent
            lineH = (fm.descent - fm.ascent) * 1.05f
            val platePad = if (st.plate) 0.3f * ts else 0f
            // Наклонные буквы (курсив) выступают вправо примерно на наклон × размер.
            val lean = abs(fill.textSkewX) * ts + if (st.italic) 0.12f * ts else 0f
            padX = ceil(outline + shadowR + shadowD + platePad + lean + 2f)
            padY = ceil(outline + shadowR + shadowD + platePad + 2f)
        }

        override fun width(s: String) = fill.measureText(s)
        fun blockWidth(lines: List<String>) = ceil(lines.maxOf { width(it) } + 2 * padX).toInt()
    }

    /**
     * Текст (можно в несколько строк) с обводкой, тенью и подложкой, не шире [maxW] точек.
     * [align]: -1 — по левому краю, 0 — по центру, 1 — по правому.
     */
    private fun renderText(look: Look, lines: List<String>, align: Int, maxW: Int): Bitmap? {
        if (lines.all { it.isBlank() }) return null
        val st = look.st
        val bw = look.blockWidth(lines).coerceAtMost(maxW)
        val bh = ceil(lines.size * look.lineH + 2 * look.padY).toInt().coerceAtMost(8192)
        if (bw <= 0 || bh <= 0) return null

        return try {
            val bmp = Bitmap.createBitmap(bw, bh, Bitmap.Config.ARGB_8888)
            val c = Canvas(bmp)
            if (st.plate) {
                val p = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = st.plateColor }
                val r = 0.25f * look.ts
                c.drawRoundRect(RectF(0f, 0f, bw.toFloat(), bh.toFloat()), r, r, p)
            }
            val fill = look.fill
            val stroke = if (look.outline > 0f) Paint(fill).apply {
                style = Paint.Style.STROKE
                strokeWidth = 2 * look.outline
                strokeJoin = Paint.Join.ROUND
                strokeMiter = 2f
                color = st.outlineColor
                if (st.shadow) setShadowLayer(look.shadowR, look.shadowD, look.shadowD, 0xB0000000.toInt())
            } else null
            if (stroke == null && st.shadow) fill.setShadowLayer(look.shadowR, look.shadowD, look.shadowD, 0xB0000000.toInt())
            for ((i, line) in lines.withIndex()) {
                if (line.isBlank()) continue
                val x = when (align) {
                    -1 -> look.padX
                    0 -> (bw - look.width(line)) / 2f
                    else -> bw - look.padX - look.width(line)
                }
                val baseline = look.padY + i * look.lineH - look.ascent
                if (stroke != null) c.drawText(line, x, baseline, stroke)
                c.drawText(line, x, baseline, fill)
            }
            bmp
        } catch (e: Throwable) {
            Log.w(TAG, "text", e)
            null
        }
    }

    /** Логотип нужной ширины (% от короткой стороны кадра), высота не больше [maxH]. */
    fun renderLogo(ctx: Context, s: LogoSettings, short: Int, maxH: Int): Bitmap? {
        val f = OverlayStore.logoFile(ctx)
        if (!f.exists()) return null
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(f.path, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            var tw = max(8, (s.size / 100f * short).roundToInt())
            var th = max(1, (tw.toLong() * bounds.outHeight / bounds.outWidth).toInt())
            if (th > maxH) {
                tw = max(8, (tw.toLong() * maxH / th).toInt())
                th = maxH
            }
            var sample = 1
            while (bounds.outWidth / (sample * 2) >= tw) sample *= 2
            val src = BitmapFactory.decodeFile(f.path, BitmapFactory.Options().apply {
                inSampleSize = sample
                inPreferredConfig = Bitmap.Config.ARGB_8888
            }) ?: return null
            var bmp = Bitmap.createScaledBitmap(src, tw, th, true)
            if (s.whiteToAlpha) bmp = whiteToAlpha(bmp)
            bmp
        } catch (e: Throwable) {
            Log.w(TAG, "logo", e)
            null
        }
    }

    /** Почти белые точки — прозрачные, с мягким переходом. */
    private fun whiteToAlpha(src: Bitmap): Bitmap {
        val bmp = if (src.isMutable) src else src.copy(Bitmap.Config.ARGB_8888, true)
        val w = bmp.width
        val h = bmp.height
        val px = IntArray(w * h)
        bmp.getPixels(px, 0, w, 0, 0, w, h)
        for (i in px.indices) {
            val c = px[i]
            val m = min(Color.red(c), min(Color.green(c), Color.blue(c)))
            if (m > 200) {
                val keep = ((255 - m) * 255 / 55).coerceIn(0, 255)
                val a = (Color.alpha(c) * keep) / 255
                px[i] = (a shl 24) or (c and 0x00FFFFFF)
            }
        }
        bmp.setPixels(px, 0, w, 0, 0, w, h)
        return bmp
    }
}

/**
 * Надписи, впечатываемые прямо в кадры YUV (запись на компьютер и картинка для зрителя).
 * Строится под конкретный буфер: размер, поворот, область кадра.
 */
class YuvOverlay(val scene: OverlayScene, private val rotation: Int, private val crop: Rect) {
    private class Static(val img: YuvaImage, val rect: IRect)
    private val statics = ArrayList<Static>()
    private var strip: YuvaImage? = null
    private val bandYuv = IntArray(4)
    private val xs = FloatArray(16)
    private var row = ByteArray(4096)

    init {
        for (e in scene.elements) {
            val img = toYuva(e.bitmap, e.alpha)
            val r = OverlayMath.toBuffer(IRect(e.x, e.y, e.bitmap.width, e.bitmap.height), rotation, scene.width, scene.height)
                .offset(crop.left, crop.top)
            // Чётные координаты — чтобы блоки цвета 2×2 картинки совпали с блоками кадра.
            statics.add(Static(img, IRect(r.x and 1.inv(), r.y and 1.inv(), r.w, r.h)))
        }
        scene.ticker?.let { tk ->
            strip = toYuva(tk.strip, 1f)
            val c = tk.bandColor
            bandYuv[0] = OverlayMath.lumaOf(Color.red(c), Color.green(c), Color.blue(c))
            bandYuv[1] = OverlayMath.cbOf(Color.red(c), Color.green(c), Color.blue(c))
            bandYuv[2] = OverlayMath.crOf(Color.red(c), Color.green(c), Color.blue(c))
            bandYuv[3] = Color.alpha(c)
        }
    }

    private fun toYuva(b: Bitmap, alpha: Float): YuvaImage {
        val part = IntArray(min(b.width, YuvaImage.PART) * b.height)
        return YuvaImage.fromColumns(b.width, b.height, rotation, alpha) { x, n ->
            b.getPixels(part, 0, n, x, 0, n, b.height)
            part
        }
    }

    fun apply(t: YuvTarget, timeSec: Double) {
        if (row.size < t.width) row = ByteArray(t.width)
        val tk = scene.ticker
        val st = strip
        if (tk != null && st != null && timeSec >= 0) {
            if (tk.band && tk.timing.active(timeSec)) {
                val r = OverlayMath.toBuffer(IRect(0, tk.bandTop, scene.width, tk.bandH), rotation, scene.width, scene.height)
                YuvBlend.fill(r.offset(crop.left, crop.top), bandYuv[0], bandYuv[1], bandYuv[2], bandYuv[3], t, row)
            }
            val n = tk.timing.copies(timeSec, xs)
            val sw = tk.strip.width
            val sh = tk.strip.height
            for (i in 0 until n) {
                val x = xs[i].roundToInt()
                val left = max(0, x)
                val right = min(scene.width, x + sw)
                if (right <= left) continue
                val src = OverlayMath.toBuffer(IRect(left - x, 0, right - left, sh), rotation, sw, sh)
                val dst = OverlayMath.toBuffer(IRect(left, tk.textTop, right - left, sh), rotation, scene.width, scene.height)
                YuvBlend.blend(st, src.x, src.y, src.w, src.h, t, dst.x + crop.left, dst.y + crop.top, row)
            }
        }
        for (s in statics) YuvBlend.blend(s.img, 0, 0, s.img.w, s.img.h, t, s.rect.x, s.rect.y, row)
    }
}

/** Матрица «прямой кадр -> буфер» для холста CameraX (запись в телефон). */
fun displayToBufferMatrix(rotation: Int, dw: Int, dh: Int): Matrix =
    Matrix().apply { setValues(OverlayMath.displayToBufferValues(rotation, dw, dh)) }
