package com.example.videostreamdevice

import android.app.Dialog
import android.annotation.SuppressLint
import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Path
import android.graphics.Paint
import android.graphics.Shader
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.OpenableColumns
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.GridLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.widget.NestedScrollView
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.button.MaterialButton
import com.google.android.material.button.MaterialButtonToggleGroup
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.materialswitch.MaterialSwitch
import com.google.android.material.slider.Slider
import com.google.android.material.textfield.TextInputEditText
import com.google.android.material.textfield.TextInputLayout
import kotlin.concurrent.thread
import kotlin.math.min
import kotlin.math.roundToInt

/** Выбор картинки логотипа и файла шрифта (регистрируется при создании экрана). */
class OverlayPicker(private val activity: ComponentActivity) {
    /**
     * Открытая панель — ей и отдаём выбранное. Не обязательно та, что просила: пока человек ищет файл,
     * Android может закрыть экран приложения и потом создать его заново.
     */
    var panel: OverlaySettingsPanel? = null
    private val imageLauncher = activity.registerForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri != null) receiver()?.loadLogo(uri)
    }
    private val fileLauncher = activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) receiver()?.loadFont(uri)
    }

    private fun receiver(): OverlaySettingsPanel? {
        if (panel == null) Toast.makeText(activity, "Настройки закрылись. Откройте их и выберите файл снова.", Toast.LENGTH_LONG).show()
        return panel
    }

    fun pickImage() = imageLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))

    fun pickFile() = fileLauncher.launch(arrayOf("*/*"))
}

/**
 * Настройки надписей: подпись, логотип, бегущая строка. Одна и та же панель показывается
 * шторкой поверх камеры и отдельным экраном (из главного меню). Изменения сразу видны в
 * образце вверху панели и на живой картинке, сохраняются автоматически.
 */
@SuppressLint("SetTextI18n")
class OverlaySettingsPanel(private val activity: ComponentActivity, private val picker: OverlayPicker) {
    private val ctx: Context = activity
    private val dp = ctx.resources.displayMetrics.density
    private val handler = Handler(Looper.getMainLooper())
    private var s: OverlaySettings = run { OverlayStore.init(ctx); OverlayStore.settings }
    /** Есть изменения, ещё не сохранённые в OverlayStore. */
    private var dirty = false
    private val commit = Runnable { dirty = false; OverlayStore.update(ctx, s) }
    private var closed = false
    /** Когда человек последний раз что-то поменял, на панели ли сейчас палец, и открытый из неё список или окошко. */
    private var editedAt = 0L
    private var touching = false
    private var child: Dialog? = null
    private val accent = ctx.themeColor(R.attr.vsdAccent)
    private val ink = ctx.themeColor(R.attr.vsdText)
    private val dim = ctx.themeColor(R.attr.vsdDim)

