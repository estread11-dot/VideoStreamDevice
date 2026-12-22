package com.example.videostreamdevice

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.math.max
import kotlin.math.roundToInt

/** Где на кадре стоит подпись или логотип. */
enum class Anchor(val label: String, val top: Boolean, val align: Int) {
    TOP_LEFT("↖", true, -1),
    TOP_CENTER("↑", true, 0),
    TOP_RIGHT("↗", true, 1),
    BOTTOM_LEFT("↙", false, -1),
    BOTTOM_CENTER("↓", false, 0),
    BOTTOM_RIGHT("↘", false, 1);

    companion object {
        fun of(name: String?, def: Anchor) = entries.firstOrNull { it.name == name } ?: def
    }
}

/** Как выглядит текст: шрифт, насыщенность, размер, цвет, обводка, тень, подложка. */
data class TextStyle(
    val font: String = FontCatalog.DEFAULT_ID,
    /** Насыщенность 100 (тонкий) … 900 (сверхжирный). */
    val weight: Int = 700,
    val italic: Boolean = false,
    /** ЗАГЛАВНЫМИ буквами. */
    val caps: Boolean = false,
    /** Разрядка (расстояние между буквами), доля размера букв. */
    val spacing: Float = 0f,
    /** Размер букв, % от короткой стороны кадра. */
    val size: Float = 5f,
    val color: Int = Color.WHITE,
    val outline: Boolean = true,
    val outlineColor: Int = Color.BLACK,
    /** Толщина обводки, % от размера букв. */
    val outlineWidth: Float = 8f,
    val shadow: Boolean = true,
    /** Подложка (плашка) под текстом. */
    val plate: Boolean = false,
    val plateColor: Int = 0x99000000.toInt(),
) {
    fun toJson(): JSONObject = JSONObject()
        .put("font", font).put("weight", weight).put("italic", italic).put("caps", caps)
        .put("spacing", spacing.toDouble()).put("size", size.toDouble()).put("color", colorStr(color))
        .put("outline", outline).put("outlineColor", colorStr(outlineColor)).put("outlineWidth", outlineWidth.toDouble())
        .put("shadow", shadow).put("plate", plate).put("plateColor", colorStr(plateColor))

    companion object {
        fun fromJson(o: JSONObject?, def: TextStyle): TextStyle {
            if (o == null) return def
            return TextStyle(
                font = o.optString("font", def.font),
                weight = o.optInt("weight", def.weight).coerceIn(100, 900),
                italic = o.optBoolean("italic", def.italic),
                caps = o.optBoolean("caps", def.caps),
                spacing = o.optDouble("spacing", def.spacing.toDouble()).toFloat().coerceIn(-0.05f, 0.5f),
                size = o.optDouble("size", def.size.toDouble()).toFloat().coerceIn(1f, 30f),
                color = parseColor(o.optString("color"), def.color),
                outline = o.optBoolean("outline", def.outline),
                outlineColor = parseColor(o.optString("outlineColor"), def.outlineColor),
                outlineWidth = o.optDouble("outlineWidth", def.outlineWidth.toDouble()).toFloat().coerceIn(1f, 40f),
                shadow = o.optBoolean("shadow", def.shadow),
                plate = o.optBoolean("plate", def.plate),
                plateColor = parseColor(o.optString("plateColor"), def.plateColor),
            )
        }
    }
}

/** Подпись в углу кадра (имя автора, канал). */
data class CaptionSettings(
    val enabled: Boolean = false,
    val text: String = "",
    val style: TextStyle = TextStyle(),
    val anchor: Anchor = Anchor.BOTTOM_RIGHT,
    val opacity: Float = 0.9f,
) {
    fun visible() = enabled && text.isNotBlank()
    fun toJson(): JSONObject = JSONObject().put("enabled", enabled).put("text", text).put("style", style.toJson())
        .put("anchor", anchor.name).put("opacity", opacity.toDouble())

    companion object {
        fun fromJson(o: JSONObject?, d: CaptionSettings = CaptionSettings()): CaptionSettings {
            if (o == null) return d
            return CaptionSettings(
                enabled = o.optBoolean("enabled", d.enabled),
                text = o.optString("text", d.text).take(MAX_TEXT),
                style = TextStyle.fromJson(o.optJSONObject("style"), d.style),
                anchor = Anchor.of(o.optString("anchor"), d.anchor),
                opacity = o.optDouble("opacity", d.opacity.toDouble()).toFloat().coerceIn(0.1f, 1f),
            )
        }
    }
}

