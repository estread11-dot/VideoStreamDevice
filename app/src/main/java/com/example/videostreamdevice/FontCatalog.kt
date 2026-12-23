package com.example.videostreamdevice

import android.content.Context
import android.graphics.Paint
import android.graphics.Typeface
import android.util.Log
import java.io.File
import java.io.RandomAccessFile

/**
 * Шрифт для надписей.
 * @param variable у шрифта есть ось насыщенности (wght) — насыщенность меняется плавно;
 *                 иначе «жирный» рисуется искусственно.
 * @param italicFile отдельный файл курсива (иначе курсив — наклоном букв).
 */
class FontInfo(
    val id: String,
    val name: String,
    val note: String,
    val minWeight: Int,
    val maxWeight: Int,
    val variable: Boolean,
    val file: String? = null,
    val italicFile: String? = null,
    val systemFamily: String? = null,
) {
    val hasWeights get() = variable || systemFamily != null

    /**
     * Пределы ползунка насыщенности — в целых сотнях: у своего шрифта они бывают любыми (1…1000, 250…900),
     * а ползунок с шагом 100 на таких пределах роняет приложение. null — выбирать не из чего.
     */
    val weightSteps: IntRange?
        get() {
            val lo = (minWeight + 99) / 100 * 100
            val hi = minOf(maxWeight, 900) / 100 * 100
            return if (hasWeights && hi > lo) lo..hi else null
        }
}

/**
 * Шрифты надписей: встроенные свободные шрифты с кириллицей (лицензия SIL OFL, файлы в assets/fonts),
 * системные шрифты телефона и свой шрифт пользователя.
 */
object FontCatalog {
    private const val TAG = "FontCatalog"
    const val DEFAULT_ID = "asset:Montserrat"
    const val CUSTOM_ID = "custom"

    val bundled = listOf(
        FontInfo("asset:Montserrat", "Montserrat", "современный", 100, 900, true, "Montserrat-VF.ttf", "Montserrat-Italic-VF.ttf"),
        FontInfo("asset:Rubik", "Rubik", "мягкий", 300, 900, true, "Rubik-VF.ttf", "Rubik-Italic-VF.ttf"),
        FontInfo("asset:Unbounded", "Unbounded", "широкий", 200, 900, true, "Unbounded-VF.ttf"),
        FontInfo("asset:Oswald", "Oswald", "узкий", 200, 700, true, "Oswald-VF.ttf"),
        FontInfo("asset:PlayfairDisplay", "Playfair Display", "с засечками", 400, 900, true, "PlayfairDisplay-VF.ttf", "PlayfairDisplay-Italic-VF.ttf"),
        FontInfo("asset:Comfortaa", "Comfortaa", "округлый", 300, 700, true, "Comfortaa-VF.ttf"),
        FontInfo("asset:Caveat", "Caveat", "рукописный", 400, 700, true, "Caveat-VF.ttf"),
        FontInfo("asset:Lobster", "Lobster", "каллиграфия", 400, 400, false, "Lobster-Regular.ttf"),
        FontInfo("asset:Pacifico", "Pacifico", "кистью", 400, 400, false, "Pacifico-Regular.ttf"),
        FontInfo("asset:RussoOne", "Russo One", "спортивный", 400, 400, false, "RussoOne-Regular.ttf"),
        FontInfo("asset:PressStart2P", "Press Start 2P", "пиксельный", 400, 400, false, "PressStart2P-Regular.ttf"),
    )

    val system = listOf(
        FontInfo("sys:sans-serif", "Системный", "шрифт телефона", 100, 900, false, systemFamily = "sans-serif"),
        FontInfo("sys:sans-serif-condensed", "Системный узкий", "шрифт телефона", 300, 700, false, systemFamily = "sans-serif-condensed"),
        FontInfo("sys:serif", "Системный с засечками", "шрифт телефона", 400, 700, false, systemFamily = "serif"),
        FontInfo("sys:monospace", "Моноширинный", "шрифт телефона", 400, 700, false, systemFamily = "monospace"),
    )

    private val cache = HashMap<String, Typeface>()
    /** Сведения о своём шрифте и номер его замены (OverlayStore.fontRev), для которого они прочитаны. */
    private class Custom(val rev: Int, val info: FontInfo)
    @Volatile private var customInfo: Custom? = null

    /** Все шрифты для выбора: встроенные, системные и свой (если загружен). */
    fun all(ctx: Context): List<FontInfo> {
        val c = custom(ctx)
        return if (c != null) bundled + system + c else bundled + system
    }

    fun find(ctx: Context, id: String): FontInfo =
        all(ctx).firstOrNull { it.id == id } ?: bundled.first()

    private fun custom(ctx: Context): FontInfo? {
        OverlayStore.init(ctx)
        val rev = OverlayStore.fontRev // до чтения файла: если шрифт заменят, пока читаем, прочитанное не запомнится
        val name = OverlayStore.customFontName ?: return null
        customInfo?.let { if (it.rev == rev) return it.info }
        val f = OverlayStore.customFontFile(ctx)
        if (!f.exists()) return null
        val axis = try { weightAxis(f) } catch (e: Exception) { null }
        val info = FontInfo(CUSTOM_ID, name, "свой шрифт", axis?.first ?: 400, axis?.second ?: 400, axis != null)
        customInfo = Custom(rev, info)
        return info
    }

    @Synchronized
    fun forgetCustom() {
        customInfo = null
        cache.keys.filter { it.startsWith(CUSTOM_ID) }.forEach { cache.remove(it) }
    }