    val preview = OverlaySamplePreview(ctx)
    /** Образец кадра — над прокручиваемыми настройками, чтобы изменения были видны сразу. */
    val header = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(px(16), px(8), px(16), px(4))
    }
    val root: LinearLayout = object : LinearLayout(ctx) {
        override fun dispatchTouchEvent(e: MotionEvent): Boolean {
            val taken = super.dispatchTouchEvent(e)
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> touching = taken
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> touching = false
            }
            return taken
        }
    }.apply {
        orientation = LinearLayout.VERTICAL
        setPadding(px(16), 0, px(16), px(32))
    }
    private lateinit var logoThumb: ImageView
    private lateinit var logoInfo: TextView
    private lateinit var fontInfo: TextView
    private lateinit var fontDelete: View
    /** Какие логотип и свой шрифт сейчас показаны (номера из OverlayStore). */
    private var shownLogoRev = 0
    private var shownFontRev = 0
    /** Настройки поменяли в другом месте (с компьютера) — показать новые. */
    private val storeListener: () -> Unit = { handler.post { onStoreChanged() } }

    /** Переделать панель под новые настройки, но не под руками у человека: пропали бы ползунок или клавиатура. */
    private val rebuild = object : Runnable {
        override fun run() {
            if (busy()) handler.postDelayed(this, REBUILD_MS) else build()
        }
    }

    init {
        preview.settings = s
        header.addView(preview, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        header.addView(toggle(listOf("Горизонтальное видео", "Вертикальное"), if (preview.portrait) 1 else 0) {
            preview.portrait = it == 1
        }, lp(top = 6))
        build()
        picker.panel = this
        OverlayStore.addListener(storeListener)
    }

    private fun onStoreChanged() {
        if (closed) return
        if (OverlayStore.logoRev != shownLogoRev) refreshLogo()
        refreshFontInfo()
        preview.invalidate()
        if (dirty) return // своя правка вот-вот сохранится, и мы вернёмся сюда
        val now = OverlayStore.settings
        if (now == s && OverlayStore.fontRev == shownFontRev) return
        // Сами значения берём сразу: иначе следующая правка на телефоне вернула бы прежние.
        s = now
        preview.settings = s
        handler.removeCallbacks(rebuild)
        handler.postDelayed(rebuild, REBUILD_MS)
    }

    /** Человек сейчас занят панелью: держит палец, печатает, выбирает шрифт или цвет, только что что-то поменял. */
    private fun busy(): Boolean {
        val typing = root.findFocus() is EditText &&
            ViewCompat.getRootWindowInsets(root)?.isVisible(WindowInsetsCompat.Type.ime()) == true
        return touching || typing || child?.isShowing == true || SystemClock.uptimeMillis() - editedAt < 1500
    }

    /** Панель закрыли. С этого момента она ничего не меняет, даже если на экране остались её список шрифтов или цвет. */
    fun close() {
        flush()
        closed = true
        handler.removeCallbacks(rebuild)
        child?.dismiss()
        if (picker.panel === this) picker.panel = null
        OverlayStore.removeListener(storeListener)
        preview.stop()
    }

    private fun px(v: Int) = (v * dp).roundToInt()

    private fun update(f: (OverlaySettings) -> OverlaySettings) {
        if (closed) return
        s = f(s)
        dirty = true
        editedAt = SystemClock.uptimeMillis()
        preview.settings = s
        handler.removeCallbacks(commit)
        handler.postDelayed(commit, 200)
    }

    /** Сохранить сразу (при закрытии панели). */
    fun flush() {
        handler.removeCallbacks(commit)
        if (dirty) {
            dirty = false
            OverlayStore.update(ctx, s)
        }
    }

    // ---------------- Разметка ----------------

    private fun build() {
        root.removeAllViews()
        root.addView(note("Так надписи будут выглядеть в видео: при записи в телефон и на компьютер, " +
            "а также на мониторе (планшет или компьютер)."), lp(top = 4))

        // ----- Подпись -----
        val cap = section("Подпись", s.caption.enabled) { on -> update { it.copy(caption = it.caption.copy(enabled = on)) } }
        cap.addView(textField("Текст подписи", "например: Мой канал или @my_channel", s.caption.text, 3) { t ->
            update { it.copy(caption = it.caption.copy(text = t)) }
        }, lp(top = 4))
        styleEditor(cap, { s.caption.style }, { st -> update { it.copy(caption = it.caption.copy(style = st)) } }, plate = true)
        cap.addView(label("Где на кадре"), lp(top = 12))
        cap.addView(anchorGrid(s.caption.anchor) { a -> update { it.copy(caption = it.caption.copy(anchor = a)) } })
        slider(cap, "Непрозрачность", 10f, 100f, 5f, s.caption.opacity * 100, { "${it.roundToInt()} %" }) { v ->
            update { it.copy(caption = it.caption.copy(opacity = v / 100f)) }
        }

        // ----- Логотип -----
        val logo = section("Логотип", s.logo.enabled) { on -> update { it.copy(logo = it.logo.copy(enabled = on)) } }
        val row = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        logoThumb = ImageView(ctx).apply {
            scaleType = ImageView.ScaleType.FIT_CENTER
            background = checker()
        }
        row.addView(logoThumb, LinearLayout.LayoutParams(px(72), px(72)))
        val btns = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        btns.addView(button("Выбрать картинку…", outlined = false) { picker.pickImage() }, lp(left = 12))
        btns.addView(button("Убрать", outlined = true) {
            OverlayStore.setLogo(ctx, null)
            refreshLogo()
            preview.invalidate()
        }, lp(left = 12))
        row.addView(btns, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        logo.addView(row, lp(top = 4))
        logoInfo = TextView(ctx).apply { setTextColor(ink) }
        logo.addView(logoInfo, lp(top = 4))
        logo.addView(note("Лучше всего — PNG с прозрачным фоном. Подойдут и JPEG, WebP, HEIF (тогда с фоном)."))
        logo.addView(switchRow("Сделать белый фон прозрачным", s.logo.whiteToAlpha) { on ->
            update { it.copy(logo = it.logo.copy(whiteToAlpha = on)) }
        }, lp(top = 4))
        slider(logo, "Ширина логотипа", 3f, 60f, 1f, s.logo.size, { "${it.roundToInt()} % кадра" }) { v ->
            update { it.copy(logo = it.logo.copy(size = v)) }
        }
        logo.addView(label("Где на кадре"), lp(top = 12))
        logo.addView(anchorGrid(s.logo.anchor) { a -> update { it.copy(logo = it.logo.copy(anchor = a)) } })
        slider(logo, "Непрозрачность", 10f, 100f, 5f, s.logo.opacity * 100, { "${it.roundToInt()} %" }) { v ->
            update { it.copy(logo = it.logo.copy(opacity = v / 100f)) }
        }
        refreshLogo()

        // ----- Бегущая строка -----
        val tk = section("Бегущая строка", s.ticker.enabled) { on -> update { it.copy(ticker = it.ticker.copy(enabled = on)) } }
        tk.addView(textField("Текст бегущей строки", "сайт, почта, предложение…", s.ticker.text, 2) { t ->
            update { it.copy(ticker = it.ticker.copy(text = t)) }
        }, lp(top = 4))
        styleEditor(tk, { s.ticker.style }, { st -> update { it.copy(ticker = it.ticker.copy(style = st)) } }, plate = false)
        tk.addView(label("Где"), lp(top = 12))
        tk.addView(toggle(listOf("Внизу кадра", "Вверху"), if (s.ticker.top) 1 else 0) { i ->
            update { it.copy(ticker = it.ticker.copy(top = i == 1)) }
        })
        tk.addView(label("Скорость"), lp(top = 12))
        tk.addView(toggle(listOf("Медленно", "Обычно", "Быстро"), s.ticker.speed - 1) { i ->
            update { it.copy(ticker = it.ticker.copy(speed = i + 1)) }
        })
        tk.addView(label("Когда показывать (время — от начала записи)"), lp(top = 12))
        val repeatBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        val passesBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        tk.addView(toggle(listOf("Всё время", "Один раз", "Повторять"), s.ticker.mode) { i ->
            update { it.copy(ticker = it.ticker.copy(mode = i)) }
            repeatBox.visibility = if (i == TickerTiming.REPEAT) View.VISIBLE else View.GONE
            passesBox.visibility = if (i == TickerTiming.ALWAYS) View.GONE else View.VISIBLE
        })
        slider(tk, "Начать через", 0f, 600f, 5f, s.ticker.startSec.toFloat(), { NetUtils.formatDuration(it.toLong() * 1000) }) { v ->
            update { it.copy(ticker = it.ticker.copy(startSec = v.roundToInt())) }
        }
        slider(repeatBox, "Повторять каждые", 1f, 60f, 1f, s.ticker.everyMin.toFloat(), { "${it.roundToInt()} мин" }) { v ->
            update { it.copy(ticker = it.ticker.copy(everyMin = v.roundToInt())) }
        }
        slider(passesBox, "Сколько раз подряд", 1f, 5f, 1f, s.ticker.passes.toFloat(), { "${it.roundToInt()}" }) { v ->
            update { it.copy(ticker = it.ticker.copy(passes = v.roundToInt())) }
        }
        repeatBox.visibility = if (s.ticker.mode == TickerTiming.REPEAT) View.VISIBLE else View.GONE
        passesBox.visibility = if (s.ticker.mode == TickerTiming.ALWAYS) View.GONE else View.VISIBLE
        tk.addView(repeatBox)
        tk.addView(passesBox)
        val bandBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        tk.addView(switchRow("Полоса под строкой", s.ticker.band) { on ->
            update { it.copy(ticker = it.ticker.copy(band = on)) }
            bandBox.visibility = if (on) View.VISIBLE else View.GONE
        }, lp(top = 8))
        bandBox.addView(swatches({ s.ticker.bandColor }, keepAlpha = true) { c -> update { it.copy(ticker = it.ticker.copy(bandColor = c)) } })
        slider(bandBox, "Непрозрачность полосы", 10f, 100f, 5f, Color.alpha(s.ticker.bandColor) / 2.55f, { "${it.roundToInt()} %" }) { v ->
            update { it.copy(ticker = it.ticker.copy(bandColor = withAlpha(it.ticker.bandColor, v))) }
        }
        bandBox.visibility = if (s.ticker.band) View.VISIBLE else View.GONE
        tk.addView(bandBox)
        tk.addView(note("В середину или в конец готового ролика бегущую строку можно добавить в программе на компьютере."), lp(top = 8))

        // ----- Общее -----
        val common = card()
        common.addView(title("Общее"), lp(top = 6))
        slider(common, "Отступ от краёв кадра", 0f, 10f, 0.5f, s.margin, { "${"%.1f".format(it)} %" }) { v ->
            update { it.copy(margin = v) }
        }
        common.addView(label("Свой шрифт"), lp(top = 12))
        fontInfo = TextView(ctx).apply { setTextColor(ink) }
        common.addView(fontInfo)
        val fontRow = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        fontRow.addView(button("Загрузить шрифт…", outlined = false) { picker.pickFile() })
        fontDelete = button("Удалить", outlined = true) { OverlayStore.setCustomFont(ctx, null, null) }
        fontRow.addView(fontDelete, lp(left = 8))
        common.addView(fontRow, lp(top = 4))
        shownFontRev = OverlayStore.fontRev
        refreshFontInfo()
        root.addView(note("Встроенные шрифты: Montserrat, Rubik, Unbounded, Oswald, Playfair Display, Comfortaa, Caveat, " +
            "Lobster, Pacifico, Russo One, Press Start 2P — свободная лицензия SIL Open Font License 1.1."), lp(top = 12))
    }

    /** Блок оформления текста: шрифт, насыщенность, курсив, размер, цвет, обводка, тень, подложка. */
    private fun styleEditor(parent: LinearLayout, get: () -> TextStyle, set: (TextStyle) -> Unit, plate: Boolean) {
        parent.addView(label("Шрифт"), lp(top = 12))
        val fontBtn = button("", outlined = true) {}
        val weightBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        fun refreshFont() {
            val st = get()
            val f = FontCatalog.find(ctx, st.font)
            fontBtn.text = "${f.name} — ${f.note}"
            fontBtn.typeface = FontCatalog.previewTypeface(ctx, f)
            fontBtn.isAllCaps = false
            // Насыщенность: плавно — у переменных и системных шрифтов, иначе — «жирный» да/нет.
            weightBox.removeAllViews()
            val steps = f.weightSteps
            if (steps != null) {
                slider(weightBox, "Насыщенность", steps.first.toFloat(), steps.last.toFloat(), 100f, st.weight.toFloat(),
                    { "${FontCatalog.weightName(it.roundToInt())} (${it.roundToInt()})" }) { v -> set(get().copy(weight = v.roundToInt())) }
            } else {
                weightBox.addView(switchRow("Жирный", st.weight >= 600) { on -> set(get().copy(weight = if (on) 700 else 400)) })
            }
        }
        fontBtn.setOnClickListener {
            pickFontDialog(get().font) { id ->
                val f = FontCatalog.find(ctx, id)
                set(get().copy(font = id, weight = get().weight.coerceIn(f.minWeight, f.maxWeight)))
                refreshFont()
            }
        }
        refreshFont()
        parent.addView(fontBtn, lp(top = 2))
        parent.addView(weightBox)
        val flags = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        flags.addView(switchRow("Курсив", get().italic) { on -> set(get().copy(italic = on)) },
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        flags.addView(switchRow("ЗАГЛАВНЫЕ", get().caps) { on -> set(get().copy(caps = on)) },
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { marginStart = px(12) })
        parent.addView(flags, lp(top = 4))
        slider(parent, "Размер букв", 1.5f, 15f, 0.5f, get().size.coerceIn(1.5f, 15f), { "${"%.1f".format(it)} % кадра" }) { v ->
            set(get().copy(size = v))
        }
        slider(parent, "Разрядка", 0f, 40f, 1f, (get().spacing * 100).coerceIn(0f, 40f), { "${it.roundToInt()} %" }) { v ->
            set(get().copy(spacing = v / 100f))
        }
        parent.addView(label("Цвет букв"), lp(top = 8))
        parent.addView(swatches({ get().color }, keepAlpha = false) { c -> set(get().copy(color = c)) })

        val outlineBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        parent.addView(switchRow("Обводка", get().outline) { on ->
            set(get().copy(outline = on)); outlineBox.visibility = if (on) View.VISIBLE else View.GONE
        }, lp(top = 8))
        slider(outlineBox, "Толщина обводки", 2f, 30f, 1f, get().outlineWidth.coerceIn(2f, 30f), { "${it.roundToInt()} %" }) { v ->
            set(get().copy(outlineWidth = v))
        }
        outlineBox.addView(swatches({ get().outlineColor }, keepAlpha = false) { c -> set(get().copy(outlineColor = c)) })
        outlineBox.visibility = if (get().outline) View.VISIBLE else View.GONE
        parent.addView(outlineBox)
        parent.addView(switchRow("Тень", get().shadow) { on -> set(get().copy(shadow = on)) }, lp(top = 4))
        if (plate) {
            val plateBox = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
            parent.addView(switchRow("Подложка под текстом", get().plate) { on ->
                set(get().copy(plate = on)); plateBox.visibility = if (on) View.VISIBLE else View.GONE
            }, lp(top = 4))
            plateBox.addView(swatches({ get().plateColor }, keepAlpha = true) { c -> set(get().copy(plateColor = c)) })
            slider(plateBox, "Непрозрачность подложки", 10f, 100f, 5f, Color.alpha(get().plateColor) / 2.55f, { "${it.roundToInt()} %" }) { v ->
                set(get().copy(plateColor = withAlpha(get().plateColor, v)))
            }
            plateBox.visibility = if (get().plate) View.VISIBLE else View.GONE
            parent.addView(plateBox)
        }
    }

    // ---------------- Выбор файлов ----------------

    fun loadLogo(uri: Uri) = load(uri, { OverlayStore.setLogo(ctx, it) }) { err ->
        if (err != null) toast(err)
        else if (!s.logo.enabled && !closed) {
            update { it.copy(logo = it.logo.copy(enabled = true)) }
            // Раздел выключили, пока картинка загружалась: его выключатель должен показать, что логотип снова включён.
            handler.postDelayed(rebuild, REBUILD_MS)
        }
        refreshLogo()
        preview.invalidate()
    }

    fun loadFont(uri: Uri) = load(uri, { OverlayStore.setCustomFont(ctx, it, fileName(uri)) }) { err ->
        toast(err ?: "Шрифт загружен: выберите «${OverlayStore.customFontName}» в списке шрифтов.")
    }

    /**
     * Прочитать файл и отдать его [store] — в отдельном потоке: он бывает большим или лежит в облаке.
     * [done] получит текст ошибки или null.
     */
    private fun load(uri: Uri, store: (ByteArray) -> String?, done: (String?) -> Unit) {
        thread(name = "vsd-overlay-file") {
            val err = try {
                // Лишний байт — чтобы было видно, что файл больше предела.
                val bytes = ctx.contentResolver.openInputStream(uri)?.use { readAtMost(it, OverlayStore.MAX_INPUT_BYTES + 1) }
                if (bytes == null || bytes.isEmpty()) UNREADABLE else store(bytes)
            } catch (e: OutOfMemoryError) {
                "Телефону не хватило памяти. Выберите файл поменьше."
            } catch (e: Exception) {
                Log.w(TAG, "load", e)
                UNREADABLE
            }
            handler.post { done(err) }
        }
    }

    private fun fileName(uri: Uri): String? = try {
        ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        }
    } catch (_: Exception) { null }

    private fun refreshLogo() {
        shownLogoRev = OverlayStore.logoRev
        val f = OverlayStore.logoFile(ctx)
        if (f.exists()) {
            val o = BitmapFactory.Options().apply { inSampleSize = 4 }
            logoThumb.setImageBitmap(BitmapFactory.decodeFile(f.path, o))
            val b = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(f.path, b)
            logoInfo.text = "Картинка: ${b.outWidth}×${b.outHeight}"
        } else {
            logoThumb.setImageDrawable(null)
            logoInfo.text = "Картинка не выбрана"
        }
    }

    private fun refreshFontInfo() {
        val n = OverlayStore.customFontName
        fontDelete.visibility = if (n != null) View.VISIBLE else View.GONE
        fontInfo.text = if (n != null) "Загружен: $n — выбирается в списке шрифтов." else
            "Можно добавить любой шрифт из файла .ttf или .otf (например, скачанный на телефон)."
    }

    private fun pickFontDialog(current: String, onPick: (String) -> Unit) {
        val fonts = FontCatalog.all(ctx)
        val adapter = object : ArrayAdapter<FontInfo>(ctx, 0, fonts) {
            override fun getView(position: Int, convertView: View?, parent: ViewGroup): View {
                val f = fonts[position]
                val tv = (convertView as? TextView) ?: TextView(ctx).apply {
                    setPadding(px(24), px(12), px(24), px(12))
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
                }
                tv.typeface = FontCatalog.previewTypeface(ctx, f)
                tv.text = "${f.name} — Пример"
                tv.setTextColor(if (f.id == current) ctx.themeColor(R.attr.vsdLink) else ink)
                return tv
            }
        }
        showChild(MaterialAlertDialogBuilder(ctx)
            .setTitle("Шрифт")
            .setAdapter(adapter) { _, which -> onPick(fonts[which].id) }
            .setNegativeButton("Отмена", null))
    }

    private fun showChild(b: MaterialAlertDialogBuilder) {
        if (!closed && child?.isShowing != true) child = b.show()
    }

    // ---------------- Элементы ----------------

    private fun lp(top: Int = 0, left: Int = 0) = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
    ).apply { topMargin = px(top); marginStart = px(left) }

    private fun title(text: String) = TextView(ctx).apply {
        this.text = text
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
        setTypeface(typeface, Typeface.BOLD)
        setTextColor(ink)
    }

    private fun label(text: String) = TextView(ctx).apply {
        this.text = text
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
        setTextColor(dim)
    }

    private fun note(text: String) = TextView(ctx).apply {
        this.text = text
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
        setTextColor(dim)
    }

    /** Карточка раздела; её содержимое кладут внутрь. */
    private fun card() = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        setBackgroundResource(R.drawable.card)
        setPadding(px(16), px(8), px(16), px(8))
        root.addView(this, lp(top = 12))
    }

    /** Раздел с заголовком и выключателем; содержимое видно, только когда раздел включён. */
    private fun section(name: String, on: Boolean, onToggle: (Boolean) -> Unit): LinearLayout {
        val body = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(0, 0, 0, px(8)) }
        val head = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        head.addView(title(name), LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        val sw = MaterialSwitch(ctx).apply { isChecked = on; contentDescription = name }
        head.setOnClickListener { sw.toggle() } // нажать можно на всю строку, не только на сам выключатель
        sw.setOnCheckedChangeListener { _, checked ->
            body.visibility = if (checked) View.VISIBLE else View.GONE
            onToggle(checked)
        }
        head.addView(sw)
        body.visibility = if (on) View.VISIBLE else View.GONE
        card().run { addView(head); addView(body) }
        return body
    }

    private fun switchRow(text: String, on: Boolean, onChange: (Boolean) -> Unit) = MaterialSwitch(ctx).apply {
        this.text = text
        isChecked = on
        setTextColor(ink)
        setOnCheckedChangeListener { _, checked -> onChange(checked) }
    }

    private fun button(text: String, outlined: Boolean, onClick: () -> Unit): MaterialButton {
        val b = MaterialButton(ctx, null, if (outlined) com.google.android.material.R.attr.materialButtonOutlinedStyle else R.attr.vsdPlainButtonStyle)
        b.text = text
        b.isAllCaps = false
        b.setOnClickListener { onClick() }
        return b
    }

    private fun textField(hint: String, helper: String, value: String, lines: Int, onChange: (String) -> Unit): View {
        val til = TextInputLayout(ctx, null, com.google.android.material.R.attr.textInputOutlinedStyle)
        til.hint = hint
        til.helperText = helper
        val et = TextInputEditText(til.context)
        et.setText(value)
        et.maxLines = lines
        et.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or
            (if (lines > 1) InputType.TYPE_TEXT_FLAG_MULTI_LINE else 0)
        et.filters = arrayOf(android.text.InputFilter.LengthFilter(MAX_TEXT))
        et.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
            override fun afterTextChanged(e: Editable?) { onChange(e?.toString() ?: "") }
        })
        til.addView(et)
        return til
    }

    private fun slider(parent: LinearLayout, name: String, from: Float, to: Float, step: Float, value: Float,
                       fmt: (Float) -> String, onChange: (Float) -> Unit) {
        val head = TextView(ctx).apply { setTextColor(dim); setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f) }
        val v0 = (from + (((value - from) / step).roundToInt() * step)).coerceIn(from, to)
        head.text = "$name: ${fmt(v0)}"
        val sl = Slider(ctx).apply {
            valueFrom = from
            valueTo = to
            stepSize = step
            isTickVisible = false
            this.value = v0
            setLabelFormatter { fmt(it) }
        }
        sl.addOnChangeListener { _, v, fromUser ->
            head.text = "$name: ${fmt(v)}"
            if (fromUser) onChange(v)
        }
        parent.addView(head, lp(top = 8))
        parent.addView(sl, lp())
    }

    private fun toggle(names: List<String>, selected: Int, onPick: (Int) -> Unit): View {
        val g = MaterialButtonToggleGroup(ctx).apply {
            isSingleSelection = true
            isSelectionRequired = true
        }
        val ids = names.map { n ->
            val b = MaterialButton(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle)
            b.id = View.generateViewId()
            b.text = n
            b.isAllCaps = false
            b.setPadding(px(8), 0, px(8), 0)
            g.addView(b, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            b.id
        }
        g.check(ids[selected.coerceIn(0, ids.size - 1)])
        g.addOnButtonCheckedListener { _, id, checked -> if (checked) onPick(ids.indexOf(id)) }
        return g
    }

    /** Шесть мест на кадре: углы и середины верхнего и нижнего края. */
    private fun anchorGrid(current: Anchor, onPick: (Anchor) -> Unit): View {
        val grid = GridLayout(ctx).apply { columnCount = 3; rowCount = 2 }
        val buttons = ArrayList<MaterialButton>()
        fun paint(sel: Anchor) {
            for ((i, b) in buttons.withIndex()) {
                val on = Anchor.entries[i] == sel
                b.backgroundTintList = ColorStateList.valueOf(if (on) accent else Color.TRANSPARENT)
                b.setTextColor(if (on) ctx.themeColor(R.attr.vsdAccentText) else ink)
            }
        }
        for (a in Anchor.entries) {
            val b = MaterialButton(ctx, null, com.google.android.material.R.attr.materialButtonOutlinedStyle)
            b.text = a.label
            b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            b.setOnClickListener { paint(a); onPick(a) }
            buttons.add(b)
            grid.addView(b, GridLayout.LayoutParams(GridLayout.spec(GridLayout.UNDEFINED, 1f), GridLayout.spec(GridLayout.UNDEFINED, 1f)).apply {
                width = 0
                setMargins(px(2), px(2), px(2), px(2))
            })
        }
        paint(current)
        return grid
    }

    /** Цвета на выбор; «+» — свой цвет (#RRGGBB). [keepAlpha] — менять только цвет, прозрачность оставить. */
    private fun swatches(current: () -> Int, keepAlpha: Boolean, onPick: (Int) -> Unit): View {
        val colors = intArrayOf(
            Color.WHITE, Color.BLACK, 0xFFFFD400.toInt(), 0xFFFF9800.toInt(), 0xFFE53935.toInt(), 0xFFEC407A.toInt(),
            0xFF8E24AA.toInt(), 0xFF1E88E5.toInt(), 0xFF00ACC1.toInt(), 0xFF43A047.toInt(), 0xFF9E9E9E.toInt(),
        )
        val scroll = android.widget.HorizontalScrollView(ctx).apply { isHorizontalScrollBarEnabled = false }
        val row = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        scroll.addView(row)
        val views = ArrayList<Pair<View, Int>>()
        fun mark() {
            for ((v, c) in views) {
                val sel = (c and 0xFFFFFF) == (current() and 0xFFFFFF)
                (v.background as GradientDrawable).setStroke(px(if (sel) 3 else 1), if (sel) accent else dim)
            }
        }
        fun choose(rgb: Int) {
            // Прозрачность — нынешняя, а не та, что была при открытии: её могли поменять ползунком.
            val alpha = if (keepAlpha) current() and 0xFF000000.toInt() else 0xFF000000.toInt()
            onPick(alpha or (rgb and 0xFFFFFF))
            mark()
        }
        for (c in colors) {
            val v = View(ctx)
            v.background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(c) }
            v.setOnClickListener { choose(c) }
            row.addView(v, LinearLayout.LayoutParams(px(34), px(34)).apply { setMargins(px(3), px(6), px(3), px(6)) })
            views.add(v to c)
        }
        val plus = TextView(ctx).apply {
            text = "+"
            gravity = Gravity.CENTER
            setTextColor(ink)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setStroke(px(1), dim) }
            setOnClickListener {
                val et = EditText(ctx).apply {
                    setText(String.format("#%06X", current() and 0xFFFFFF))
                    inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS
                }
                val box = FrameLayout(ctx).apply { setPadding(px(24), px(8), px(24), 0); addView(et) }
                showChild(MaterialAlertDialogBuilder(ctx)
                    .setTitle("Свой цвет")
                    .setMessage("Код цвета в формате #RRGGBB, например #FF6600")
                    .setView(box)
                    .setPositiveButton("Готово") { _, _ ->
                        val c = parseColorOrNull(et.text.toString())
                        if (c == null) toast("Не понял код цвета. Пример: #FF6600") else choose(c)
                    }
                    .setNegativeButton("Отмена", null))
            }
        }
        row.addView(plus, LinearLayout.LayoutParams(px(34), px(34)).apply { setMargins(px(3), px(6), px(3), px(6)) })
        mark()
        return scroll
    }

    private fun checker() = GradientDrawable().apply {
        setColor(0xFF6A6A6A.toInt()) // серый в любой теме: на нём виден и белый, и чёрный логотип
        cornerRadius = 8 * dp
    }

    private fun withAlpha(c: Int, percent: Float) = ((percent * 2.55f).roundToInt().coerceIn(0, 255) shl 24) or (c and 0xFFFFFF)

    /** Сообщения — не длиннее 55–60 знаков: Android 12 и новее показывает только две строки, остальное отрезает. */
    private fun toast(text: String) = Toast.makeText(ctx, text, Toast.LENGTH_LONG).show()

    companion object {
        private const val TAG = "OverlayPanel"
        private const val REBUILD_MS = 300L
        private const val UNREADABLE = "Файл не открылся. Если он в облаке, сначала скачайте его."

        /** Шторка с настройками поверх экрана камеры (камера и трансляция продолжают работать). */
        fun showSheet(activity: ComponentActivity, picker: OverlayPicker): Dialog {
            val panel = OverlaySettingsPanel(activity, picker)
            val scroll = NestedScrollView(activity).apply { addView(panel.root) }
            val col = SheetColumn(activity).apply {
                orientation = LinearLayout.VERTICAL
                addView(panel.header)
                addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
            }
            val dialog = BottomSheetDialog(activity)
            dialog.setContentView(col, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
            dialog.behavior.state = BottomSheetBehavior.STATE_EXPANDED
            dialog.behavior.skipCollapsed = true
            dialog.setOnDismissListener { panel.close() }
            dialog.show()
            return dialog
        }
    }
}

