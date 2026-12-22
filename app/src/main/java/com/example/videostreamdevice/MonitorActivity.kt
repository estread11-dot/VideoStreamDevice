package com.example.videostreamdevice

import android.annotation.SuppressLint
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.Color
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.KeyEvent
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.view.isVisible
import com.example.videostreamdevice.databinding.ActivityMonitorBinding
import com.google.android.material.button.MaterialButton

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
    private val found = LinkedHashMap<String, NsdHelper.Found>()
    private var torchDefaultBg: ColorStateList? = null
    private var torchDefaultText: ColorStateList? = null
    private var torchDefaultIcon: ColorStateList? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMonitorBinding.inflate(layoutInflater)
        setContentView(binding.root)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        volumeControlStream = AudioManager.STREAM_MUSIC
        nsd = NsdHelper(this)
        chimes = ChimePlayer(this)

        ViewCompat.setOnApplyWindowInsetsListener(binding.root) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val pad = (12 * resources.displayMetrics.density).toInt()
            binding.overlay.setPadding(bars.left + pad, pad, bars.right + pad, bars.bottom + pad)
            binding.connectPanel.setPadding(bars.left, bars.top, bars.right, bars.bottom)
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

        binding.editHost.setText(prefs.getString(KEY_HOST, ""))
        binding.btnConnect.setOnClickListener { connectToTyped() }
        binding.editHost.setOnEditorActionListener { _, actionId, event ->
            if (actionId == EditorInfo.IME_ACTION_GO ||
                (event?.keyCode == KeyEvent.KEYCODE_ENTER && event.action == KeyEvent.ACTION_DOWN)) {
                connectToTyped(); true
            } else false
        }
        binding.btnDisconnect.setOnClickListener { disconnect() }
        // Касание экрана показывает/скрывает панель управления.
        binding.streamView.setOnClickListener {
            if (client != null) binding.overlay.isVisible = !binding.overlay.isVisible
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (client != null) disconnect() else finish()
            }
        })

        binding.txtTabletInfo.text = "Это устройство: ${Build.MANUFACTURER} ${Build.MODEL}, Android ${Build.VERSION.RELEASE}"
        updateUi()
    }

    override fun onStart() {
        super.onStart()
        nsd.startDiscovery(
            onFound = { f -> found[f.name] = f; renderFound() },
            onLost = { name -> found.remove(name); renderFound() },
        )
        // Если до сворачивания были подключены — подключаемся снова.
        host?.let { if (client == null) startClient(it) }
        main.post(ticker)
    }

    override fun onStop() {
        nsd.stopDiscovery()
        found.clear()
        renderFound()
        stopClient()
        main.removeCallbacksAndMessages(null)
        super.onStop()
    }

    override fun onDestroy() {
        chimes.release()
        super.onDestroy()
    }

    // ---------------- Подключение ----------------

    private fun connectToTyped() {
        val text = binding.editHost.text.toString().trim()
        if (text.isEmpty()) {
            binding.txtConnectState.text = "Введите адрес, показанный на экране телефона."
            return
        }
        // Допускаем ввод «192.168.1.23:8765».
        val h = text.substringBefore(':')
        connect(h)
    }

    private fun connect(h: String) {
        prefs.edit { putString(KEY_HOST, h) }
        binding.editHost.setText(h)
        (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager)
            .hideSoftInputFromWindow(binding.editHost.windowToken, 0)
        host = h
        startClient(h)
    }

    private fun startClient(h: String) {
        stopClient()
        hasFrame = false
        lastStatus = null
        binding.streamView.clear()
        val gen = ++clientGen // колбэки от старых клиентов игнорируются
        val c = StreamClient(h, Protocol.PORT, object : StreamClient.Callback {
            override fun onState(state: StreamClient.State, detail: String) {
                main.post { if (gen == clientGen) onClientState(state, detail) }
            }
            override fun onStatus(status: StreamClient.Status) {
                main.post { if (gen == clientGen) onStatusReceived(status) }
            }
            override fun onFrame(bitmap: Bitmap, rotation: Int) {
                main.post { if (gen == clientGen) onFrameReceived(bitmap, rotation) }
            }
        })
        client = c
        c.start()
        setFullscreen(true)
        binding.overlay.isVisible = true
        updateUi()
    }

    private var clientGen = 0

    private fun stopClient() {
        val c = client ?: return
        client = null
        clientGen++
        c.stop()
        state = StreamClient.State.STOPPED
    }

    private fun disconnect() {
        host = null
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
        if (s != StreamClient.State.CONNECTED) lastStatus = null
        updateUi()
    }

    /** Новое состояние телефона; при начале и конце записи — тихий сигнал. */
    private fun onStatusReceived(st: StreamClient.Status) {
        val prev = lastStatus
        lastStatus = st
        if (prev != null) {
            val recMask = Protocol.FLAG_RECORDING or Protocol.FLAG_PC_RECORDING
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

    private fun renderFound() {
        binding.foundList.removeAllViews()
        binding.txtSearching.isVisible = found.isEmpty()
        for (f in found.values) {
            val b = MaterialButton(this).apply {
                text = "${f.name}\n${f.host}"
                isAllCaps = false
                setOnClickListener { connect(f.host) }
            }
            binding.foundList.addView(b)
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
            binding.txtRec.isVisible = false
            binding.recFrame.isVisible = false
            binding.txtLost.isVisible = false
            binding.txtOrientWarn.isVisible = false
            binding.overlay.isVisible = false
            return
        }

        val st = lastStatus
        val flags = st?.flags ?: 0
        val recording = flags and Protocol.FLAG_RECORDING != 0
        val pcRecording = flags and (Protocol.FLAG_PC_RECORDING or Protocol.FLAG_PC_STARTING) != 0
        val starting = flags and Protocol.FLAG_RECORDING_STARTING != 0
        binding.txtRec.isVisible = recording || pcRecording
        binding.recFrame.isVisible = recording || pcRecording
        if (recording) binding.txtRec.text = "● ЗАПИСЬ  ${NetUtils.formatDuration(st!!.recordingMs)}"
        else if (pcRecording) binding.txtRec.text = "● ЗАПИСЬ НА КОМПЬЮТЕР"
        binding.txtOrientWarn.isVisible = flags and Protocol.FLAG_ORIENTATION_MISMATCH != 0

        val now = SystemClock.elapsedRealtime()
        val stale = hasFrame && now - lastFrameAt > 1500
        binding.txtLost.isVisible = state != StreamClient.State.CONNECTED || !hasFrame || stale
        binding.txtLost.text = when {
            state == StreamClient.State.CONNECTING -> "Подключение к $host…"
            state == StreamClient.State.RECONNECTING ->
                stateDetail + (if (hasFrame) "\nНа экране последний полученный кадр." else "")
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
        binding.btnRecord.isVisible = remote
        when {
            pcRecording -> { binding.btnRecord.text = getString(R.string.recording_on_pc); binding.btnRecord.isEnabled = false }
            starting -> { binding.btnRecord.text = getString(R.string.record_starting); binding.btnRecord.isEnabled = true }
            recording -> { binding.btnRecord.text = getString(R.string.record_stop); binding.btnRecord.isEnabled = true }
            else -> {
                binding.btnRecord.text = getString(R.string.record_start)
                binding.btnRecord.isEnabled = flags and Protocol.FLAG_CAMERA_READY != 0
            }
        }

        val sb = StringBuilder()
        sb.append(when (state) {
            StreamClient.State.CONNECTED -> "● Связь: $host"
            StreamClient.State.CONNECTING -> "○ Подключение: $host"
            StreamClient.State.RECONNECTING -> "○ Переподключение: $host"
            StreamClient.State.STOPPED -> "Отключено"
        })
        if (state == StreamClient.State.CONNECTED) {
            sb.append("  •  $fps к/с")
            if (st != null && st.rttMs >= 0) sb.append("  •  задержка ≈ ${st.rttMs} мс")
            if (hasFrame) sb.append(if (frameLandscape) "  •  кадр горизонтальный" else "  •  кадр вертикальный")
            if (st != null) {
                sb.append(if (recording) "  •  идёт запись" else if (pcRecording) "  •  запись на компьютер" else "  •  запись не идёт")
                if (flags and Protocol.FLAG_AUDIO == 0) sb.append(" (без звука)")
                if (flags and Protocol.FLAG_FALLBACK != 0) sb.append("  •  резервный режим камеры")
            }
        }
        binding.txtStatus.text = sb.toString()
    }

    private fun setFullscreen(on: Boolean) {
        val controller = WindowCompat.getInsetsController(window, binding.root)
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
    }
}
