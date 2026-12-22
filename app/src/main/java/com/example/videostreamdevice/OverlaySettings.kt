package com.example.videostreamdevice

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.ImageDecoder
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.nio.ByteBuffer
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.math.max
import kotlin.math.min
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
                spacing = o.number("spacing", def.spacing, -0.05f, 0.5f),
                size = o.number("size", def.size, 1f, 30f),
                color = parseColor(o.optString("color"), def.color),
                outline = o.optBoolean("outline", def.outline),
                outlineColor = parseColor(o.optString("outlineColor"), def.outlineColor),
                outlineWidth = o.number("outlineWidth", def.outlineWidth, 1f, 40f),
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
                opacity = o.number("opacity", d.opacity, 0.1f, 1f),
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
                size = o.number("size", d.size, 3f, 60f),
                anchor = Anchor.of(o.optString("anchor"), d.anchor),
                opacity = o.number("opacity", d.opacity, 0.1f, 1f),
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
                margin = o.number("margin", d.margin, 0f, 20f),
            )
        }
    }
}

const val MAX_TEXT = 300

/** Число из настроек, присланных по сети, — в пределах [min]…[max]. «Не число» (NaN) пределы пропускают, а сохранить его нельзя. */
fun cleanNumber(v: Double, def: Float, min: Float, max: Float): Float = (if (v.isNaN()) def else v.toFloat()).coerceIn(min, max)

private fun JSONObject.number(key: String, def: Float, min: Float, max: Float) = cleanNumber(optDouble(key, def.toDouble()), def, min, max)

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
 * Прочитать файл, но не больше [limit] байт: видео на несколько гигабайт, выбранное по ошибке вместо шрифта,
 * не должно занять всю память приложения.
 */
fun readAtMost(input: InputStream, limit: Int): ByteArray {
    var buf = ByteArray(min(64 * 1024, limit))
    var n = 0
    while (n < limit) {
        if (n == buf.size) buf = buf.copyOf(min(limit.toLong(), n * 2L).toInt())
        val r = input.read(buf, n, buf.size - n)
        if (r < 0) break
        n += r
    }
    return if (n == buf.size) buf else buf.copyOf(n)
}

/**
 * Текущие настройки надписей — одни на всё приложение (экран камеры, экран настроек,
 * команды с компьютера). Хранятся в SharedPreferences, логотип и свой шрифт — файлами.
 *
 * Меняют их и экран телефона, и компьютер, каждый в своём потоке, поэтому запись — под замком. Под ним же
 * экран и камера ждут init(), так что долгое (разбор картинки, запись файла) делается до него.
 */