/** Логотип (картинка пользователя). */
data class LogoSettings(
    val enabled: Boolean = false,
    /** Ширина, % от короткой стороны кадра. */
    val size: Float = 18f,
    val anchor: Anchor = Anchor.TOP_RIGHT,
    val opacity: Float = 0.9f,
    /** Сделать белый фон картинки прозрачным (для логотипов на белом). */
    val whiteToAlpha: Boolean = false,
) {
    fun toJson(): JSONObject = JSONObject().put("enabled", enabled).put("size", size.toDouble())
        .put("anchor", anchor.name).put("opacity", opacity.toDouble()).put("whiteToAlpha", whiteToAlpha)

    companion object {
        fun fromJson(o: JSONObject?, d: LogoSettings = LogoSettings()): LogoSettings {
            if (o == null) return d
            return LogoSettings(
                enabled = o.optBoolean("enabled", d.enabled),
                size = o.optDouble("size", d.size.toDouble()).toFloat().coerceIn(3f, 60f),
                anchor = Anchor.of(o.optString("anchor"), d.anchor),
                opacity = o.optDouble("opacity", d.opacity.toDouble()).toFloat().coerceIn(0.1f, 1f),
                whiteToAlpha = o.optBoolean("whiteToAlpha", d.whiteToAlpha),
            )
        }
    }
}

/** Бегущая строка. */
data class TickerSettings(
    val enabled: Boolean = false,
    val text: String = "",
    val style: TextStyle = TextStyle(size = 4.5f, weight = 600, outline = false, shadow = false),
    /** Вверху кадра (иначе внизу). */
    val top: Boolean = false,
    /** Скорость: 1 — медленно, 2 — обычно, 3 — быстро. */
    val speed: Int = 2,
    /** Когда показывать: TickerTiming.ALWAYS / ONCE / REPEAT. */
    val mode: Int = TickerTiming.ONCE,
    /** Через сколько секунд от начала записи появиться. */
    val startSec: Int = 10,
    /** Повторять каждые N минут (режим REPEAT). */
    val everyMin: Int = 5,
    /** Сколько раз подряд проходит строка за один показ. */
    val passes: Int = 1,
    /** Полоса-подложка во всю ширину кадра. */
    val band: Boolean = true,
    val bandColor: Int = 0xB3000000.toInt(),
) {
    fun visible() = enabled && text.isNotBlank()
    fun toJson(): JSONObject = JSONObject().put("enabled", enabled).put("text", text).put("style", style.toJson())
        .put("top", top).put("speed", speed).put("mode", mode).put("startSec", startSec).put("everyMin", everyMin)
        .put("passes", passes).put("band", band).put("bandColor", colorStr(bandColor))

    companion object {
        fun fromJson(o: JSONObject?, d: TickerSettings = TickerSettings()): TickerSettings {
            if (o == null) return d
            return TickerSettings(
                enabled = o.optBoolean("enabled", d.enabled),
                text = o.optString("text", d.text).take(MAX_TEXT),
                style = TextStyle.fromJson(o.optJSONObject("style"), d.style),
                top = o.optBoolean("top", d.top),
                speed = o.optInt("speed", d.speed).coerceIn(1, 3),
                mode = o.optInt("mode", d.mode).coerceIn(0, 2),
                startSec = o.optInt("startSec", d.startSec).coerceIn(0, 24 * 3600),
                everyMin = o.optInt("everyMin", d.everyMin).coerceIn(1, 240),
                passes = o.optInt("passes", d.passes).coerceIn(1, 5),
                band = o.optBoolean("band", d.band),
                bandColor = parseColor(o.optString("bandColor"), d.bandColor),
            )
        }
    }
}