    /**
     * Настроить кисть под шрифт, насыщенность и курсив. Для шрифтов с осью насыщенности она задаётся
     * точно, у системных выбирается ближайшая, у остальных «жирный» и «курсив» рисуются искусственно.
     */
    fun apply(ctx: Context, paint: Paint, font: FontInfo, weight: Int, italic: Boolean) {
        val w = weight.coerceIn(font.minWeight, font.maxWeight)
        val realItalic = italic && (font.italicFile != null || font.systemFamily != null)
        paint.typeface = typeface(ctx, font, italic, w)
        paint.fontVariationSettings = if (font.variable) "'wght' $w" else null
        paint.isFakeBoldText = !font.hasWeights && weight >= 600
        paint.textSkewX = if (italic && !realItalic) -0.2f else 0f
    }

    @Synchronized
    private fun typeface(ctx: Context, font: FontInfo, italic: Boolean, weight: Int): Typeface {
        val family = font.systemFamily
        if (family != null) {
            val key = "${font.id}|$weight|$italic"
            return cache.getOrPut(key) { Typeface.create(Typeface.create(family, Typeface.NORMAL), weight, italic) }
        }
        val useItalic = italic && font.italicFile != null
        val key = "${font.id}|$useItalic"
        cache[key]?.let { return it }
        val tf = try {
            when {
                font.id == CUSTOM_ID -> Typeface.Builder(OverlayStore.customFontFile(ctx)).build()
                else -> Typeface.Builder(ctx.assets, "fonts/" + (if (useItalic) font.italicFile else font.file)).build()
            }
        } catch (e: Exception) {
            Log.w(TAG, "font ${font.id}", e)
            null
        } ?: Typeface.DEFAULT
        cache[key] = tf
        return tf
    }

    /** Шрифт для списка выбора: обычная насыщенность (у переменных шрифтов по умолчанию бывает «тонкий»). */
    @Synchronized
    fun previewTypeface(ctx: Context, f: FontInfo): Typeface {
        val key = "${f.id}|preview"
        cache[key]?.let { return it }
        val w = 500.coerceIn(f.minWeight, f.maxWeight)
        val family = f.systemFamily
        val tf = if (family != null) Typeface.create(Typeface.create(family, Typeface.NORMAL), w, false) else try {
            val b = if (f.id == CUSTOM_ID) Typeface.Builder(OverlayStore.customFontFile(ctx))
                else Typeface.Builder(ctx.assets, "fonts/" + f.file)
            if (f.variable) b.setFontVariationSettings("'wght' $w")
            b.build()
        } catch (e: Exception) {
            null
        } ?: Typeface.DEFAULT
        cache[key] = tf
        return tf
    }

    /** Похоже ли на файл шрифта (TrueType, OpenType, коллекция). */
    fun looksLikeFont(b: ByteArray): Boolean {
        if (b.size < 12) return false
        val tag = ((b[0].toInt() and 0xFF) shl 24) or ((b[1].toInt() and 0xFF) shl 16) or
            ((b[2].toInt() and 0xFF) shl 8) or (b[3].toInt() and 0xFF)
        return tag == 0x00010000 || tag == 0x4F54544F /* OTTO */ || tag == 0x74727565 /* true */ || tag == 0x74746366 /* ttcf */
    }

    fun canLoad(f: File): Boolean = try {
        Typeface.Builder(f).build() != null
    } catch (e: Exception) {
        false
    }

    /** Ось насыщенности переменного шрифта (таблица fvar): (min, max) или null. */
    fun weightAxis(f: File): Pair<Int, Int>? = RandomAccessFile(f, "r").use { raf ->
        fun u16(at: Long): Int { raf.seek(at); return (raf.read() shl 8) or raf.read() }
        fun u32(at: Long): Long { raf.seek(at); return (raf.readInt().toLong() and 0xFFFFFFFFL) }
        val numTables = u16(4)
        var fvar = -1L
        for (i in 0 until numTables) {
            val rec = 12L + 16L * i
            raf.seek(rec)
            val tag = ByteArray(4).also { raf.readFully(it) }
            if (String(tag, Charsets.US_ASCII) == "fvar") { fvar = u32(rec + 8); break }
        }
        if (fvar < 0) return@use null
        val axesOffset = u16(fvar + 4)
        val axisCount = u16(fvar + 8)
        val axisSize = u16(fvar + 10)
        for (i in 0 until axisCount) {
            val p = fvar + axesOffset + i.toLong() * axisSize
            raf.seek(p)
            val tag = ByteArray(4).also { raf.readFully(it) }
            if (String(tag, Charsets.US_ASCII) == "wght") {
                val min = raf.readInt() / 65536
                raf.readInt() // по умолчанию
                val max = raf.readInt() / 65536
                // В испорченном файле пределы бывают перепутаны.
                return@use minOf(min, max).coerceIn(1, 1000) to maxOf(min, max).coerceIn(1, 1000)
            }
        }
        null
    }

    /** Подпись насыщенности для экрана настроек. */
    fun weightName(w: Int) = when {
        w <= 150 -> "тонкий"
        w <= 250 -> "очень светлый"
        w <= 350 -> "светлый"
        w <= 450 -> "обычный"
        w <= 550 -> "средний"
        w <= 650 -> "полужирный"
        w <= 750 -> "жирный"
        w <= 850 -> "очень жирный"
        else -> "сверхжирный"
    }
}