object OverlayStore {
    private const val TAG = "OverlayStore"
    private const val PREFS = "overlay"
    private const val KEY = "settings"
    private const val KEY_FONT_NAME = "customFontName"
    /** Логотип хранится уменьшенным: не больше 1024 точек по большей стороне. */
    private const val LOGO_MAX_SIDE = 1024
    /** Самый большой файл картинки или шрифта. */
    const val MAX_INPUT_BYTES = 30 * 1024 * 1024
    /** Окончание недописанных файлов. */
    private const val TMP = ".tmp"
    private const val NO_ROOM = "Не удалось сохранить файл: похоже, в памяти телефона нет места. Освободите место и попробуйте ещё раз."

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
        // Приложение закрыли, пока сохранялась картинка или шрифт: недописанное больше не нужно.
        overlayDir(ctx).listFiles { f -> f.name.endsWith(TMP) }?.forEach { it.delete() }
        loaded = true
        version++
    }

    fun addListener(l: () -> Unit) { listeners.add(l) }
    fun removeListener(l: () -> Unit) { listeners.remove(l) }

    fun update(ctx: Context, s: OverlaySettings) {
        init(ctx)
        val json = s.toJson().toString() // если настройки не записать, пусть останутся прежние
        synchronized(this) {
            settings = s
            ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, json).apply()
            version++
        }
        notifyListeners()
    }

    private fun notifyListeners() {
        for (l in listeners) try { l() } catch (e: Exception) { Log.w(TAG, "listener", e) }
    }

    fun overlayDir(ctx: Context) = File(ctx.applicationContext.filesDir, "overlay").apply { mkdirs() }
    fun logoFile(ctx: Context) = File(overlayDir(ctx), "logo.png")
    fun customFontFile(ctx: Context) = File(overlayDir(ctx), "custom_font")
    fun hasLogo(ctx: Context) = logoFile(ctx).exists()

    /** Включена хоть одна надпись, пусть пока и без текста. */
    fun anyEnabled(): Boolean = settings.let { it.caption.enabled || it.logo.enabled || it.ticker.enabled }

    /** Видно ли на кадре хоть что-то. */
    fun anyVisible(ctx: Context): Boolean {
        init(ctx)
        val s = settings
        return s.caption.visible() || (s.logo.enabled && hasLogo(ctx)) || s.ticker.visible()
    }

    /** Новый логотип из файла картинки (PNG, JPEG, WebP, HEIF…). null — удалить. @return текст ошибки или null. */
    fun setLogo(ctx: Context, bytes: ByteArray?): String? {
        init(ctx)
        var tmp: File? = null
        if (bytes != null) {
            if (bytes.size > MAX_INPUT_BYTES) return "Картинка слишком большая (больше 30 МБ). Выберите файл поменьше."
            val pic = decodeLogo(bytes)
                ?: return "Не удалось прочитать картинку. Подойдут PNG (лучше с прозрачным фоном), JPEG или WebP."
            tmp = save(ctx) { pic.compress(Bitmap.CompressFormat.PNG, 100, it) } ?: return NO_ROOM
        }
        synchronized(this) {
            if (!replace(logoFile(ctx), tmp)) return NO_ROOM
            logoRev++
            version++
        }
        notifyListeners()
        return null
    }

    /**
     * Картинка для логотипа, уменьшенная и «прямая»: фото с телефона хранится повёрнутым, с пометкой, как его
     * повернуть. ImageDecoder пометку учитывает сам, BitmapFactory — нет.
     */
    private fun decodeLogo(bytes: ByteArray): Bitmap? = try {
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) { d, info, _ ->
            d.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            d.setOnPartialImageListener { true } // файл обрывается раньше времени — берём, что есть
            val w = info.size.width
            val h = info.size.height
            val scale = LOGO_MAX_SIDE.toFloat() / max(w, h)
            if (scale < 1f) d.setTargetSize(max(1, (w * scale).roundToInt()), max(1, (h * scale).roundToInt()))
        }
    } catch (e: IOException) {
        Log.w(TAG, "logo", e)
        null
    }

    /** Свой шрифт (TTF/OTF). null — удалить. @return текст ошибки или null. */
    fun setCustomFont(ctx: Context, bytes: ByteArray?, name: String?): String? {
        init(ctx)
        var tmp: File? = null
        var clean: String? = null
        if (bytes != null) {
            if (bytes.size > MAX_INPUT_BYTES) return "Файл слишком большой (больше 30 МБ). Подойдут файлы шрифтов .ttf и .otf."
            if (!FontCatalog.looksLikeFont(bytes)) return "Это не файл шрифта. Подойдут файлы .ttf и .otf."
            tmp = save(ctx) { it.write(bytes); true } ?: return NO_ROOM
            if (!FontCatalog.canLoad(tmp)) {
                tmp.delete()
                return "Телефон не смог открыть этот шрифт."
            }
            clean = (name ?: "свой шрифт").substringBeforeLast('.').take(40)
        }
        synchronized(this) {
            if (!replace(customFontFile(ctx), tmp)) return NO_ROOM
            customFontName = clean
            if (clean != null) {
                ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY_FONT_NAME, clean).apply()
            }
            FontCatalog.forgetCustom()
            fontRev++
            version++
        }
        notifyListeners()
        return null
    }

    /** Записать новый файл рядом с остальными, под своим именем: два сохранения сразу не испортят друг друга. null — не вышло. */
    private fun save(ctx: Context, write: (FileOutputStream) -> Boolean): File? {
        var tmp: File? = null
        try {
            tmp = File.createTempFile("new", TMP, overlayDir(ctx))
            if (FileOutputStream(tmp).use(write)) return tmp
        } catch (e: IOException) {
            Log.w(TAG, "save", e)
        }
        tmp?.delete()
        return null
    }

    /** Поставить готовый файл [new] на место [f]; null — просто удалить [f]. */
    private fun replace(f: File, new: File?): Boolean {
        if (new == null) {
            f.delete()
            return true
        }
        if (new.renameTo(f) || (f.delete() && new.renameTo(f))) return true
        new.delete()
        return false
    }
}