/** Все надписи вместе. */
data class OverlaySettings(
    val caption: CaptionSettings = CaptionSettings(),
    val logo: LogoSettings = LogoSettings(),
    val ticker: TickerSettings = TickerSettings(),
    /** Отступ от краёв кадра, % от короткой стороны. */
    val margin: Float = 3f,
) {
    fun toJson(): JSONObject = JSONObject().put("caption", caption.toJson()).put("logo", logo.toJson())
        .put("ticker", ticker.toJson()).put("margin", margin.toDouble())

    companion object {
        fun fromJson(o: JSONObject?): OverlaySettings {
            if (o == null) return OverlaySettings()
            val d = OverlaySettings()
            return OverlaySettings(
                caption = CaptionSettings.fromJson(o.optJSONObject("caption")),
                logo = LogoSettings.fromJson(o.optJSONObject("logo")),
                ticker = TickerSettings.fromJson(o.optJSONObject("ticker")),
                margin = o.optDouble("margin", d.margin.toDouble()).toFloat().coerceIn(0f, 20f),
            )
        }
    }
}

const val MAX_TEXT = 300

fun colorStr(c: Int): String = String.format("#%08X", c)

fun parseColorOrNull(s: String?): Int? {
    if (s.isNullOrBlank()) return null
    return try {
        val t = s.trim().removePrefix("#")
        when (t.length) {
            6 -> (0xFF000000.toInt() or t.toLong(16).toInt())
            8 -> t.toLong(16).toInt()
            else -> null
        }
    } catch (_: Exception) { null }
}

fun parseColor(s: String?, def: Int): Int {
    if (s.isNullOrBlank()) return def
    return try {
        val t = s.trim().removePrefix("#")
        when (t.length) {
            6 -> (0xFF000000.toInt() or t.toLong(16).toInt())
            8 -> t.toLong(16).toInt()
            else -> def
        }
    } catch (_: Exception) { def }
}

/**
 * Текущие настройки надписей — одни на всё приложение (экран камеры, экран настроек,
 * команды с компьютера). Хранятся в SharedPreferences, логотип и свой шрифт — файлами.
 */
object OverlayStore {
    private const val TAG = "OverlayStore"
    private const val PREFS = "overlay"
    private const val KEY = "settings"
    private const val KEY_FONT_NAME = "customFontName"
    /** Логотип хранится уменьшенным: не больше 1024 точек по большей стороне. */
    private const val LOGO_MAX_SIDE = 1024
    private const val MAX_INPUT_BYTES = 30 * 1024 * 1024

    @Volatile var settings: OverlaySettings = OverlaySettings()
        private set
    /** Меняется при каждом изменении настроек, логотипа или своего шрифта. */
    @Volatile var version: Int = 0
        private set
    @Volatile var customFontName: String? = null
        private set
    /** Меняются при замене логотипа и своего шрифта (окну на компьютере — прислать заново). */
    @Volatile var logoRev: Int = 0
        private set
    @Volatile var fontRev: Int = 0
        private set
    private var loaded = false
    private val listeners = CopyOnWriteArrayList<() -> Unit>()

    @Synchronized
    fun init(ctx: Context) {
        if (loaded) return
        val p = ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        settings = try {
            OverlaySettings.fromJson(p.getString(KEY, null)?.let { JSONObject(it) })
        } catch (e: Exception) {
            Log.w(TAG, "bad settings", e)
            OverlaySettings()
        }
        customFontName = if (customFontFile(ctx).exists()) p.getString(KEY_FONT_NAME, null) ?: "свой шрифт" else null
        loaded = true
        version++
    }

    fun addListener(l: () -> Unit) { listeners.add(l) }
    fun removeListener(l: () -> Unit) { listeners.remove(l) }

