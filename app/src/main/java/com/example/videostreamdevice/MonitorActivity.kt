package com.example.videostreamdevice

import android.annotation.SuppressLint
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.SpannableStringBuilder
import android.text.style.ForegroundColorSpan
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.LinearLayout
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.view.isVisible
import androidx.core.view.updateLayoutParams
import androidx.core.widget.doAfterTextChanged
import com.example.videostreamdevice.databinding.ActivityMonitorBinding
import com.example.videostreamdevice.databinding.ItemPhoneBinding
import com.google.android.material.color.MaterialColors
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.roundToInt

/** Режим «Планшет — монитор». */
class MonitorActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMonitorBinding
    private val main = Handler(Looper.getMainLooper())
    private lateinit var nsd: NsdHelper
    private lateinit var chimes: ChimePlayer
    private val prefs by lazy { getSharedPreferences("monitor", MODE_PRIVATE) }

    private var client: StreamClient? = null
    private var host: String? = null
    private var state = StreamClient.State.STOPPED
    private var stateDetail = ""
    private var lastStatus: StreamClient.Status? = null
    private var lastFrameAt = 0L
    private var framesInWindow = 0
    private var fps = 0
    private var fpsWindowStart = 0L
    private var hasFrame = false
    private var frameLandscape = false
    /** Состояние телефона перед обрывом связи: запись на нём, скорее всего, продолжается. */
    private var flagsBeforeLoss = 0
    /** Заряд, место, увеличение (null — телефон со старым приложением). */
    private var phone: PhoneInfo? = null
    private var noticeUntil = 0L
    /** Самый свежий ещё не показанный кадр: если экран занят, старые кадры не копятся в памяти. */
    private val newest = AtomicReference<Shown?>(null)
    private class Shown(val gen: Int, val bitmap: Bitmap, val rotation: Int)
    private lateinit var wifi: WifiKeeper
    /** К телефону, который был в прошлый раз, подключаемся сами — один раз и пока ничего не выбрали вручную. */
    private var autoConnect = true
    // Увеличение щипком.
    private var zoomWanted = 0
    private var zoomSentAt = 0L
    private val found = LinkedHashMap<String, NsdHelper.Found>()
    private var torchDefaultBg: ColorStateList? = null
    private var torchDefaultText: ColorStateList? = null
    private var torchDefaultIcon: ColorStateList? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        AppTheme.apply(this)
        super.onCreate(savedInstanceState)
        binding = ActivityMonitorBinding.inflate(layoutInflater)
        setContentView(binding.root)
        arrange(resources.configuration)
        binding.imgPair.clipToOutline = true // уголки белого поля скруглены вместе с кодом
        binding.btnBack.setOnClickListener { onBackPressedDispatcher.onBackPressed() }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        volumeControlStream = AudioManager.STREAM_MUSIC
        nsd = NsdHelper(this)
        chimes = ChimePlayer(this)
        wifi = WifiKeeper(this)
        host = savedInstanceState?.getString(STATE_HOST)

        ViewCompat.setOnApplyWindowInsetsListener(binding.root) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val pad = (12 * resources.displayMetrics.density).toInt()
            binding.overlay.setPadding(bars.left + pad, pad, bars.right + pad, bars.bottom + pad)
            // Панель кончается над клавиатурой, а не продолжается под ней: тогда поле адреса прокрутится на видное место само.
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            binding.connectPanel.setPadding(bars.left, bars.top, bars.right, if (ime.bottom > 0) 0 else bars.bottom)
            binding.connectPanel.updateLayoutParams<ViewGroup.MarginLayoutParams> { bottomMargin = ime.bottom }
            insets
        }

        binding.switchMirror.isChecked = prefs.getBoolean(KEY_MIRROR, false)
        binding.streamView.mirror = binding.switchMirror.isChecked
        binding.switchMirror.setOnCheckedChangeListener { _, checked ->
            binding.streamView.mirror = checked
            prefs.edit { putBoolean(KEY_MIRROR, checked) }
        }

        torchDefaultBg = binding.btnTorch.backgroundTintList
        torchDefaultText = binding.btnTorch.textColors
        torchDefaultIcon = binding.btnTorch.iconTint
        binding.btnTorch.setOnClickListener {
            val on = (lastStatus?.flags ?: 0) and Protocol.FLAG_TORCH != 0
            client?.sendCommand(Protocol.MSG_TORCH, if (on) 0 else 1)
        }
        binding.btnRecord.setOnClickListener {
            val f = lastStatus?.flags ?: 0
            val busy = f and (Protocol.FLAG_RECORDING or Protocol.FLAG_RECORDING_STARTING) != 0
            client?.sendCommand(Protocol.MSG_PHONE_RECORD, if (busy) 0 else 1)
        }

        binding.btnZoom.setOnClickListener {
            val p = phone ?: return@setOnClickListener
            // По кругу: 1× → 2× → 4× → 1×.
            setZoom(when { p.zoom < 195 -> 200; p.zoom < 395 && p.zoomMax >= 400 -> 400; else -> 100 }, now = true)
        }

        binding.editHost.setText(prefs.getString(KEY_HOST, ""))
        binding.editHost.doAfterTextChanged { if (binding.editHost.hasFocus()) autoConnect = false }
        binding.btnConnect.setOnClickListener { connectToTyped() }
        binding.editHost.setOnEditorActionListener { _, actionId, event ->
            if (actionId == EditorInfo.IME_ACTION_GO ||
                (event?.keyCode == KeyEvent.KEYCODE_ENTER && event.action == KeyEvent.ACTION_DOWN)) {
                connectToTyped(); true
            } else false
        }
        binding.btnDisconnect.setOnClickListener { disconnect() }
        // Касание экрана показывает/скрывает панель управления; двумя пальцами — увеличение камеры.
        binding.streamView.setOnClickListener {
            if (client != null) binding.overlay.isVisible = !binding.overlay.isVisible
        }
        setUpPinch()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (client != null) disconnect() else finish()
            }
        })

        pairListener = PairListener { key, phoneHost, port -> main.post { onPhoneCalls(key, phoneHost, port) } }
        binding.txtTabletInfo.text = "Это устройство: ${deviceName(this)}, Android ${Build.VERSION.RELEASE}"
        updateUi()
    }

    /** Экран поворачивается без пересоздания: на широком способы подключения стоят рядом, на узком — друг под другом. */
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        arrange(newConfig)
    }

    private fun arrange(config: Configuration) {
        val wide = config.screenWidthDp >= 700
        val gap = (14 * resources.displayMetrics.density).toInt()
        binding.ways.orientation = if (wide) LinearLayout.HORIZONTAL else LinearLayout.VERTICAL
        binding.cardPhones.updateLayoutParams<LinearLayout.LayoutParams> {
            width = if (wide) 0 else ViewGroup.LayoutParams.MATCH_PARENT
            height = if (wide) ViewGroup.LayoutParams.MATCH_PARENT else ViewGroup.LayoutParams.WRAP_CONTENT
            weight = if (wide) 1f else 0f
        }
        binding.pairPanel.updateLayoutParams<LinearLayout.LayoutParams> {
            width = if (wide) (300 * resources.displayMetrics.density).toInt() else ViewGroup.LayoutParams.MATCH_PARENT
            marginStart = if (wide) gap else 0
            topMargin = if (wide) 0 else gap
        }
        // На узком экране и при крупном шрифте кнопка не оставила бы места адресу — тогда она под ним.
        val tight = config.screenWidthDp / config.fontScale < 380
        binding.manualRow.orientation = if (tight) LinearLayout.VERTICAL else LinearLayout.HORIZONTAL
        binding.editHost.updateLayoutParams<LinearLayout.LayoutParams> {
            width = if (tight) ViewGroup.LayoutParams.MATCH_PARENT else 0
            weight = if (tight) 0f else 1f
        }
        binding.btnConnect.updateLayoutParams<LinearLayout.LayoutParams> {
            width = if (tight) ViewGroup.LayoutParams.MATCH_PARENT else ViewGroup.LayoutParams.WRAP_CONTENT
            marginStart = if (tight) 0 else gap / 2
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(STATE_HOST, host)
    }

    override fun onStart() {
        super.onStart()
        wifi.acquire()
        nsd.startDiscovery(
            onFound = { f ->
                found[f.name] = f
                renderFound()
                if (autoConnect && host == null && f.host == prefs.getString(KEY_HOST, "")) connect(f.host)
            },
            onLost = { name -> found.remove(name); renderFound() },
        )
        pairListener.start()
        pairAt = 0L // порт сменился — код тоже
        // Если до сворачивания были подключены — подключаемся снова.
        host?.let { if (client == null) startClient(it) }
        main.post(ticker)
    }

    override fun onStop() {
        nsd.stopDiscovery()
        pairListener.stop()
        found.clear()
        renderFound()
        stopClient()
        wifi.release()
        main.removeCallbacksAndMessages(null)
        super.onStop()
    }

    override fun onDestroy() {
        pairIo.shutdown()
        chimes.release()
        super.onDestroy()
    }

    // ---------------- Подключение ----------------

    private fun connectToTyped() {
        // Допускаем «192.168.1.23:8765», а также запятые вместо точек: на цифровой клавиатуре они рядом.
        val h = binding.editHost.text.toString().filterNot { it.isWhitespace() }.replace(',', '.')
            .substringAfter("//").substringBefore('/').substringBefore(':')
        if (!HOST.matches(h)) {
            stateDetail = if (h.isEmpty()) "Введите адрес, показанный на экране телефона."
                else "Это не похоже на адрес. Введите его, как на экране телефона, например 192.168.1.23."
            updateUi()
            return
        }
        connect(h)
    }

    private fun connect(h: String, port: Int = Protocol.PORT, key: String = "") {
        prefs.edit { putString(KEY_HOST, h) }
        binding.editHost.setText(h)
        (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager)
            .hideSoftInputFromWindow(binding.editHost.windowToken, 0)
        host = h
        autoConnect = false
        called = false
        startClient(h, port, key)
    }

    /** @param key ключ из нашего QR-кода, если телефон его считал */
    private fun startClient(h: String, port: Int = Protocol.PORT, key: String = "") {
        stopClient()
        hasFrame = false
        lastStatus = null
        flagsBeforeLoss = 0
        phone = null
        noticeUntil = 0
        newest.set(null)
        binding.streamView.clear()
        val gen = ++clientGen // колбэки от старых клиентов игнорируются
        val c = StreamClient(h, port, hello(key), object : StreamClient.Callback {
            override fun onState(state: StreamClient.State, detail: String) {
                main.post { if (gen == clientGen) onClientState(state, detail) }
            }
            override fun onStatus(status: StreamClient.Status) {
                main.post { if (gen == clientGen) onStatusReceived(status) }
            }
            override fun onFrame(bitmap: Bitmap, rotation: Int) {
                if (newest.getAndSet(Shown(gen, bitmap, rotation)) == null) main.post(showNewest)
            }
            override fun onInfo(info: PhoneInfo) {
                main.post { if (gen == clientGen) { phone = info; updateUi() } }
            }
            override fun onNotice(text: String) {
                main.post { if (gen == clientGen) showNotice(text) }
            }
        })
        client = c
        c.start()
        setFullscreen(true)
        binding.overlay.isVisible = true
        updateUi()
    }

    /** Как это устройство представляется телефону: номер придумываем один раз, название — то же, что внизу экрана подключения. */
    private fun hello(key: String): String {
        val id = prefs.getString(KEY_ID, null) ?: UUID.randomUUID().toString().also { prefs.edit { putString(KEY_ID, it) } }
        return "$id\n${deviceName(this)}" + if (key.isEmpty()) "" else "\n$key"
    }

    // ---------------- Подключение по QR-коду (см. QrPair) ----------------

    private lateinit var pairListener: PairListener
    /** Ключ из кода на экране: одноразовый, после подключения меняется. */
    private var pairKey = QrPair.newKey()
    /** Что сейчас нарисовано; пусто — планшет не в сети, показывать нечего. */
    @Volatile private var pairText = ""
    private var pairAt = 0L
    private val pairIo = Executors.newSingleThreadExecutor()

    /** Раз в 2 с, пока открыт экран подключения: сеть могла смениться. */
    private fun refreshPair(now: Long) {
        if (client != null || now - pairAt < 2000) return
        pairAt = now
        val key = pairKey
        val port = pairListener.port
        val size = binding.imgPair.layoutParams.width
        pairIo.execute {
            val hosts = NetUtils.localIpv4Addresses()
            val text = if (port == 0 || hosts.isEmpty()) "" else QrPair.text(key, port, hosts)
            if (text == pairText) return@execute
            val picture = if (text.isEmpty()) null else qrBitmap(text, size)
            pairText = text
            main.post {
                binding.imgPair.setImageBitmap(picture)
                binding.pairPanel.isVisible = picture != null
            }
        }
    }

    /**
     * Телефон считал код с экрана. Приглашение он повторяет, пока мы не подключимся, а если он сразу в двух сетях
     * (Wi‑Fi и кабель) — с двух адресов: каждому даём полторы секунды.
     */
    private fun onPhoneCalls(key: String, phoneHost: String, port: Int) {
        if (key != pairKey) return
        val now = SystemClock.elapsedRealtime()
        if (client != null && (!called || phoneHost == host || now - calledAt < 1500 || state == StreamClient.State.WAITING)) return
        connect(phoneHost, port, key)
        called = true
        calledAt = now
    }
    /** Нынешнее подключение начато по приглашению телефона, и ответа пока нет. */
    private var called = false
    private var calledAt = 0L

    private var clientGen = 0

    private val showNewest = Runnable {
        val f = newest.getAndSet(null) ?: return@Runnable
        if (f.gen == clientGen) onFrameReceived(f.bitmap, f.rotation)
    }

    private fun stopClient() {
        val c = client ?: return
        client = null
        clientGen++
        c.stop()
        state = StreamClient.State.STOPPED
    }

    private fun disconnect() {
        host = null
        autoConnect = false
        stopClient()
        binding.streamView.clear()
        hasFrame = false
        setFullscreen(false)
        stateDetail = "Отключено."
        updateUi()
    }

    private fun onClientState(s: StreamClient.State, detail: String) {
        state = s
        stateDetail = detail
        if (s == StreamClient.State.CONNECTED) {
            pairKey = QrPair.newKey()
            called = false
            flagsBeforeLoss = 0
        } else {
            lastStatus?.let { flagsBeforeLoss = it.flags }
            lastStatus = null
            phone = null
        }
        updateUi()
    }

    /** Новое состояние телефона; при начале и конце записи — тихий сигнал. */
    private fun onStatusReceived(st: StreamClient.Status) {
        val prev = lastStatus
        lastStatus = st
        if (prev != null) {
            val recMask = Protocol.FLAG_RECORDING or Protocol.FLAG_PC_RECORDING or Protocol.FLAG_PC_WAITING
            val startMask = Protocol.FLAG_RECORDING_STARTING or Protocol.FLAG_PC_STARTING
            val wasRec = prev.flags and recMask != 0
            val wasStarting = prev.flags and startMask != 0
            val isRec = st.flags and recMask != 0
            val isStarting = st.flags and startMask != 0
            // Сигнал звучит до начала записи (пока телефон выжидает паузу), поэтому в видео не попадает.
            if ((isStarting && !wasStarting && !wasRec) || (isRec && !wasRec && !wasStarting)) chimes.playStart()
            if (wasRec && !isRec && !isStarting) chimes.playStop()
        }
        if ((prev?.flags ?: -1) != st.flags) updateUi()
    }

    private fun onFrameReceived(bmp: Bitmap, rotation: Int) {
        binding.streamView.setFrame(bmp, rotation)
        hasFrame = true
        frameLandscape = if (rotation % 180 == 0) bmp.width > bmp.height else bmp.height > bmp.width
        lastFrameAt = SystemClock.elapsedRealtime()
        framesInWindow++
    }

    /** Пояснение с телефона — поверх картинки, на несколько секунд. */
    private fun showNotice(text: String) {
        binding.txtNotice.text = text
        noticeUntil = SystemClock.elapsedRealtime() + NOTICE_MS
        updateUi()
    }

    // ---------------- Увеличение камеры ----------------

    @SuppressLint("ClickableViewAccessibility") // щипок двумя пальцами; касание обрабатывается как обычно, есть и кнопка
    private fun setUpPinch() {
        var pinching = false
        val detector = ScaleGestureDetector(this, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            private var exact = 0f
            override fun onScaleBegin(d: ScaleGestureDetector): Boolean {
                val p = phone
                if (client == null || p == null || !p.canZoom) return false
                exact = p.zoom.toFloat()
                return true
            }
            override fun onScale(d: ScaleGestureDetector): Boolean {
                val p = phone ?: return false
                exact = (exact * d.scaleFactor).coerceIn(p.zoomMin.toFloat(), p.zoomMax.toFloat())
                setZoom(exact.roundToInt(), now = false)
                return true
            }
            override fun onScaleEnd(d: ScaleGestureDetector) = setZoom(exact.roundToInt(), now = true)
        })
        binding.streamView.setOnTouchListener { v, e ->
            detector.onTouchEvent(e)
            if (e.actionMasked == MotionEvent.ACTION_DOWN) pinching = false
            if (e.pointerCount > 1 && !pinching) {
                // Жест двумя пальцами — не касание: панель управления не переключаем.
                pinching = true
                val cancel = MotionEvent.obtain(e).also { it.action = MotionEvent.ACTION_CANCEL }
                v.onTouchEvent(cancel)
                cancel.recycle()
            }
            pinching
        }
    }

    /** @param now отправить сразу; иначе — не чаще 20 раз в секунду, пока двигаются пальцы. */
    private fun setZoom(zoom100: Int, now: Boolean) {
        val t = SystemClock.elapsedRealtime()
        if (zoom100 <= 0 || (!now && (zoom100 == zoomWanted || t - zoomSentAt < 50))) return
        zoomWanted = zoom100
        zoomSentAt = t
        client?.sendCommand(Protocol.MSG_ZOOM, zoom100.toLong())
    }

    private fun renderFound() {
        binding.foundList.removeAllViews()
        binding.txtSearching.isVisible = found.isEmpty()
        for (f in found.values) {
            val row = ItemPhoneBinding.inflate(layoutInflater, binding.foundList, true)
            row.name.text = f.name
            row.address.text = f.host
            row.root.setOnClickListener { connect(f.host) }
        }
    }

    // ---------------- Интерфейс ----------------

    private val ticker = object : Runnable {
        override fun run() {
            val now = SystemClock.elapsedRealtime()
            if (now - fpsWindowStart >= 1000) {
                fps = framesInWindow
                framesInWindow = 0
                fpsWindowStart = now
            }
            refreshPair(now)
            updateUi()
            main.postDelayed(this, 250)
        }
    }

    @SuppressLint("SetTextI18n")
    private fun updateUi() {
        val connectedMode = client != null
        binding.connectPanel.isVisible = !connectedMode
        if (!connectedMode) {
            binding.txtConnectState.text = stateDetail
            binding.txtConnectState.isVisible = stateDetail.isNotEmpty()
            binding.txtRec.isVisible = false
            binding.recFrame.isVisible = false
            binding.txtLost.isVisible = false
            binding.txtOrientWarn.isVisible = false
            binding.txtNotice.isVisible = false
            binding.overlay.isVisible = false
            return
        }

        val st = lastStatus
        val flags = st?.flags ?: 0
        val recording = flags and Protocol.FLAG_RECORDING != 0
        val saving = flags and Protocol.FLAG_SAVING != 0
        // Компьютер пропал из сети, но телефон снимает и ждёт его: запись продолжается.
        val pcWaiting = flags and Protocol.FLAG_PC_WAITING != 0
        val pcRecording = pcWaiting || flags and (Protocol.FLAG_PC_RECORDING or Protocol.FLAG_PC_STARTING) != 0
        val starting = flags and Protocol.FLAG_RECORDING_STARTING != 0
        // Связь пропала во время записи: сама запись от связи не зависит, но подтвердить это сейчас нечем.
        // (Если экран камеры на телефоне закрыли или запись уже сохранялась, продолжаться она не может.)
        val unsure = st == null && client?.cameraClosed != true && state != StreamClient.State.WAITING && state != StreamClient.State.REFUSED
        val lostRecording = unsure && flagsBeforeLoss and (Protocol.FLAG_RECORDING or Protocol.FLAG_SAVING) == Protocol.FLAG_RECORDING
        val lostPcRecording = unsure && flagsBeforeLoss and (Protocol.FLAG_PC_RECORDING or Protocol.FLAG_PC_WAITING) != 0
        val lost = lostRecording || lostPcRecording
        binding.txtRec.isVisible = recording || pcRecording || lost
        binding.recFrame.isVisible = recording || pcRecording || lost
        binding.txtRec.text = when {
            saving -> "Сохранение… ${NetUtils.formatDuration(st!!.recordingMs)}"
            recording -> "●  Запись ${NetUtils.formatDuration(st!!.recordingMs)}"
            pcWaiting -> "●  Съёмка идёт, ждём компьютер"
            pcRecording -> "●  Запись на компьютер"
            lostRecording -> "●  Запись — нет связи"
            lostPcRecording -> "●  Запись на компьютер — нет связи"
            else -> ""
        }
        markLost(binding.txtRec, binding.recFrame, lost)
        binding.txtOrientWarn.isVisible = flags and Protocol.FLAG_ORIENTATION_MISMATCH != 0

        val now = SystemClock.elapsedRealtime()
        binding.txtNotice.isVisible = now < noticeUntil
        val stale = hasFrame && now - lastFrameAt > 1500
        binding.txtLost.isVisible = state != StreamClient.State.CONNECTED || !hasFrame || stale
        binding.txtLost.text = when {
            state == StreamClient.State.CONNECTING -> "Подключение к $host…"
            state == StreamClient.State.WAITING || state == StreamClient.State.REFUSED -> stateDetail
            state == StreamClient.State.RECONNECTING ->
                stateDetail + (if (lostRecording) "\nЗапись от связи не зависит: пока на телефоне открыт экран камеры, она идёт." else "") +
                    (if (hasFrame) "\nНа экране последний полученный кадр." else "")
            !hasFrame -> "Подключено. Ожидание изображения с камеры…"
            stale -> "Изображение не обновляется ${(now - lastFrameAt) / 1000} с…"
            else -> ""
        }

        // Кнопки управления телефоном (если телефон их поддерживает — версия 0.2 и новее).
        val remote = st != null && flags and Protocol.FLAG_REMOTE != 0
        val torchOn = flags and Protocol.FLAG_TORCH != 0
        binding.btnTorch.isVisible = remote && flags and Protocol.FLAG_HAS_FLASH != 0
        binding.btnTorch.text = getString(if (torchOn) R.string.torch_on else R.string.torch)
        if (torchOn) {
            val dark = ColorStateList.valueOf(Color.BLACK)
            binding.btnTorch.backgroundTintList = ColorStateList.valueOf(ContextCompat.getColor(this, R.color.torch_on))
            binding.btnTorch.setTextColor(dark)
            binding.btnTorch.iconTint = dark
        } else {
            binding.btnTorch.backgroundTintList = torchDefaultBg
            torchDefaultText?.let { binding.btnTorch.setTextColor(it) }
            binding.btnTorch.iconTint = torchDefaultIcon
        }
        binding.btnZoom.isVisible = remote && phone?.canZoom == true
        phone?.let { binding.btnZoom.text = PhoneInfo.formatZoom(it.zoom) }
        binding.btnRecord.isVisible = remote
        binding.btnRecord.showStop(!saving && !pcRecording && (starting || recording))
        when {
            saving -> { binding.btnRecord.text = getString(R.string.record_saving); binding.btnRecord.isEnabled = false }
            pcRecording -> { binding.btnRecord.text = getString(R.string.recording_on_pc); binding.btnRecord.isEnabled = false }
            starting -> { binding.btnRecord.text = getString(R.string.record_starting); binding.btnRecord.isEnabled = true }
            recording -> { binding.btnRecord.text = getString(R.string.record_stop); binding.btnRecord.isEnabled = true }
            else -> {
                binding.btnRecord.text = getString(R.string.record_start)
                binding.btnRecord.isEnabled = flags and Protocol.FLAG_CAMERA_READY != 0
            }
        }

        val sb = SpannableStringBuilder()
        sb.append(when (state) {
            StreamClient.State.CONNECTED -> "● Связь: $host"
            StreamClient.State.CONNECTING -> "○ Подключение: $host"
            StreamClient.State.WAITING -> "○ Ждёт разрешения на телефоне: $host"
            StreamClient.State.REFUSED -> "○ Подключение отклонено: $host"
            StreamClient.State.RECONNECTING -> "○ Переподключение: $host"
            StreamClient.State.STOPPED -> "Отключено"
        })
        sb.setSpan(ForegroundColorSpan(themeColor(if (state == StreamClient.State.CONNECTED) R.attr.vsdOk else R.attr.vsdWarn)), 0, 1, 0)
        if (state == StreamClient.State.CONNECTED) {
            sb.append("  •  $fps к/с")
            if (st != null && st.rttMs >= 0) sb.append("  •  задержка ≈ ${st.rttMs} мс")
            if (hasFrame) sb.append(if (frameLandscape) "  •  кадр горизонтальный" else "  •  кадр вертикальный")
            if (st != null) {
                sb.append(when {
                    saving -> "  •  видео сохраняется"
                    recording -> "  •  идёт запись"
                    pcWaiting -> "  •  компьютер без связи, съёмка идёт"
                    pcRecording -> "  •  запись на компьютер"
                    else -> "  •  запись не идёт"
                })
                if (flags and Protocol.FLAG_AUDIO == 0) sb.append(" (без звука)")
                if (flags and Protocol.FLAG_FALLBACK != 0) sb.append("  •  резервный режим камеры")
            }
        }
        phone?.describe()?.takeIf { it.isNotEmpty() }?.let { text ->
            sb.append("\n")
            val from = sb.length
            sb.append("Телефон: ").append(text)
            // Скоро сядет или кончится место — выделяем, чтобы заметили до того, как запись прервётся.
            if (phone?.needsAttention == true) {
                sb.setSpan(ForegroundColorSpan(themeColor(R.attr.vsdWarn)), from, sb.length, 0)
            }
        }
        binding.txtStatus.text = sb
    }

    private fun setFullscreen(on: Boolean) {
        val controller = WindowCompat.getInsetsController(window, binding.root)
        // Поверх картинки значки системы светлые, на экране подключения — как велит тема.
        val light = !on && MaterialColors.isColorLight(themeColor(R.attr.vsdBg))
        controller.isAppearanceLightStatusBars = light
        controller.isAppearanceLightNavigationBars = light
        if (on) {
            controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    companion object {
        private const val KEY_HOST = "host"
        private const val KEY_MIRROR = "mirror"
        private const val KEY_ID = "id"
        private const val STATE_HOST = "host"
        private const val NOTICE_MS = 12_000L
        private val HOST = Regex("[A-Za-z0-9][A-Za-z0-9.-]{0,252}")
    }
}