/** Содержимое шторки, высотой почти во весь экран. Телефон могут повернуть, не закрывая её, поэтому высота считается при каждой разметке. */
private class SheetColumn(ctx: Context) : LinearLayout(ctx) {
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val h = resolveSize((resources.displayMetrics.heightPixels * 0.92f).toInt(), heightMeasureSpec)
        super.onMeasure(widthMeasureSpec, MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY))
    }

    override fun onConfigurationChanged(newConfig: Configuration?) {
        super.onConfigurationChanged(newConfig)
        requestLayout()
    }
}

/**
 * Образец кадра с надписями (в настройках). Бегущая строка в образце идёт по кругу, чтобы её было видно сразу.
 */
class OverlaySamplePreview(ctx: Context) : View(ctx) {
    var settings: OverlaySettings = OverlaySettings()
        set(v) { field = v; invalidate() }
    var portrait = false
        set(v) { field = v; invalidate() }
    private var scene: OverlayScene? = null
    private var sceneKey: Any? = null
    private val bg = Paint(Paint.ANTI_ALIAS_FLAG)
    private val skyPortrait = sky(1920f)
    private val skyLandscape = sky(1080f)
    private fun sky(h: Float) = LinearGradient(0f, 0f, 0f, h * 0.75f, intArrayOf(0xFF4E6A9E.toInt(), 0xFFB98C9C.toInt(), 0xFFF1BE93.toInt()), null, Shader.TileMode.CLAMP)
    private val path = Path()
    private val started = SystemClock.uptimeMillis()
    private var running = true