    fun update(ctx: Context, s: OverlaySettings) {
        init(ctx)
        settings = s
        ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(KEY, s.toJson().toString()).apply()
        changed()
    }

    private fun changed() {
        version++
        for (l in listeners) try { l() } catch (e: Exception) { Log.w(TAG, "listener", e) }
    }

    fun overlayDir(ctx: Context) = File(ctx.applicationContext.filesDir, "overlay").apply { mkdirs() }
    fun logoFile(ctx: Context) = File(overlayDir(ctx), "logo.png")
    fun customFontFile(ctx: Context) = File(overlayDir(ctx), "custom_font")
    fun hasLogo(ctx: Context) = logoFile(ctx).exists()

    /** Видно ли на кадре хоть что-то. */
    /** Включена хоть одна надпись, пусть пока и без текста. */
    fun anyEnabled(): Boolean = settings.let { it.caption.enabled || it.logo.enabled || it.ticker.enabled }

    fun anyVisible(ctx: Context): Boolean {
        init(ctx)
        val s = settings
        return s.caption.visible() || (s.logo.enabled && hasLogo(ctx)) || s.ticker.visible()
    }

    /** Новый логотип из файла картинки (PNG, JPEG, WebP, HEIF…). null — удалить. @return текст ошибки или null. */
    fun setLogo(ctx: Context, bytes: ByteArray?): String? {
        init(ctx)
        if (bytes == null || bytes.isEmpty()) {
            logoFile(ctx).delete()
            logoRev++
            changed()
            return null
        }
        if (bytes.size > MAX_INPUT_BYTES) return "Картинка слишком большая (больше 30 МБ)."
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            return "Не удалось прочитать картинку. Подойдут PNG (лучше с прозрачным фоном), JPEG или WebP."
        }
        var sample = 1
        while (max(bounds.outWidth, bounds.outHeight) / (sample * 2) >= LOGO_MAX_SIDE) sample *= 2
        val opts = BitmapFactory.Options().apply { inSampleSize = sample; inPreferredConfig = Bitmap.Config.ARGB_8888 }
        val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
            ?: return "Не удалось прочитать картинку."
        val scale = LOGO_MAX_SIDE.toFloat() / max(bmp.width, bmp.height)
        val out = if (scale < 1f) Bitmap.createScaledBitmap(bmp, max(1, (bmp.width * scale).roundToInt()),
            max(1, (bmp.height * scale).roundToInt()), true) else bmp
        val tmp = File(overlayDir(ctx), "logo.tmp")
        FileOutputStream(tmp).use { out.compress(Bitmap.CompressFormat.PNG, 100, it) }
        if (!tmp.renameTo(logoFile(ctx))) {
            logoFile(ctx).delete()
            tmp.renameTo(logoFile(ctx))
        }
        logoRev++
        changed()
        return null
    }

    /** Свой шрифт (TTF/OTF). null — удалить. @return текст ошибки или null. */
    fun setCustomFont(ctx: Context, bytes: ByteArray?, name: String?): String? {
        init(ctx)
        val f = customFontFile(ctx)
        if (bytes == null) {
            f.delete()
            customFontName = null
            FontCatalog.forgetCustom()
            fontRev++
            changed()
            return null
        }
        if (bytes.size > MAX_INPUT_BYTES) return "Файл шрифта слишком большой."
        if (!FontCatalog.looksLikeFont(bytes)) return "Это не файл шрифта. Подойдут файлы .ttf и .otf."
        val tmp = File(overlayDir(ctx), "font.tmp")
        tmp.writeBytes(bytes)
        if (!FontCatalog.canLoad(tmp)) {
            tmp.delete()
            return "Телефон не смог открыть этот шрифт."
        }
        f.delete()
        tmp.renameTo(f)
        val clean = (name ?: "свой шрифт").substringBeforeLast('.').take(40)
        customFontName = clean
        ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY_FONT_NAME, clean).apply()
        FontCatalog.forgetCustom()
        fontRev++
        changed()
        return null
    }
}