    fun stop() { running = false }

    /** Высота — доля экрана, каким он повёрнут сейчас: на боку настройкам нужно оставить больше места. */
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val dm = resources.displayMetrics
        setMeasuredDimension(getDefaultSize(suggestedMinimumWidth, widthMeasureSpec),
            min((200 * dm.density).roundToInt(), dm.heightPixels * 28 / 100))
    }

    override fun onConfigurationChanged(newConfig: Configuration?) {
        super.onConfigurationChanged(newConfig)
        requestLayout()
    }

    override fun onDraw(canvas: Canvas) {
        val fw = if (portrait) 1080 else 1920
        val fh = if (portrait) 1920 else 1080
        val scale = min(width.toFloat() / fw, height.toFloat() / fh)
        if (scale <= 0f) return
        val dx = (width - fw * scale) / 2f
        val dy = (height - fh * scale) / 2f
        val key = listOf(settings, OverlayStore.version, portrait)
        if (key != sceneKey) {
            sceneKey = key
            scene = OverlayRenderer.build(context, settings, fw, fh)
        }
        canvas.save()
        canvas.translate(dx, dy)
        canvas.scale(scale, scale)
        val corner = 16 * resources.displayMetrics.density / scale
        path.rewind()
        path.addRoundRect(0f, 0f, fw.toFloat(), fh.toFloat(), corner, corner, Path.Direction.CW)
        canvas.clipPath(path)
        // Условный кадр: вечернее небо, солнце, холмы.
        bg.shader = if (portrait) skyPortrait else skyLandscape
        canvas.drawRect(0f, 0f, fw.toFloat(), fh.toFloat(), bg)
        bg.shader = null
        bg.color = 0xDDFFE7C2.toInt()
        canvas.drawCircle(fw * 0.27f, fh * 0.47f, min(fw, fh) * 0.075f, bg)
        bg.color = 0xFF8A7391.toInt()
        hill(canvas, fw, fh, 0.66f, 0.5f, 0.6f)
        bg.color = 0xFF4B4D69.toInt()
        hill(canvas, fw, fh, 0.76f, 0.92f, 0.7f)
        val s = scene
        if (s != null) {
            val tk = s.ticker
            val t = if (tk == null) -1.0 else {
                val e = (SystemClock.uptimeMillis() - started) / 1000.0
                val start = tk.timing.startSec
                if (tk.timing.mode == TickerTiming.ALWAYS) start + e else start + e % (tk.timing.showSec + 0.5)
            }
            s.draw(canvas, t)
            if (tk != null && running) postInvalidateOnAnimation()
        }
        canvas.restore()
    }

    /** Холм: от левого края до правого, [left], [middle] и [right] — его высота в долях кадра. */
    private fun hill(canvas: Canvas, w: Int, h: Int, left: Float, middle: Float, right: Float) {
        path.rewind()
        path.moveTo(0f, h * left)
        path.quadTo(w * 0.45f, h * middle, w.toFloat(), h * right)
        path.lineTo(w.toFloat(), h.toFloat())
        path.lineTo(0f, h.toFloat())
        path.close()
        canvas.drawPath(path, bg)
    }
}
