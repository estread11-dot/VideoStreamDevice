package com.example.videostreamdevice

import android.Manifest
import android.annotation.SuppressLint
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.graphics.ImageFormat
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraAccessException
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.SessionConfiguration
import android.media.ImageReader
import android.os.HandlerThread
import java.util.concurrent.Executor
import com.google.android.material.button.MaterialButton
import kotlinx.coroutines.suspendCancellableCoroutine
import android.hardware.display.DisplayManager
import android.media.AudioManager
import android.os.BatteryManager
import android.os.PowerManager
import android.os.StatFs
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.Settings
import android.util.Log
import android.util.Range
import android.util.Size
import android.view.HapticFeedbackConstants
import android.view.OrientationEventListener
import android.view.ScaleGestureDetector
import android.view.Surface
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.CaptureResult
import android.hardware.camera2.TotalCaptureResult
import androidx.camera.camera2.interop.Camera2CameraControl
import androidx.camera.camera2.interop.Camera2CameraInfo
import androidx.camera.camera2.interop.Camera2Interop
import androidx.camera.camera2.interop.CaptureRequestOptions
import androidx.camera.camera2.interop.ExperimentalCamera2Interop
import androidx.camera.core.AspectRatio
import androidx.camera.core.Camera
import androidx.camera.core.CameraControl
import androidx.camera.core.CameraEffect
import androidx.camera.core.CameraSelector
import androidx.camera.core.CameraState
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.TorchState
import androidx.camera.core.UseCase
import androidx.camera.core.UseCaseGroup
import androidx.camera.core.ZoomState
import androidx.camera.effects.OverlayEffect
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.video.AudioStats
import androidx.camera.video.FallbackStrategy
import androidx.camera.video.MediaStoreOutputOptions
import androidx.camera.video.Quality
import androidx.camera.video.QualitySelector
import androidx.camera.video.Recorder
import androidx.camera.video.Recording
import androidx.camera.video.VideoCapture
import androidx.camera.video.VideoRecordEvent
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.core.graphics.scale
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import androidx.core.view.updateLayoutParams
import com.example.videostreamdevice.databinding.ActivityCameraBinding
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.nio.ByteBuffer
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Режим «Телефон — камера».
 *
 * К задней камере одновременно подключены три потребителя (use case) CameraX:
 *  - Preview       — изображение на экране телефона;
 *  - VideoCapture  — запись MP4 (H.264/AAC) в «Фильмы/VideoStreamDevice»;
 *  - ImageAnalysis — кадры для зрителя (планшет или компьютер), сжимаются в JPEG.
 * Если камера телефона не поддерживает такую комбинацию, включается резервный режим:
 * Preview + VideoCapture, а кадры для зрителя берутся из экрана предпросмотра.
 *
 * Надписи (подпись автора, логотип, бегущая строка — см. OverlaySettings) попадают в видео:
 *  - при записи в телефон — эффект CameraX OverlayEffect рисует их в каждый кадр (видеочипом);
 *  - при записи на компьютер и в картинку для зрителя — впечатываются в кадры YUV (YuvOverlay).
 *
 * Запись возможна в двух местах (по очереди, не одновременно):
 *  - в память телефона — кнопкой на телефоне или командой зрителя;
 *  - на компьютер — по команде программы «Монитор камеры»: камера перестраивается под
 *    720p или Full HD, телефон сам сжимает видео (H.264 или H.265) и передаёт его вместе
 *    со звуком микрофона, а FFmpeg на компьютере складывает их в MP4 без пересжатия.
 */
class CameraActivity : AppCompatActivity(), StreamServer.Listener {

    private enum class PcState { IDLE, STARTING, ACTIVE, SUSPENDED }

    private lateinit var binding: ActivityCameraBinding
    private val main = Handler(Looper.getMainLooper())

    private var cameraProvider: ProcessCameraProvider? = null
    private var camera: Camera? = null
    private var preview: Preview? = null
    private var videoCapture: VideoCapture<Recorder>? = null
    private var imageAnalysis: ImageAnalysis? = null
    private var recording: Recording? = null
    private var recordingStartedAt = 0L
    /** Камера подтвердила, что запись в телефон идёт. */
    private var isRecording = false
    /** Звучит сигнал, запись ещё не запущена. */
    private var recStarting = false
    /** Запись остановлена, файл дописывается. */
    private var recStopping = false
    private var recordingStoppedAt = 0L
    /** Микрофон молчит во время записи в телефон (занят, отключён): видео пишется без звука. */
    private var recAudioProblem = false
    /** Микрофон хотя бы раз замолкал: в готовой записи есть место без звука. */
    private var recAudioLost = false
    /** Сколько байт в секунду занимает запись в телефон — по прошлой записи (для «места на … мин»). */
    private var recordBytesPerSec = PhoneInfo.DEFAULT_BYTES_PER_SEC

    /**
     * Телефон занят записью в свою память — от нажатия «Начать запись» до готового файла. От запуска
     * записи до её подтверждения камерой проходит до секунды; перестраивать камеру в это время тоже нельзя.
     */
    private val phoneRecBusy: Boolean get() = recStarting || recording != null
    /** Запись в телефон вот-вот начнётся. */
    private val phoneRecPending: Boolean get() = recStarting || (recording != null && !isRecording && !recStopping)
    private var cameraOpen = false
    private var fallbackMode = false
    private var hardwareLevel = ""

    // Подсветка (фонарик вспышки задней камеры).
    private var hasFlash = false
    /** Камера, за состоянием которой мы следим (чтобы не копить подписки при перепривязке). */
    private var observedInfo: androidx.camera.core.CameraInfo? = null
    private var torchOn = false
    private var torchWanted = false
    private var torchDefaultBg: ColorStateList? = null
    private var torchDefaultText: ColorStateList? = null
    private var torchDefaultIcon: ColorStateList? = null
    private var torchIconPadding = 0

    // Запись на компьютер.
    private var pcState = PcState.IDLE
    private var pcStartedAt = 0L
    /** Высота кадра записи на компьютер сжатым видео (720/1080); 0 — старый режим из кадров JPEG. */
    private var pcHeight = 0
    /** Камера перестроена под запись на компьютер: предпросмотр + кадры нужного размера. */
    private var pcBinding = false
    /** Высота кадра, под которую камера перестроена (см. [pcBinding]). */
    private var pcBoundHeight = 0
    /** Зритель, который ведёт запись на компьютер; 0 — никто. */
    private var pcViewer = 0
    /** Запись на компьютер просят, а камера ещё открывается: начнём, как только она будет готова. */
    private var pcAwaitCamera = false
    /** Сжатие для записи на компьютер: Protocol.PC_CODEC_H264 или PC_CODEC_HEVC. */
    @Volatile private var pcCodec = Protocol.PC_CODEC_H264
    /** Номер записи на компьютер (см. StreamServer.startRecording). */
    @Volatile private var pcRecordingId = 0
    /** Сжимать кадры для компьютера (читает поток анализатора). */
    @Volatile private var pcEncodeWanted = false
    /** Кодировщик видео; создаётся и останавливается только в потоке анализатора. */
    private var videoEncoder: VideoEncoder? = null
    /** Перезапуски кодировщика после сбоя (поток анализатора): время последнего и сколько подряд. */
    private var encoderFailedAt = 0L
    private var encoderFailures = 0
    /** Доля от обычного потока видео: сеть не успевает — сжимаем сильнее (поток анализатора). */
    private var bitrateScale = 1f
    private var bitrateChangedAt = 0L
    /** Размер и сжатие видео, которое уходит на компьютер (для строки состояния). */
    @Volatile private var pcVideoSize = ""
    /** У телефона есть аппаратный кодировщик H.265 (проверяется при запуске). */
    @Volatile private var hevcAvailable = false
    private lateinit var mic: MicStreamer

    // Надписи на видео.
    private var overlayEffect: OverlayEffect? = null
    private var overlayThread: HandlerThread? = null
    /** Камера не смогла рисовать надписи в запись на телефон — пишем без них (на компьютер — с ними). */
    private var overlayEffectFailed = false
    /** Эффект надписей сейчас подключён к записи в телефон. */
    private var overlayEffectBound = false
    /** Есть что показывать (читает поток анализатора). */
    @Volatile private var overlayOn = false
    /** Начало текущей записи для бегущей строки (elapsedRealtime, мс); 0 — запись не идёт. */
    @Volatile private var tickerZeroMs = 0L
    /** Надписи для кадров YUV — только в потоке анализатора. */
    private var yuvOverlay: YuvOverlay? = null
    private var yuvOverlayKey = ""
    private var overlayReadOnly = false
    private val overlayListener: () -> Unit = { main.post { onOverlaySettingsChanged() } }
    /** Когда на компьютере открыли панель надписей: с этого момента бегущая строка идёт на картинке по кругу. */
    @Volatile private var overlayDemoStartMs = 0L
    /** Открытая на телефоне панель надписей. */
    private var overlaySheet: android.app.Dialog? = null
    /** Идёт запись: надписи менять нельзя (обновляется в refreshUi). */
    @Volatile private var overlayLocked = false
    private var overlayLockedSent: Boolean? = null
    /** Поток для надписей с компьютера: разбор настроек, логотипов, шрифтов и отправка состояния. */
    private val overlayIo: ExecutorService = Executors.newSingleThreadExecutor()
    private var overlaySentLogoRev = -1
    private var overlaySentFontRev = -1
    // Сообщение для окна (например, «шрифт загружен»). Повторяется в состояниях следующие 3 с:
    // одно состояние может заменить другое, ещё не отправленное (см. StreamServer.offerOverlay).
    private var overlayMsg: String? = null
    private var overlayMsgId = 0
    private var overlayMsgAt = 0L

    // Ориентация. targetSurfaceRotation — как телефон держат сейчас (по датчику);
    // recordRotation — как его держали в начале записи (на время записи не меняется).
    private var targetSurfaceRotation = Surface.ROTATION_0
    private var rotationFrozen = false
    private var recordRotation = Surface.ROTATION_0
    private var mismatchSince = 0L
    private var orientationMismatch = false
    private lateinit var orientationListener: OrientationEventListener
    private lateinit var displayManager: DisplayManager

    private lateinit var analysisExecutor: ExecutorService
    private lateinit var fallbackExecutor: ExecutorService
    private val analysisEncoder = FrameEncoder(quality = JPEG_QUALITY_PREVIEW)
    private val fallbackEncoder = FrameEncoder(quality = JPEG_QUALITY_PREVIEW)
    @Volatile private var fallbackEncoding = false
    @Volatile private var lastEncodeAt = 0L
    /** Поправка от часов датчика камеры к elapsedRealtime, нс. */
    @Volatile private var sensorClockOffsetNs = 0L

    private lateinit var server: StreamServer
    private lateinit var nsd: NsdHelper
    private lateinit var chimes: ChimePlayer
    private var viewersText = ""
    private var viewersAt = 0L
    private lateinit var wifi: WifiKeeper
    /** Сообщение на экране — об ошибке сервера: исчезнет само, когда сервер заработает. */
    private var serverErrorShown = false
    private var backPressedAt = 0L

    // Сведения о телефоне: опрашиваются в фоне раз в 3 с и отправляются зрителям (см. PhoneInfo).
    private val infoIo: ExecutorService = Executors.newSingleThreadExecutor()
    private val infoBusy = AtomicBoolean(false)
    private var infoAt = 0L
    /** null — ещё не узнали. */
    private var addresses: List<String>? = null
    private var phoneInfo = PhoneInfo()
    private var infoSent: PhoneInfo? = null

    // Увеличение.
    private var zoomWanted = 1f

    private var audioGranted = false

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { onPermissionsResult() }

    override fun onCreate(savedInstanceState: Bundle?) {
        AppTheme.apply(this)
        super.onCreate(savedInstanceState)
        binding = ActivityCameraBinding.inflate(layoutInflater)
        setContentView(binding.root)
        // Под системными панелями здесь чёрное в любой теме.
        WindowCompat.getInsetsController(window, binding.root).run { isAppearanceLightStatusBars = false; isAppearanceLightNavigationBars = false }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        // Кнопки громкости регулируют громкость сигналов начала/конца записи.
        volumeControlStream = AudioManager.STREAM_MUSIC

        // Android 15+ рисует приложение под системными панелями — отодвигаем кнопки.
        ViewCompat.setOnApplyWindowInsetsListener(binding.overlay) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val pad = (12 * resources.displayMetrics.density).toInt()
            v.setPadding(bars.left + pad, bars.top + pad, bars.right + pad, bars.bottom + pad)
            binding.scanPanel.setPadding(v.paddingLeft, v.paddingTop, v.paddingRight, v.paddingBottom)
            barTop = bars.top
            insets
        }
        binding.dock.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> placePicture() }

        // Показываем на экране телефона весь кадр, без обрезки.
        binding.previewView.scaleType = PreviewView.ScaleType.FIT_CENTER
        // TextureView вместо SurfaceView: экран поворачивается вместе с телефоном без пересоздания
        // Activity, и предпросмотр нужно доворачивать на любой угол — SurfaceView этого не умеет
        // (если камера отдаёт предпросмотр и запись общим потоком, картинка была бы повёрнута).
        binding.previewView.implementationMode = PreviewView.ImplementationMode.COMPATIBLE

        analysisExecutor = Executors.newSingleThreadExecutor()
        // Список кодировщиков телефона читается не мгновенно — в фоне.
        Thread({
            hevcAvailable = VideoEncoder.hasHardwareHevc()
            main.post { updateFlags() }
        }, "vsd-codecs").apply { isDaemon = true }.start()
        fallbackExecutor = Executors.newSingleThreadExecutor()
        access = ViewerAccess.of(this)
        server = StreamServer(this, access = access)
        nsd = NsdHelper(this)
        chimes = ChimePlayer(this)
        wifi = WifiKeeper(this)
        mic = MicStreamer(onState = { ok -> main.post { onMicState(ok) } }) { us, rate, pcm -> server.offerAudio(us, rate, pcm) }
        displayManager = getSystemService(DISPLAY_SERVICE) as DisplayManager

        torchWay = prefs.getString(KEY_TORCH_WAY, "A") ?: "A"
        preferredCameraId = prefs.getString(KEY_CAMERA_ID, null)

        torchDefaultBg = binding.btnTorch.backgroundTintList
        torchDefaultText = binding.btnTorch.textColors
        torchDefaultIcon = binding.btnTorch.iconTint
        torchIconPadding = binding.btnTorch.iconPadding

        binding.btnRecord.setOnClickListener {
            when {
                pcState == PcState.SUSPENDED -> stopWithoutComputer()
                phoneRecBusy -> stopPhoneRecording()
                else -> requestPhoneRecording()
            }
        }
        binding.btnTorch.setOnClickListener { setTorch(!torchWanted) }
        setUpZoom()
        onBackPressedDispatcher.addCallback(this, backGuard)
        onBackPressedDispatcher.addCallback(this, dimBack) // добавлен позже — срабатывает первым
        onBackPressedDispatcher.addCallback(this, scanBack)
        binding.btnQr.setOnClickListener { setScanning(true) }
        binding.btnScanCancel.setOnClickListener { setScanning(false) }
        binding.btnDim.setOnClickListener { setDimmed(true) }
        arrange(resources.configuration)
        infoOpen = prefs.getBoolean(KEY_INFO, false)
        binding.infoCard.setOnClickListener {
            infoOpen = !infoOpen
            prefs.edit { putBoolean(KEY_INFO, infoOpen) }
            refreshInfo()
        }
        binding.dimPanel.setOnClickListener { setDimmed(false) }
        binding.btnOverlay.setOnClickListener { openOverlaySettings() }
        OverlayStore.init(this)
        overlayOn = OverlayStore.anyVisible(this)
        OverlayStore.addListener(overlayListener)
        binding.overlayPreview.timeSource = { tickerTime(SystemClock.elapsedRealtime()) }
        binding.btnTorchTest.setOnClickListener { startTorchTest() }
        binding.btnPermRetry.setOnClickListener { requestPermissions() }
        binding.btnPermSettings.setOnClickListener {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
        }

        orientationListener = object : OrientationEventListener(this) {
            override fun onOrientationChanged(orientation: Int) {
                if (orientation == ORIENTATION_UNKNOWN) return
                val rotation = when (orientation) {
                    in 45 until 135 -> Surface.ROTATION_270
                    in 135 until 225 -> Surface.ROTATION_180
                    in 225 until 315 -> Surface.ROTATION_90
                    else -> Surface.ROTATION_0
                }
                if (rotation != targetSurfaceRotation) {
                    targetSurfaceRotation = rotation
                    // Во время записи ориентация видео и картинки у зрителя не меняется:
                    // зритель видит кадр ровно таким, каким он будет в записи.
                    if (!rotationFrozen) {
                        imageAnalysis?.targetRotation = rotation
                        videoCapture?.targetRotation = rotation
                    }
                }
            }
        }

        refreshUi()
        requestPermissions()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        arrange(newConfig)
    }

    /**
     * Телефон на боку: все кнопки в одну строку. Стоя — в две, и подложка только под нижней:
     * так меньше закрыта картинка и видны надписи у нижнего края кадра.
     */
    private fun arrange(config: Configuration) {
        val dp = resources.displayMetrics.density
        fun px(v: Int) = (v * dp).toInt()
        val flat = config.screenWidthDp >= 780 && config.screenHeightDp < 480 && config.fontScale < 1.2f
        binding.dock.orientation = if (flat) LinearLayout.HORIZONTAL else LinearLayout.VERTICAL
        binding.dock.limit = px(if (flat) 800 else 560)
        binding.dockMain.updateLayoutParams<LinearLayout.LayoutParams> {
            width = if (flat) 0 else LinearLayout.LayoutParams.MATCH_PARENT
            weight = if (flat) 1f else 0f
            marginStart = if (flat) px(8) else 0
            topMargin = if (flat) 0 else px(4)
        }
        val (panel, bare) = if (flat) binding.dock to binding.dockMain else binding.dockMain to binding.dock
        panel.setBackgroundResource(R.drawable.panel_over)
        panel.setPadding(px(10), px(6), px(10), px(6))
        bare.background = null
        bare.setPadding(0, 0, 0, 0)
    }

    /** Высота строки состояния. */
    private var barTop = 0

    /**
     * Телефон стоит: кадр 9:16 короче вытянутого экрана, сверху и снизу пусто. Поднимаем картинку настолько,
     * чтобы нижний ряд кнопок её не закрывал, но не выше строки состояния.
     */
    private fun placePicture() {
        val root = binding.root
        val empty = (root.height - root.width * 16 / 9) / 2
        val covered = root.height - empty - (binding.dock.top + binding.dockMain.top)
        val up = min(empty - barTop, covered).coerceAtLeast(0)
        for (v in listOf(binding.previewView, binding.overlayPreview, binding.scanFrame)) v.translationY = -up.toFloat()
    }

    /** Случайный жест «назад» не должен обрывать съёмку: во время записи выходим только со второго раза. */
    private val backGuard = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            val now = SystemClock.elapsedRealtime()
            if (now - backPressedAt <= BACK_TWICE_MS) {
                if (pcState != PcState.IDLE) pcStoppedAt = now
                finish()
                return
            }
            backPressedAt = now
            showMessage("Идёт запись. Чтобы остановить её и выйти, нажмите «Назад» ещё раз.", hideAfterMs = BACK_TWICE_MS)
        }
    }

    override fun onStart() {
        super.onStart()
        // Разрешение на микрофон могли выдать в настройках, пока экран был скрыт.
        audioGranted = granted(Manifest.permission.RECORD_AUDIO)
        if (audioGranted && binding.txtMessage.text == NO_MIC) hideMessage()
        wifi.acquire()
        if (orientationListener.canDetectOrientation()) orientationListener.enable()
        displayManager.registerDisplayListener(displayListener, main)
        server.start()
        nsd.register("Камера ${Build.MANUFACTURER} ${Build.MODEL}")
        main.post(uiTicker)
        if (fallbackMode) { main.removeCallbacks(fallbackGrabber); main.post(fallbackGrabber) }
        // Камеру мог забрать другой экран этого же приложения.
        val provider = cameraProvider
        if (provider != null && torchTestJob == null && preview?.let { provider.isBound(it) } != true) bindUseCases()
        // Надписи могли поменять на другом экране, пока этот был скрыт.
        onOverlaySettingsChanged()
        // Вернулись из настроек, где пользователь выдал разрешение вручную.
        if (binding.permissionPanel.isVisible && granted(Manifest.permission.CAMERA)) onPermissionsResult()
    }

    override fun onStop() {
        // Приложение ушло в фон: CameraX сама закроет камеру (она привязана к жизненному циклу),
        // запись корректно завершаем, чтобы файл не повредился. Подсветка гаснет вместе с камерой.
        setDimmed(false)
        setScanning(false)
        if (calledHosts.isNotEmpty()) { stopCalling(); hideMessage() }
        torchTestJob?.cancel() // проверка подсветки прервана — камера вернётся в обычный режим
        stopPhoneRecording()
        stopPcRecording(chime = false)
        torchWanted = false
        orientationListener.disable()
        displayManager.unregisterDisplayListener(displayListener)
        nsd.unregister()
        server.stop()
        guestPrompt.clear()
        access.forgetDenials() // откроют камеру снова — снова и спросим
        viewersText = ""
        wifi.release()
        if (main.hasCallbacks(hideMessageLater)) hideMessage() // иначе убрать его потом будет некому
        main.removeCallbacksAndMessages(null)
        super.onStop()
    }

    override fun onDestroy() {
        overlaySheet?.dismiss()
        recording?.close()
        recording = null
        mic.stop()
        // Освобождаем камеру — только свои потоки: её мог уже занять новый экран камеры.
        cameraProvider?.unbind(*listOfNotNull(preview, videoCapture, imageAnalysis).toTypedArray())
        OverlayStore.removeListener(overlayListener)
        overlayEffect?.close()
        overlayEffect = null
        overlayThread?.quitSafely()
        overlayIo.shutdown()
        infoIo.shutdown()
        stopEncoder()
        analysisExecutor.shutdown()
        fallbackExecutor.shutdown()
        chimes.release()
        super.onDestroy()
    }

    // ---------------- Разрешения ----------------

    private fun requestPermissions() {
        permissionLauncher.launch(arrayOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO))
    }

    private fun granted(p: String) = ContextCompat.checkSelfPermission(this, p) == PackageManager.PERMISSION_GRANTED

    private fun onPermissionsResult() {
        audioGranted = granted(Manifest.permission.RECORD_AUDIO)
        if (!granted(Manifest.permission.CAMERA)) {
            binding.permissionPanel.isVisible = true
            refreshUi()
            return
        }
        binding.permissionPanel.isVisible = false
        if (!audioGranted) showMessage(NO_MIC)
        if (cameraProvider == null) startCamera()
        refreshUi()
    }

    // ---------------- Камера ----------------

    private fun startCamera() {
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            try {
                cameraProvider = future.get()
                bindUseCases()
            } catch (e: Exception) {
                Log.e(TAG, "camera provider", e)
                showMessage("Не удалось открыть камеру: ${e.message}")
            }
        }, ContextCompat.getMainExecutor(this))
    }

    private class Config(val videoQuality: Quality, val analysisSize: Size?, val label: String)

    /**
     * Пробуем конфигурации от лучшей к самой совместимой. CameraX заранее проверяет,
     * поддерживает ли камера данную комбинацию потоков, и бросает исключение, если нет.
     */
    private fun bindUseCases() {
        val provider = cameraProvider ?: return
        val selector = backSelector()
        if (!provider.hasCamera(selector)) {
            showMessage("Задняя камера не найдена.")
            return
        }
        val configs = listOf(
            Config(Quality.FHD, Size(1280, 720), "видео 1080p + поток 720p"),
            Config(Quality.FHD, Size(960, 540), "видео 1080p + поток 540p"),
            Config(Quality.HD, Size(640, 360), "видео 720p + поток 360p"),
            Config(Quality.FHD, null, "резервный: видео 1080p + поток с экрана"),
        )
        // Надписи в запись на телефон рисует эффект CameraX; если камера с ним не заводится — пишем без него.
        val wantEffect = OverlayStore.anyEnabled() && !overlayEffectFailed
        for (withEffect in if (wantEffect) listOf(true, false) else listOf(false)) {
            for (cfg in configs) {
                try {
                    provider.unbindAll()
                    val group = UseCaseGroup.Builder()
                    for (uc in buildUseCases(cfg)) group.addUseCase(uc)
                    if (withEffect) group.addEffect(ensureOverlayEffect())
                    camera = provider.bindToLifecycle(this, selector, group.build())
                    fallbackMode = cfg.analysisSize == null
                    overlayEffectBound = withEffect
                    if (wantEffect && !withEffect) {
                        overlayEffectFailed = true
                        pushOverlayState()
                        showMessage("Камера этого телефона не смогла рисовать надписи при записи в телефон. " +
                            "При записи на компьютер и на мониторе надписи будут.")
                    }
                    onCameraBound()
                    return
                } catch (e: Exception) {
                    Log.w(TAG, "config '${cfg.label}'${if (withEffect) " + overlay" else ""} not supported: ${e.message}")
                }
            }
        }
        overlayEffectBound = false
        showMessage("Камера не поддерживает ни одну из конфигураций.")
    }

    @androidx.annotation.OptIn(ExperimentalCamera2Interop::class)
    private fun buildUseCases(cfg: Config): List<UseCase> {
        val pv = buildPreview()
        preview = pv

        val recorder = Recorder.Builder()
            .setQualitySelector(QualitySelector.from(cfg.videoQuality, FallbackStrategy.lowerQualityOrHigherThan(Quality.SD)))
            .setAspectRatio(AspectRatio.RATIO_16_9)
            .build()
        val video = VideoCapture.withOutput(recorder).also { it.targetRotation = streamRotation() }
        videoCapture = video

        val list = mutableListOf<UseCase>(pv, video)
        imageAnalysis = null
        if (cfg.analysisSize != null) {
            val analysis = newAnalysis(cfg.analysisSize)
            imageAnalysis = analysis
            list.add(analysis)
        }
        return list
    }

    /** Предпросмотр на экране телефона; [frameRate] — желаемая частота кадров камеры. */
    @androidx.annotation.OptIn(ExperimentalCamera2Interop::class)
    private fun buildPreview(frameRate: Range<Int>? = null): Preview {
        val builder = Preview.Builder().setResolutionSelector(
            ResolutionSelector.Builder()
                .setAspectRatioStrategy(AspectRatioStrategy.RATIO_16_9_FALLBACK_AUTO_STRATEGY)
                .build()
        )
        // Ответ камеры на каждый кадр: горит ли на самом деле вспышка (для подсветки и диагностики).
        Camera2Interop.Extender(builder).setSessionCaptureCallback(flashMonitor)
        if (frameRate != null) builder.setTargetFrameRate(frameRate)
        return builder.build().also {
            it.targetRotation = currentDisplayRotation()
            it.surfaceProvider = binding.previewView.surfaceProvider
        }
    }

    /** Поток кадров (YUV) для зрителя и для записи на компьютер; берётся только самый свежий кадр. */
    private fun newAnalysis(size: Size): ImageAnalysis {
        val analysis = ImageAnalysis.Builder()
            .setResolutionSelector(
                ResolutionSelector.Builder()
                    .setAspectRatioStrategy(AspectRatioStrategy.RATIO_16_9_FALLBACK_AUTO_STRATEGY)
                    .setResolutionStrategy(ResolutionStrategy(size, ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER))
                    .build()
            )
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_YUV_420_888)
            .build()
        analysis.targetRotation = streamRotation()
        analysis.setAnalyzer(analysisExecutor) { image -> analyze(image) }
        return analysis
    }

    /** Поток анализатора: каждый кадр камеры. */
    private fun analyze(image: ImageProxy) {
        try {
            val now = SystemClock.elapsedRealtime()
            // Время съёмки по часам телефона — по нему компьютер совмещает картинку со звуком.
            var captureUs = (image.imageInfo.timestamp + sensorClockOffsetNs) / 1000
            if (abs(now * 1000 - captureUs) > 2_000_000) captureUs = now * 1000
            if (scanning && now - qrAt >= QR_INTERVAL_MS) scan(image, now) // до надписей: они легли бы поверх кода
            // Надписи — прямо в кадр: так они попадут и в запись на компьютер, и в картинку для зрителя.
            // Ошибка в них не должна стоить кадра записи.
            if (overlayOn) try {
                applyOverlay(image, tickerTime(captureUs / 1000))
            } catch (e: Throwable) {
                Log.w(TAG, "overlay", e)
                yuvOverlay = null
            }
            // Запись на компьютер: каждый кадр — в аппаратный кодировщик H.264.
            if (pcEncodeWanted) encodeForPc(image, captureUs)
            // Картинка для окна зрителя (во время записи на компьютер — реже и меньше).
            val interval = if (pcEncodeWanted) PC_PREVIEW_INTERVAL_MS else MIN_FRAME_INTERVAL_MS
            if (server.wantsFrame() && now - lastEncodeAt >= interval) {
                lastEncodeAt = now
                val down = if (pcEncodeWanted && image.width > 1280) 2 else 1
                server.offerFrame(analysisEncoder.encode(image, down), image.imageInfo.rotationDegrees, captureUs / 1000)
            }
        } catch (e: Throwable) { // и нехватка памяти: один пропавший кадр лучше прерванной записи
            Log.w(TAG, "analyze", e)
        } finally {
            image.close()
        }
    }

    /** Поток анализатора: впечатать надписи в кадр (сцена пересобирается при смене настроек или размера кадра). */
    private fun applyOverlay(image: ImageProxy, t: Double) {
        if (overlayReadOnly) return
        val rotation = image.imageInfo.rotationDegrees
        val crop = image.cropRect
        val key = "${OverlayStore.version}|${image.width}x${image.height}|$rotation|$crop"
        if (key != yuvOverlayKey) {
            yuvOverlayKey = key
            val (dw, dh) = OverlayMath.displaySize(crop.width(), crop.height(), rotation)
            yuvOverlay = OverlayRenderer.build(applicationContext, OverlayStore.settings, dw, dh)?.let { YuvOverlay(it, rotation, crop) }
        }
        val ov = yuvOverlay ?: return
        // Панель надписей открыта на компьютере, а запись не идёт: бегущая строка идёт по кругу, чтобы её было видно.
        var tt = t
        if (tt < 0 && server.overlayDemo) {
            val tk = ov.scene.ticker
            if (tk != null) {
                val e = (SystemClock.elapsedRealtime() - overlayDemoStartMs) / 1000.0
                tt = tk.timing.startSec + e % (tk.timing.showSec + 0.5)
            }
        }
        val p = image.planes
        if (p[0].buffer.isReadOnly || p[1].buffer.isReadOnly || p[2].buffer.isReadOnly) {
            overlayReadOnly = true
            main.post { showMessage("Этот телефон не даёт менять кадры камеры: надписи будут только в записи на телефон.") }
            return
        }
        ov.apply(YuvTarget(p[0].buffer, p[0].rowStride, p[1].buffer, p[1].rowStride, p[1].pixelStride,
            p[2].buffer, p[2].rowStride, p[2].pixelStride, image.width, image.height), tt)
    }

    /** Секунды от начала текущей записи для момента [ms] (elapsedRealtime); -1 — запись не идёт. */
    private fun tickerTime(ms: Long): Double {
        val z = tickerZeroMs
        if (z <= 0L || ms < z - 2000) return -1.0
        return max(0L, ms - z) / 1000.0
    }

    /** Эффект CameraX, который рисует надписи в каждый кадр записи в телефон (создаётся один раз). */
    private fun ensureOverlayEffect(): OverlayEffect {
        overlayEffect?.let { return it }
        val thread = overlayThread ?: HandlerThread("vsd-overlay").also { it.start(); overlayThread = it }
        val drawer = OverlayEffectDrawer(applicationContext) { ns ->
            var ms = (ns + sensorClockOffsetNs) / 1_000_000
            val now = SystemClock.elapsedRealtime()
            if (abs(now - ms) > 5_000) ms = now
            tickerTime(ms)
        }
        val effect = OverlayEffect(CameraEffect.VIDEO_CAPTURE, 0, Handler(thread.looper)) { e ->
            Log.w(TAG, "overlay effect", e)
            main.post { onOverlayEffectError() }
        }
        // Ошибка в надписях не должна ни уронить приложение, ни остановить запись: кадр пойдёт без них.
        effect.setOnDrawListener { frame ->
            try { drawer.draw(frame) } catch (e: Throwable) { Log.w(TAG, "overlay draw", e); true }
        }
        overlayEffect = effect
        return effect
    }

    private fun onOverlayEffectError() {
        if (overlayEffectFailed) return
        overlayEffectFailed = true
        pushOverlayState()
        showMessage("Надписи не получилось рисовать при записи в телефон — запись идёт без них. " +
            "При записи на компьютер и на мониторе надписи будут.")
        if (!phoneRecBusy && pcState == PcState.IDLE && !pcBinding && torchTestJob == null) bindUseCases()
    }

    /** Надписи поменяли (здесь, на другом экране или с компьютера). */
    private fun onOverlaySettingsChanged() {
        overlayOn = OverlayStore.anyVisible(this)
        pushOverlayState()
        updateOverlayPreview()
        binding.overlayPreview.invalidate()
        // Эффект для записи в телефон подключается вместе с камерой: включили или выключили надписи —
        // перестраиваем камеру (только когда запись не идёт).
        // Решают выключатели, а не текст: иначе камера перезапускалась бы на первой же букве.
        val want = OverlayStore.anyEnabled() && !overlayEffectFailed
        if (want != overlayEffectBound && cameraProvider != null && !pcBinding && !phoneRecBusy && !isDestroyed &&
            pcState == PcState.IDLE && torchTestJob == null) {
            bindUseCases()
        }
    }

    private fun openOverlaySettings() {
        if (phoneRecBusy || pcState != PcState.IDLE) {
            showMessage("Надписи можно менять, когда запись остановлена.")
            return
        }
        if (overlaySheet?.isShowing == true) return
        overlaySheet = OverlaySettingsPanel.showSheet(this, overlayPicker)
    }

    /** Выбор картинки логотипа и файла шрифта для панели надписей. */
    private val overlayPicker = OverlayPicker(this)

    /** Надписи на экране телефона — в той же области, что и кадр видео. */
    private fun updateOverlayPreview() {
        val res = if (pcBinding) imageAnalysis?.resolutionInfo?.resolution
            else videoCapture?.resolutionInfo?.resolution ?: imageAnalysis?.resolutionInfo?.resolution
        val recPortrait = isPortrait(streamRotation())
        val uiPortrait = isPortrait(currentDisplayRotation())
        if (!overlayOn || res == null || recPortrait != uiPortrait) {
            binding.overlayPreview.setFrame(0, 0)
            return
        }
        val long = max(res.width, res.height)
        val short = min(res.width, res.height)
        if (recPortrait) binding.overlayPreview.setFrame(short, long) else binding.overlayPreview.setFrame(long, short)
    }

    /** Поток анализатора: кадр — в кодировщик (создаётся по первому кадру нужного размера). */
    private fun encodeForPc(image: ImageProxy, ptsUs: Long) {
        var enc = videoEncoder
        if (enc != null && (enc.failed || enc.width != image.width || enc.height != image.height)) {
            if (enc.failed) noteEncoderFailure()
            enc.stop()
            enc = null
            videoEncoder = null
        }
        if (enc == null) {
            // Кодировщик сломался посреди записи (перегрев, его отобрала система): пробуем запустить снова,
            // с ключевого кадра, раз в полсекунды; за 3 с не вышло — останавливаем запись.
            if (encoderFailures > MAX_ENCODER_FAILURES) { onEncoderDead(); return }
            if (encoderFailures > 0 && SystemClock.elapsedRealtime() - encoderFailedAt < 500) return
            enc = startEncoder(image)
            if (enc == null) {
                if (encoderFailures == 0) onEncoderDead() else noteEncoderFailure()
                return
            }
            videoEncoder = enc
            bitrateScale = 1f
            // Пока кодировщик запускался, камера ушла вперёд. Начинаем со следующего, свежего кадра: иначе видео
            // открывалось бы на мгновение застывшей картинкой.
            return
        }
        adaptBitrate(enc)
        enc.encode(image, ptsUs)
    }

    private fun noteEncoderFailure() {
        val now = SystemClock.elapsedRealtime()
        encoderFailures = if (now - encoderFailedAt < 20_000) encoderFailures + 1 else 1
        encoderFailedAt = now
        Log.w(TAG, "encoder failure $encoderFailures")
    }

    /**
     * Сеть не успевает передавать видео — сжимаем сильнее, пока очередь не разойдётся: запись ненадолго
     * становится чуть мягче, зато в ней нет пропусков.
     */
    private fun adaptBitrate(enc: VideoEncoder) {
        val now = SystemClock.elapsedRealtime()
        val backlog = server.recordingBacklog
        val scale = when {
            backlog > 4L * 1024 * 1024 && now - bitrateChangedAt > 2_000 -> (bitrateScale * 0.7f).coerceAtLeast(0.3f)
            backlog < 256 * 1024 && now - bitrateChangedAt > 8_000 -> (bitrateScale * 1.35f).coerceAtMost(1f)
            else -> return
        }
        if (scale == bitrateScale) return
        bitrateScale = scale
        bitrateChangedAt = now
        enc.setBitrateScale(scale)
        Log.i(TAG, "bitrate x$scale, backlog ${backlog / 1024} KB")
    }

    private fun onEncoderDead() {
        pcEncodeWanted = false
        main.post {
            stopPcRecording(chime = true)
            refuse(0, "Не удалось запустить сжатие видео на телефоне — запись на компьютер остановлена.", hideAfterMs = 0)
        }
    }

    /** Запуск кодировщика: H.265, если его просили и он есть, иначе H.264. */
    private fun startEncoder(image: ImageProxy): VideoEncoder? {
        val w = image.width
        val h = image.height
        val rotation = image.imageInfo.rotationDegrees
        val big = max(w, h) >= 1920
        val wantHevc = pcCodec == Protocol.PC_CODEC_HEVC
        for (hevc in if (wantHevc) listOf(true, false) else listOf(false)) {
            // H.265 при том же качестве обходится примерно на 40 % меньшим потоком.
            val bitrate = when {
                hevc && big -> 6_000_000
                hevc -> 3_000_000
                big -> 10_000_000
                else -> 5_000_000
            }
            val extra = if (hevc) Protocol.VIDEO_HEVC else 0
            val id = pcRecordingId
            val e = VideoEncoder(if (hevc) VideoEncoder.HEVC else VideoEncoder.AVC, w, h, bitrate) { pts, fl, data ->
                server.offerVideo(id, pts, fl or extra, w, h, rotation, data)
            }
            // Посреди записи сжатие не меняем: части в H.265 и H.264 в один файл не склеить.
            if (wantHevc && !hevc && encoderFailures > 0) break
            if (e.start()) {
                if (wantHevc && !hevc) {
                    pcCodec = Protocol.PC_CODEC_H264 // и до конца записи, даже если кодировщик придётся перезапустить
                    main.post { showMessage("Сжатие H.265 не запустилось — запись на компьютер идёт в H.264.") }
                }
                pcVideoSize = "${max(w, h)}×${min(w, h)}, ${if (hevc) "H.265" else "H.264"}"
                return e
            }
        }
        return null
    }

    /**
     * Остановить кодировщик — в потоке анализатора, чтобы не столкнуться с подачей кадра.
     * @param keepRest компьютер сейчас без связи: снятое ждёт его возвращения
     */
    private fun stopEncoder(keepRest: Boolean = false) {
        pcEncodeWanted = false
        val id = pcRecordingId
        try {
            analysisExecutor.execute {
                videoEncoder?.stop()
                videoEncoder = null
                encoderFailures = 0
                server.finishRecording(id, keepRest) // компьютеру досылается всё, что уже снято
            }
        } catch (_: Exception) {}
    }

    @SuppressLint("SetTextI18n")
    @androidx.annotation.OptIn(ExperimentalCamera2Interop::class)
    private fun onCameraBound() {
        val cam = camera ?: return
        val c2 = Camera2CameraInfo.from(cam.cameraInfo)
        hardwareLevel = try {
            when (c2.getCameraCharacteristic(CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL)) {
                CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_LEGACY -> "LEGACY"
                CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_LIMITED -> "LIMITED"
                CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_FULL -> "FULL"
                CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_3 -> "LEVEL_3"
                CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_EXTERNAL -> "EXTERNAL"
                else -> "?"
            }
        } catch (e: Exception) { "?" }
        // Номер камеры — для диагностики (у телефонов несколько задних камер, вспышка обычно у основной).
        try { hardwareLevel += ", id ${c2.cameraId}" } catch (_: Exception) {}
        // Время съёмки кадра нужно компьютеру, чтобы совместить картинку со звуком.
        sensorClockOffsetNs = try {
            if (c2.getCameraCharacteristic(CameraCharacteristics.SENSOR_INFO_TIMESTAMP_SOURCE) ==
                CameraCharacteristics.SENSOR_INFO_TIMESTAMP_SOURCE_REALTIME) 0L
            else SystemClock.elapsedRealtimeNanos() - System.nanoTime()
        } catch (e: Exception) { 0L }

        hasFlash = cam.cameraInfo.hasFlashUnit()
        observedInfo?.let { it.torchState.removeObservers(this); it.cameraState.removeObservers(this); it.zoomState.removeObservers(this) }
        observedInfo = cam.cameraInfo
        // Камеру перезапустили в другом составе — дождёмся её открытия и вернём подсветку.
        cameraOpen = false
        cam.cameraInfo.torchState.observe(this) { state ->
            torchOn = state == TorchState.ON
            refreshUi()
        }

        cam.cameraInfo.zoomState.observe(this) { showZoom(it) }

        cam.cameraInfo.cameraState.observe(this) { state ->
            val err = state.error
            if (err != null) {
                val text = when (err.code) {
                    CameraState.ERROR_CAMERA_IN_USE, CameraState.ERROR_MAX_CAMERAS_IN_USE ->
                        "Камера занята другим приложением. Закройте его — камера переподключится сама."
                    CameraState.ERROR_CAMERA_DISABLED -> "Камера отключена политикой устройства."
                    CameraState.ERROR_DO_NOT_DISTURB_MODE_ENABLED -> "Камера недоступна в режиме «Не беспокоить»."
                    else -> "Ошибка камеры (код ${err.code}). Попробуйте перезапустить режим."
                }
                showMessage(text)
            }
            val open = state.type == CameraState.Type.OPEN
            // Камера переоткрылась (например, после звонка) — возвращаем подсветку и увеличение.
            if (open && !cameraOpen) {
                if (torchWanted) applyTorch(true)
                if (zoomWanted != 1f) cam.cameraControl.setZoomRatio(zoomWanted)
            }
            cameraOpen = open
            refreshUi()
        }

        if (fallbackMode) {
            showMessage("Резервный режим: камера не поддерживает отдельный поток для зрителя. Изображение на планшете будет реже.")
            main.removeCallbacks(fallbackGrabber); main.post(fallbackGrabber)
        }
        refreshUi()
        // Компьютер просил запись, пока камера открывалась.
        if (pcAwaitCamera && pcState == PcState.STARTING) {
            pcAwaitCamera = false
            if (pcHeight > 0) enterPcBinding(pcHeight)
            beginPcCapture.run()
        }
    }

    // ---------------- Увеличение ----------------

    @SuppressLint("ClickableViewAccessibility") // щипок двумя пальцами; кнопка «1×» доступна и без жестов
    private fun setUpZoom() {
        val detector = ScaleGestureDetector(this, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScale(d: ScaleGestureDetector): Boolean {
                setZoom(zoomWanted * d.scaleFactor)
                return true
            }
        })
        binding.root.setOnTouchListener { _, e -> detector.onTouchEvent(e); true }
        binding.btnZoom.setOnClickListener {
            // По кругу: 1× → 2× → 4× → 1×.
            setZoom(when { zoomWanted < 1.95f -> 2f; zoomWanted < 3.95f && (phoneInfo.zoomMax >= 400) -> 4f; else -> 1f })
        }
    }

    private fun setZoom(ratio: Float) {
        val cam = camera ?: return
        val st = cam.cameraInfo.zoomState.value ?: return
        val z = ratio.coerceIn(st.minZoomRatio, max(st.minZoomRatio, st.maxZoomRatio))
        if (z == zoomWanted) return
        zoomWanted = z
        cam.cameraControl.setZoomRatio(z)
    }

    private fun showZoom(st: ZoomState) {
        val now = (st.zoomRatio * 100).roundToInt()
        phoneInfo = phoneInfo.copy(zoom = now, zoomMin = ceil(st.minZoomRatio * 100).toInt(), zoomMax = floor(st.maxZoomRatio * 100).toInt())
        binding.btnZoom.isVisible = phoneInfo.canZoom
        binding.btnZoom.text = PhoneInfo.formatZoom(now)
        sendInfo()
    }

    /** Резервный режим: ~10 раз в секунду берём снимок экрана предпросмотра. */
    private val fallbackGrabber = object : Runnable {
        override fun run() {
            if (!fallbackMode) return
            if (server.wantsFrame() && !fallbackEncoding) {
                val bmp = binding.previewView.bitmap
                if (bmp != null) {
                    fallbackEncoding = true
                    // Снимок экрана повёрнут так же, как экран; доворачиваем до ориентации записи.
                    val rotation = (deviceDegrees(streamRotation()) + surfaceDegrees(currentDisplayRotation())) % 360
                    val captureMs = SystemClock.elapsedRealtime()
                    fallbackExecutor.execute {
                        try {
                            val maxSide = 960f
                            val scale = minOf(1f, maxSide / maxOf(bmp.width, bmp.height))
                            val scaled = if (scale < 1f)
                                bmp.scale((bmp.width * scale).toInt(), (bmp.height * scale).toInt())
                            else bmp
                            server.offerFrame(fallbackEncoder.encode(scaled), rotation, captureMs)
                        } catch (e: Exception) {
                            Log.w(TAG, "fallback encode", e)
                        } finally {
                            fallbackEncoding = false
                        }
                    }
                }
            }
            main.postDelayed(this, 100)
        }
    }

    // ---------------- Подключение монитора по QR-коду (см. QrPair) ----------------

    /** Камера ищет QR-код на экране монитора. */
    @Volatile private var scanning = false
    /** Кадр ещё разбирается; [qrReader] и [qrLuma] тогда заняты. */
    private val qrBusy = AtomicBoolean(false)
    private val qrReader = QrReader()
    private var qrLuma = ByteArray(0)
    private var qrAt = 0L
    private val caller by lazy { PairCaller(this) }
    /** Адреса монитора, код которого считали и которого сейчас зовём; пусто — не зовём. */
    private var calledHosts = emptyList<String>()
    private val scanBack = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() = setScanning(false)
    }

    private fun setScanning(on: Boolean) {
        if (scanning == on) return
        scanning = on
        scanBack.isEnabled = on
        binding.scanPanel.isVisible = on
        binding.overlay.isVisible = !on
        binding.overlayPreview.isVisible = !on
        binding.txtScan.setText(R.string.scan_hint)
        main.removeCallbacks(scanScreen)
        if (on && fallbackMode) main.post(scanScreen)
    }

    /** Поток анализатора: копия кадра — на разбор в другой поток, чтобы картинка у зрителей не замирала. */
    private fun scan(image: ImageProxy, now: Long) {
        if (!qrBusy.compareAndSet(false, true)) return
        qrAt = now
        val plane = image.planes[0]
        // Размеры запоминаем сейчас: когда до них дойдёт другой поток, кадр уже вернётся камере.
        val (stride, w, h) = Triple(plane.rowStride, image.width, image.height)
        if (qrLuma.size != stride * h) qrLuma = ByteArray(stride * h)
        val buffer = plane.buffer.duplicate().apply { rewind() }
        buffer.get(qrLuma, 0, min(qrLuma.size, buffer.remaining()))
        readQr { qrReader.read(qrLuma, stride, w, h) }
    }

    /** Резервный режим: отдельных кадров камеры нет, ищем код на снимке экрана предпросмотра. */
    private val scanScreen = object : Runnable {
        override fun run() {
            if (!scanning) return
            main.postDelayed(this, QR_INTERVAL_MS)
            val bmp = binding.previewView.bitmap ?: return
            if (!qrBusy.compareAndSet(false, true)) return
            readQr {
                val pixels = IntArray(bmp.width * bmp.height)
                bmp.getPixels(pixels, 0, bmp.width, 0, 0, bmp.width, bmp.height)
                qrReader.read(pixels, bmp.width, bmp.height)
            }
        }
    }

    private fun readQr(read: () -> String?) {
        try {
            fallbackExecutor.execute {
                try {
                    read()?.let { text -> main.post { onQrRead(text) } }
                } catch (e: Throwable) { // и нехватка памяти: попробуем на следующем кадре
                    Log.w(TAG, "qr", e)
                } finally {
                    qrBusy.set(false)
                }
            }
        } catch (_: Exception) { qrBusy.set(false) } // экран закрывают
    }

    private fun onQrRead(text: String) {
        if (!scanning) return
        val code = QrPair.parse(text)
        if (code == null) {
            binding.txtScan.setText(R.string.scan_other)
            return
        }
        setScanning(false)
        binding.root.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        if (addresses?.isEmpty() == true) {
            showMessage("Телефон не в сети. Подключите его к той же сети Wi‑Fi, что и монитор, и считайте код ещё раз.", hideAfterMs = 15_000)
            return
        }
        calledHosts = code.hosts
        server.invite(code.key)
        caller.start(code)
        main.removeCallbacks(callFailed)
        main.postDelayed(callFailed, CALL_MS)
        showMessage("Код считан, подключаю монитор…")
    }

    private fun stopCalling() {
        calledHosts = emptyList()
        main.removeCallbacks(callFailed)
        caller.stop()
        server.invite("")
    }

    private fun onCalledCame(name: String) {
        stopCalling()
        showMessage(if (name.isEmpty()) "Монитор подключён." else "Монитор «$name» подключён.", hideAfterMs = 6_000)
    }

    private val callFailed = Runnable {
        stopCalling()
        showMessage("Монитор не ответил. Проверьте, что он и телефон в одной сети Wi‑Fi, и считайте код ещё раз. " +
            "Можно и без кода: введите на мониторе адрес телефона.", hideAfterMs = 20_000)
    }

    // ---------------- Ориентация ----------------

    /** Ориентация, в которой сейчас идут кадры зрителю и пойдёт запись. */
    private fun streamRotation() = if (rotationFrozen) recordRotation else targetSurfaceRotation

    private fun currentDisplayRotation(): Int =
        binding.previewView.display?.rotation ?: ContextCompat.getDisplayOrDefault(this).rotation

    /** Экран повернулся (интерфейс следует за телефоном) — сообщаем предпросмотру. */
    private val displayListener = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(displayId: Int) = Unit
        override fun onDisplayRemoved(displayId: Int) = Unit
        override fun onDisplayChanged(displayId: Int) {
            val d = binding.previewView.display ?: return
            if (d.displayId == displayId) preview?.targetRotation = d.rotation
        }
    }

    /** Запоминаем, как держат телефон в начале записи: до её конца ориентация видео не меняется. */
    private fun freezeRotation() {
        if (rotationFrozen) return
        recordRotation = targetSurfaceRotation
        rotationFrozen = true
        imageAnalysis?.targetRotation = recordRotation
        videoCapture?.targetRotation = recordRotation
    }

    private fun unfreezeRotationIfIdle() {
        if (phoneRecBusy || pcState != PcState.IDLE) return
        rotationFrozen = false
        mismatchSince = 0
        orientationMismatch = false
        imageAnalysis?.targetRotation = targetSurfaceRotation
        videoCapture?.targetRotation = targetSurfaceRotation
    }

    private fun isPortrait(rotation: Int) = rotation == Surface.ROTATION_0 || rotation == Surface.ROTATION_180

    // ---------------- Подсветка ----------------

    private val prefs by lazy { getSharedPreferences("camera", MODE_PRIVATE) }

    /**
     * Способ включения фонарика. Подбирается «Проверкой подсветки» и запоминается:
     *  A — штатный enableTorch() CameraX (по умолчанию);
     *  B — A + назначение кадра «предпросмотр» (CONTROL_CAPTURE_INTENT = PREVIEW);
     *  C — A + назначение кадра «видеозапись» (CONTROL_CAPTURE_INTENT = VIDEO_RECORD).
     * (Режим вспышки и экспозицию в этой версии CameraX задаёт она сама: прямые параметры
     * FLASH_MODE/AE_MODE через Camera2 она перекрывает — проверено на эмуляторе.)
     */
    private var torchWay = "A"

    /** Номер задней камеры, выбранный проверкой подсветки (null — камера по умолчанию). */
    private var preferredCameraId: String? = null

    private fun setTorch(on: Boolean, viewer: Int = -1) {
        if (torchTestJob != null) {
            if (viewer > 0) refuse(viewer, "На телефоне идёт проверка подсветки — подождите полминуты.")
            return
        }
        if (on && !hasFlash) {
            refuse(viewer, if (camera == null) "Камера ещё не готова." else "У задней камеры этого телефона нет вспышки — подсветка недоступна.")
            torchWanted = false
            refreshUi()
            return
        }
        torchWanted = on
        torchRetried = false
        torchWarned = false
        if (cameraOpen) applyTorch(on)
        refreshUi()
    }

    private fun maxTorchStrength(cam: Camera): Int =
        if (cam.cameraInfo.isTorchStrengthSupported) cam.cameraInfo.maxTorchStrengthLevel else 0

    /**
     * Включает/выключает фонарик выбранным способом (см. [torchWay]). Дополнительно:
     * яркость фонарика — на максимум (Android 15+, если телефон её регулирует).
     */
    @androidx.annotation.OptIn(ExperimentalCamera2Interop::class)
    private fun applyTorch(on: Boolean) {
        val cam = camera ?: return
        val control = cam.cameraControl
        torchAppliedAt = SystemClock.elapsedRealtime()
        val maxStrength = maxTorchStrength(cam)
        if (on && maxStrength >= 1) {
            try {
                @SuppressLint("Range") // maxStrength >= 1 проверено строкой выше
                control.setTorchStrengthLevel(maxStrength)
            } catch (e: Exception) {
                Log.w(TAG, "setTorchStrengthLevel", e)
            }
        }
        val future = control.enableTorch(on)
        future.addListener({
            try {
                future.get()
            } catch (e: Exception) {
                Log.w(TAG, "enableTorch($on)", e)
                val replaced = e.cause is CameraControl.OperationCanceledException // её сменила следующая команда
                if (on && torchWanted && cameraOpen && !replaced) {
                    showMessage("Не удалось включить подсветку. Возможно, телефон перегрелся или батарея почти разряжена.")
                }
            }
        }, ContextCompat.getMainExecutor(this))
        try {
            val c2 = Camera2CameraControl.from(control)
            val options = if (on) torchOptions(torchWay, maxStrength) else null
            if (options != null) c2.setCaptureRequestOptions(options) else c2.clearCaptureRequestOptions()
        } catch (e: Exception) {
            Log.w(TAG, "Camera2 torch options", e)
        }
    }

    /** Дополнительные параметры кадра Camera2 для способа [way] (null — без них, способ A). */
    @androidx.annotation.OptIn(ExperimentalCamera2Interop::class)
    private fun torchOptions(way: String, maxStrength: Int): CaptureRequestOptions? {
        val intent = when (way) {
            "B" -> CaptureRequest.CONTROL_CAPTURE_INTENT_PREVIEW
            "C" -> CaptureRequest.CONTROL_CAPTURE_INTENT_VIDEO_RECORD
            else -> return null
        }
        val b = CaptureRequestOptions.Builder()
            .setCaptureRequestOption(CaptureRequest.CONTROL_CAPTURE_INTENT, intent)
            .setCaptureRequestOption(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
            .setCaptureRequestOption(CaptureRequest.FLASH_MODE, CaptureRequest.FLASH_MODE_TORCH)
        if (Build.VERSION.SDK_INT >= 35 && maxStrength >= 1) {
            b.setCaptureRequestOption(CaptureRequest.FLASH_STRENGTH_LEVEL, maxStrength)
        }
        return b.build()
    }

    /** Последний ответ камеры о вспышке и экспозиции (обновляется на каждом кадре). */
    private class FlashReport(
        val requestMode: Int?, val mode: Int?, val state: Int?, val aeMode: Int?, val strength: Int?,
        val intent: Int?,
    )
    @Volatile private var flashReport: FlashReport? = null
    /** Счётчик ответов камеры — чтобы при проверке ждать именно новые кадры. */
    @Volatile private var reportSeq = 0L
    private var torchAppliedAt = 0L
    private var torchRetried = false
    private var torchWarned = false

    private val flashMonitor = object : CameraCaptureSession.CaptureCallback() {
        override fun onCaptureCompleted(session: CameraCaptureSession, request: CaptureRequest, result: TotalCaptureResult) {
            flashReport = FlashReport(
                requestMode = request.get(CaptureRequest.FLASH_MODE),
                mode = result.get(CaptureResult.FLASH_MODE),
                state = result.get(CaptureResult.FLASH_STATE),
                aeMode = result.get(CaptureResult.CONTROL_AE_MODE),
                strength = if (Build.VERSION.SDK_INT >= 35) result.get(CaptureResult.FLASH_STRENGTH_LEVEL) else null,
                intent = request.get(CaptureRequest.CONTROL_CAPTURE_INTENT),
            )
            reportSeq++ // пишет только поток камеры
        }
    }

    /**
     * Подсветку включили больше 1,5 с назад, а камера сообщает, что фонарик не горит.
     * Только в этом случае на экране появляются подробности и кнопка «Проверить подсветку».
     */
    private fun torchProblem(): Boolean =
        torchWanted && cameraOpen && flashFired() == false &&
            SystemClock.elapsedRealtime() - torchAppliedAt > 1500

    /** Горит ли фонарик по словам самой камеры (null — камера не сообщает). */
    private fun flashFired(): Boolean? {
        val s = flashReport?.state ?: return null
        return s == CaptureResult.FLASH_STATE_FIRED || s == CaptureResult.FLASH_STATE_PARTIAL
    }

    /**
     * Раз в полсекунды: если подсветку включили, а камера через 1,5 с сообщает, что фонарик
     * не горит, — один раз выключаем и включаем заново; не помогло — предлагаем проверку.
     */
    private fun checkTorch(now: Long) {
        if (torchTestJob != null) return
        if (!torchWanted || !cameraOpen || torchAppliedAt == 0L || now - torchAppliedAt < 1500) return
        if (flashFired() != false) return
        if (!torchRetried) {
            torchRetried = true
            Log.w(TAG, "torch requested but camera reports not fired — retrying")
            applyTorch(false)
            main.postDelayed({ if (torchWanted && cameraOpen) applyTorch(true) }, 400)
        } else if (!torchWarned) {
            torchWarned = true
            showMessage("Камера сообщает, что фонарик не горит. Нажмите «Проверить подсветку» — " +
                "приложение само переберёт способы включения и запомнит рабочий (около минуты).")
            refreshUi()
        }
    }

    private fun describeFlash(): String {
        val r = flashReport ?: return "камера ещё не ответила"
        val mode = when (r.mode) {
            CaptureResult.FLASH_MODE_TORCH -> "фонарик (TORCH)"
            CaptureResult.FLASH_MODE_SINGLE -> "вспышка (SINGLE)"
            CaptureResult.FLASH_MODE_OFF -> "выключен (OFF)"
            null -> "нет данных"
            else -> "код ${r.mode}"
        }
        val sb = StringBuilder("режим $mode, вспышка ${flashStateWord(r.state)}, AE=${r.aeMode ?: "?"}, запрос=${r.requestMode ?: "?"}")
        val info = camera?.cameraInfo
        if (info != null && info.isTorchStrengthSupported) {
            sb.append(", яркость ${r.strength ?: info.torchStrengthLevel.value ?: "?"} из ${info.maxTorchStrengthLevel}")
        }
        sb.append(", назн=${r.intent ?: "?"}, способ $torchWay")
        return sb.toString()
    }

    private fun flashStateWord(state: Int?) = when (state) {
        CaptureResult.FLASH_STATE_FIRED -> "ГОРИТ"
        CaptureResult.FLASH_STATE_PARTIAL -> "горит частично"
        CaptureResult.FLASH_STATE_READY -> "не горит (READY)"
        CaptureResult.FLASH_STATE_CHARGING -> "заряжается"
        CaptureResult.FLASH_STATE_UNAVAILABLE -> "недоступна"
        null -> "нет данных"
        else -> "код $state"
    }

    // ---------------- Проверка подсветки ----------------
    //
    // Перебирает способы включения фонарика и смотрит, что ответит сама камера (FLASH_STATE):
    //  A, B, C — без перезапуска камеры: штатный способ CameraX и он же с другим назначением кадра;
    //  D, E, F, G — CameraX с перезапуском камеры в другом составе;
    //  H, I — камера открывается напрямую через Camera2, БЕЗ CameraX, только предпросмотр
    //         (так видно, умеет ли этот телефон вообще включать фонарик из приложения);
    //  J — системный фонарик (как из шторки) поверх открытой камеры.

    private var torchTestJob: Job? = null
    private var torchTestStep = ""
    /** Итог проверки — короткая строка, которую легко переписать. */
    private var torchTestSummary: String? = null

    @androidx.annotation.OptIn(ExperimentalCamera2Interop::class)
    private fun selectorFor(id: String): CameraSelector = CameraSelector.Builder()
        .addCameraFilter { infos -> infos.filter { Camera2CameraInfo.from(it).cameraId == id } }
        .build()

    /** Задняя камера: выбранная проверкой подсветки (если она доступна) или камера по умолчанию. */
    @androidx.annotation.OptIn(ExperimentalCamera2Interop::class)
    private fun backSelector(): CameraSelector {
        val id = preferredCameraId ?: return CameraSelector.DEFAULT_BACK_CAMERA
        val provider = cameraProvider ?: return CameraSelector.DEFAULT_BACK_CAMERA
        val available = try {
            provider.availableCameraInfos.any { Camera2CameraInfo.from(it).cameraId == id }
        } catch (e: Exception) { false }
        return if (available) selectorFor(id) else CameraSelector.DEFAULT_BACK_CAMERA
    }

    @androidx.annotation.OptIn(ExperimentalCamera2Interop::class)
    private fun currentCameraId(): String? = try {
        camera?.let { Camera2CameraInfo.from(it.cameraInfo).cameraId }
    } catch (e: Exception) { null }

    /** Задние камеры телефона: номер и есть ли у неё вспышка (по данным Android). */
    private fun backCameras(): List<Pair<String, Boolean>> = try {
        val cm = getSystemService(CAMERA_SERVICE) as CameraManager
        cm.cameraIdList.mapNotNull { id ->
            val ch = cm.getCameraCharacteristics(id)
            if (ch.get(CameraCharacteristics.LENS_FACING) != CameraCharacteristics.LENS_FACING_BACK) null
            else id to (ch.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true)
        }
    } catch (e: Exception) { emptyList() }

    /** Другая задняя камера со вспышкой, которую умеет открыть CameraX. */
    @androidx.annotation.OptIn(ExperimentalCamera2Interop::class)
    private fun otherFlashCameraId(current: String?): String? {
        val cx = try {
            cameraProvider?.availableCameraInfos?.map { Camera2CameraInfo.from(it).cameraId }?.toSet()
        } catch (e: Exception) { null } ?: return null
        return backCameras().firstOrNull { it.second && it.first != current && it.first in cx }?.first
    }

    private fun startTorchTest() {
        if (torchTestJob != null) return
        if (phoneRecBusy || pcState != PcState.IDLE) {
            showMessage("Сначала остановите запись: во время проверки камера несколько раз перезапускается.")
            return
        }
        if (camera == null || !hasFlash) {
            showMessage("Камера ещё не готова.")
            return
        }
        torchTestJob = lifecycleScope.launch {
            try {
                runTorchTest()
            } finally {
                torchTestJob = null
                torchTestStep = ""
                refreshUi()
            }
        }
        refreshUi()
    }

    private suspend fun runTorchTest() {
        val keepWanted = torchWanted
        torchWanted = false
        torchWarned = false
        val results = LinkedHashMap<String, String>()
        val camerasText = backCameras().joinToString(" ") { if (it.second) "${it.first}*" else it.first }
        val usedId = currentCameraId()
        val otherId = otherFlashCameraId(usedId)
        val total = 10
        fun step(w: String, n: Int, what: String) {
            torchTestStep = "способ $w ($n из $total)"
            showMessage("Проверка подсветки: $torchTestStep — $what. Не трогайте телефон, картинка может мигать или пропадать.")
            refreshUi()
        }
        try {
            step("A", 1, "штатный способ"); results["A"] = trySoftWay("A")
            step("B", 2, "назначение «предпросмотр»"); results["B"] = trySoftWay("B")
            step("C", 3, "назначение «видеозапись»"); results["C"] = trySoftWay("C")
            step("D", 4, "без потока для зрителя"); results["D"] = tryRebindWay("D", otherId)
            step("E", 5, "только предпросмотр"); results["E"] = tryRebindWay("E", otherId)
            step("F", 6, "фонарик с первого кадра"); results["F"] = tryRebindWay("F", otherId)
            step("G", 7, "другая задняя камера"); results["G"] = tryRebindWay("G", otherId)
            // Дальше камера открывается без CameraX — сначала полностью отпускаем её.
            cameraProvider?.unbindAll()
            camera = null
            cameraOpen = false
            val id = usedId ?: backCameras().firstOrNull { it.second }?.first
            step("H", 8, "напрямую, режим «предпросмотр»")
            results["H"] = if (id == null) "—" else tryRawCamera2(id, CameraDevice.TEMPLATE_PREVIEW, systemTorch = false)
            step("I", 9, "напрямую, режим «видеозапись»")
            results["I"] = if (id == null) "—" else tryRawCamera2(id, CameraDevice.TEMPLATE_RECORD, systemTorch = false)
            step("J", 10, "системный фонарик")
            results["J"] = if (id == null) "—" else tryRawCamera2(id, CameraDevice.TEMPLATE_PREVIEW, systemTorch = true)
        } finally {
            // Возвращаем обычную работу камеры (даже если проверку прервали).
            withContext(NonCancellable) {
                torchTestStep = "возврат к обычной работе"
                cameraProvider?.unbindAll()
                bindUseCases()
            }
        }

        val summary = buildString {
            append(results.entries.joinToString(" ") { "${it.key}-${it.value}" })
            append("; камеры $camerasText (выбрана ${usedId ?: "?"})")
            append("; ${Build.MODEL}, Android ${Build.VERSION.RELEASE}, v${BuildConfig.VERSION_NAME}")
        }
        torchTestSummary = summary
        Log.i(TAG, "torch test: $summary")

        val workingWay = listOf("A", "B", "C").firstOrNull { results[it] == OK }
        val verdict = when {
            workingWay != null -> {
                torchWay = workingWay
                prefs.edit { putString(KEY_TORCH_WAY, workingWay) }
                "Найден рабочий способ $workingWay — он сохранён, подсветка будет включаться им."
            }
            results["G"] == OK && otherId != null -> {
                preferredCameraId = otherId
                prefs.edit { putString(KEY_CAMERA_ID, otherId) }
                cameraProvider?.unbindAll()
                bindUseCases()
                "Фонарик работает с задней камерой $otherId — приложение теперь использует её."
            }
            results.values.any { it == OK } ->
                "Фонарик загорается только в части способов. Сообщите разработчику строку «Проверка подсветки» вверху экрана — по ней можно сделать исправление."
            else ->
                "Ни один способ не зажёг фонарик. Проверьте, включается ли он из шторки Android; если да — сообщите разработчику строку «Проверка подсветки» вверху экрана."
        }
        showMessage(verdict)
        if (keepWanted) {
            torchWanted = true
            torchRetried = true // повторы уже не нужны
            torchWarned = true
            if (cameraOpen) applyTorch(true)
        }
    }

    /** Выключает фонарик CameraX и снимает дополнительные параметры кадра. */
    @androidx.annotation.OptIn(ExperimentalCamera2Interop::class)
    private fun torchAllOff(cam: Camera) {
        try { cam.cameraControl.enableTorch(false) } catch (_: Exception) {}
        try { Camera2CameraControl.from(cam.cameraControl).clearCaptureRequestOptions() } catch (_: Exception) {}
    }

    private fun stateWord(state: Int?, frames: Long): String = when {
        frames == 0L -> "нет кадров"
        state == CaptureResult.FLASH_STATE_FIRED || state == CaptureResult.FLASH_STATE_PARTIAL -> OK
        state == CaptureResult.FLASH_STATE_READY -> "нет"
        state == CaptureResult.FLASH_STATE_UNAVAILABLE -> "недост"
        state == CaptureResult.FLASH_STATE_CHARGING -> "заряд"
        state == null -> "?"
        else -> "код$state"
    }

    /** Ждёт до [timeoutMs], загорится ли вспышка по ответам камеры (через flashMonitor). */
    private suspend fun waitFlash(timeoutMs: Long): String {
        val start = SystemClock.elapsedRealtime()
        val seq0 = reportSeq
        var last: Int? = null
        while (SystemClock.elapsedRealtime() - start < timeoutMs) {
            delay(100)
            if (reportSeq - seq0 < 3) continue
            last = flashReport?.state
            if (last == CaptureResult.FLASH_STATE_FIRED || last == CaptureResult.FLASH_STATE_PARTIAL) return OK
        }
        return stateWord(last, reportSeq - seq0)
    }

    /** A, B, C: камера не перезапускается. */
    @androidx.annotation.OptIn(ExperimentalCamera2Interop::class)
    private suspend fun trySoftWay(way: String): String {
        val cam = camera ?: return "нет камеры"
        torchAllOff(cam)
        delay(700)
        return try {
            cam.cameraControl.enableTorch(true)
            torchOptions(way, maxTorchStrength(cam))?.let {
                Camera2CameraControl.from(cam.cameraControl).setCaptureRequestOptions(it)
            }
            waitFlash(2500)
        } catch (e: Exception) {
            Log.w(TAG, "torch test $way", e)
            "ошибка"
        } finally {
            torchAllOff(cam)
        }
    }

    /**
     * D, E, F, G: CameraX перезапускает камеру в другом составе.
     *  D — без потока для зрителя (предпросмотр + запись);
     *  E — только предпросмотр;
     *  F — всё как обычно, но фонарик задан с самого первого кадра;
     *  G — другая задняя камера со вспышкой.
     */
    @androidx.annotation.OptIn(ExperimentalCamera2Interop::class)
    private suspend fun tryRebindWay(way: String, otherId: String?): String {
        val provider = cameraProvider ?: return "?"
        val selector = if (way == "G") selectorFor(otherId ?: return "—") else backSelector()
        val ratio169 = ResolutionSelector.Builder()
            .setAspectRatioStrategy(AspectRatioStrategy.RATIO_16_9_FALLBACK_AUTO_STRATEGY)
            .build()
        val pb = Preview.Builder().setResolutionSelector(ratio169)
        val ext = Camera2Interop.Extender(pb).setSessionCaptureCallback(flashMonitor)
        if (way == "F") {
            ext.setCaptureRequestOption(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
            ext.setCaptureRequestOption(CaptureRequest.FLASH_MODE, CaptureRequest.FLASH_MODE_TORCH)
        }
        val pv = pb.build().also {
            it.targetRotation = currentDisplayRotation()
            it.surfaceProvider = binding.previewView.surfaceProvider
        }
        val list = mutableListOf<UseCase>(pv)
        if (way != "E") {
            list += VideoCapture.withOutput(
                Recorder.Builder()
                    .setQualitySelector(QualitySelector.from(Quality.HD, FallbackStrategy.lowerQualityOrHigherThan(Quality.SD)))
                    .build()
            )
        }
        if (way == "F" || way == "G") {
            list += ImageAnalysis.Builder()
                .setResolutionSelector(
                    ResolutionSelector.Builder()
                        .setAspectRatioStrategy(AspectRatioStrategy.RATIO_16_9_FALLBACK_AUTO_STRATEGY)
                        .setResolutionStrategy(ResolutionStrategy(Size(1280, 720), ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER))
                        .build()
                )
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build()
                .also { a -> a.setAnalyzer(analysisExecutor) { it.close() } }
        }
        val cam = try {
            provider.unbindAll()
            provider.bindToLifecycle(this, selector, *list.toTypedArray())
        } catch (e: Exception) {
            Log.w(TAG, "torch test $way bind", e)
            return "ошибка"
        }
        camera = cam
        preview = pv
        videoCapture = null
        imageAnalysis = null
        return try {
            if (way == "F") cam.cameraControl.enableTorch(true)
            // Ждём, пока камера откроется и пойдут кадры.
            val seq0 = reportSeq
            val t0 = SystemClock.elapsedRealtime()
            while (reportSeq - seq0 < 10 && SystemClock.elapsedRealtime() - t0 < 6000) delay(100)
            if (reportSeq - seq0 < 10) return "нет кадров"
            if (way != "F") cam.cameraControl.enableTorch(true)
            waitFlash(2500)
        } catch (e: Exception) {
            Log.w(TAG, "torch test $way", e)
            "ошибка"
        } finally {
            torchAllOff(cam)
        }
    }

    /**
     * H, I, J: камера открывается напрямую через Camera2, без CameraX, с одним потоком
     * предпросмотра. H/I — фонарик через параметры кадра (шаблон «предпросмотр»/«видеозапись»),
     * J — системный фонарик CameraManager.setTorchMode поверх открытой камеры.
     */
    @SuppressLint("MissingPermission") // разрешение на камеру уже выдано — без него сюда не попасть
    private suspend fun tryRawCamera2(id: String, template: Int, systemTorch: Boolean): String {
        val cm = getSystemService(CAMERA_SERVICE) as CameraManager
        val thread = HandlerThread("vsd-torch-test").apply { start() }
        val handler = Handler(thread.looper)
        val executor = Executor { handler.post(it) }
        val size = try {
            val map = cm.getCameraCharacteristics(id).get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            val sizes = map?.getOutputSizes(ImageFormat.PRIVATE) ?: map?.getOutputSizes(SurfaceTexture::class.java)
            sizes?.filter { it.width * it.height <= 1920 * 1080 }?.maxByOrNull { it.width * it.height } ?: Size(1280, 720)
        } catch (e: Exception) { Size(1280, 720) }
        val reader = ImageReader.newInstance(size.width, size.height, ImageFormat.PRIVATE, 4)
        reader.setOnImageAvailableListener({ r -> r.acquireLatestImage()?.close() }, handler)
        var device: CameraDevice? = null
        var session: CameraCaptureSession? = null
        var lastState: Int? = null
        var frames = 0L
        var systemTorchOn = false
        val torchCallback = object : CameraManager.TorchCallback() {
            override fun onTorchModeChanged(cameraId: String, enabled: Boolean) {
                if (cameraId == id && enabled) systemTorchOn = true
            }
        }
        try {
            // CameraX отпускает камеру не мгновенно — пробуем открыть несколько раз.
            for (attempt in 0 until 4) {
                device = openCameraAwait(cm, id, handler)
                if (device != null) break
                delay(700)
            }
            val dev = device ?: return "занята"
            session = createSessionAwait(dev, reader.surface, executor) ?: return "сессия"
            val request = dev.createCaptureRequest(template).apply {
                addTarget(reader.surface)
                set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO)
                set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
                set(CaptureRequest.FLASH_MODE, if (systemTorch) CaptureRequest.FLASH_MODE_OFF else CaptureRequest.FLASH_MODE_TORCH)
            }.build()
            session.setRepeatingRequest(request, object : CameraCaptureSession.CaptureCallback() {
                override fun onCaptureCompleted(s: CameraCaptureSession, r: CaptureRequest, result: TotalCaptureResult) {
                    lastState = result.get(CaptureResult.FLASH_STATE)
                    frames++
                }
            }, handler)
            if (systemTorch) {
                cm.registerTorchCallback(torchCallback, handler)
                delay(500)
                try {
                    cm.setTorchMode(id, true)
                } catch (e: CameraAccessException) {
                    return "отказ"
                }
                delay(2000)
                return if (systemTorchOn) OK else "нет"
            }
            val t0 = SystemClock.elapsedRealtime()
            while (SystemClock.elapsedRealtime() - t0 < 3000) {
                delay(100)
                if (frames > 3 && (lastState == CaptureResult.FLASH_STATE_FIRED || lastState == CaptureResult.FLASH_STATE_PARTIAL)) return OK
            }
            return stateWord(lastState, frames)
        } catch (e: Exception) {
            Log.w(TAG, "raw camera2 torch test", e)
            return "ошибка"
        } finally {
            if (systemTorch) {
                try { cm.setTorchMode(id, false) } catch (_: Exception) {}
                try { cm.unregisterTorchCallback(torchCallback) } catch (_: Exception) {}
            }
            try { session?.close() } catch (_: Exception) {}
            try { device?.close() } catch (_: Exception) {}
            reader.close()
            thread.quitSafely()
            delay(500)
        }
    }

    @SuppressLint("MissingPermission")
    private suspend fun openCameraAwait(cm: CameraManager, id: String, handler: Handler): CameraDevice? =
        suspendCancellableCoroutine { cont ->
            try {
                cm.openCamera(id, object : CameraDevice.StateCallback() {
                    override fun onOpened(d: CameraDevice) {
                        if (cont.isActive) cont.resumeWith(Result.success(d)) else d.close()
                    }
                    override fun onDisconnected(d: CameraDevice) {
                        d.close()
                        if (cont.isActive) cont.resumeWith(Result.success(null))
                    }
                    override fun onError(d: CameraDevice, error: Int) {
                        d.close()
                        if (cont.isActive) cont.resumeWith(Result.success(null))
                    }
                }, handler)
            } catch (e: Exception) {
                if (cont.isActive) cont.resumeWith(Result.success(null))
            }
        }

    private suspend fun createSessionAwait(device: CameraDevice, surface: Surface, executor: Executor): CameraCaptureSession? =
        suspendCancellableCoroutine { cont ->
            try {
                val config = SessionConfiguration(
                    SessionConfiguration.SESSION_REGULAR, listOf(OutputConfiguration(surface)), executor,
                    object : CameraCaptureSession.StateCallback() {
                        override fun onConfigured(s: CameraCaptureSession) {
                            if (cont.isActive) cont.resumeWith(Result.success(s)) else s.close()
                        }
                        override fun onConfigureFailed(s: CameraCaptureSession) {
                            if (cont.isActive) cont.resumeWith(Result.success(null))
                        }
                    },
                )
                device.createCaptureSession(config)
            } catch (e: Exception) {
                if (cont.isActive) cont.resumeWith(Result.success(null))
            }
        }

    // ---------------- Запись в память телефона ----------------

    /**
     * Не получилось: причину показываем на телефоне и у зрителя, который прислал команду
     * ([viewer] 0 — у всех зрителей, -1 — только на телефоне).
     */
    private fun refuse(viewer: Int, text: String, hideAfterMs: Long = 15_000) {
        showMessage(text, hideAfterMs)
        server.notice(viewer, text)
    }

    /** @param viewer зритель, который попросил начать запись; -1 — кнопка на телефоне. */
    private fun requestPhoneRecording(viewer: Int = -1) {
        if (phoneRecBusy) {
            if (recStopping) refuse(viewer, "Предыдущая запись ещё сохраняется — подождите пару секунд.")
            return
        }
        val refusal = when {
            torchTestJob != null -> "Идёт проверка подсветки — подождите полминуты."
            pcState == PcState.SUSPENDED ->
                "Телефон ещё ждёт компьютер, с которым пропала связь во время записи (не дольше 30 с)."
            pcState != PcState.IDLE -> "Идёт запись на компьютер. Остановите её в программе на компьютере."
            videoCapture == null || !cameraOpen -> "Камера ещё не готова."
            else -> null
        }
        if (refusal != null) {
            refuse(viewer, refusal)
            return
        }
        // Сначала тихий сигнал, потом запись: так сигнал не попадает в видео.
        recStarting = true
        freezeRotation()
        chimes.playStart()
        refreshUi()
        main.postDelayed(beginPhoneRecording, ChimePlayer.PRE_ROLL_MS)
    }

    private val beginPhoneRecording = Runnable {
        val started = startRecordingNow()
        recStarting = false // только теперь: «занято» не должно пропадать ни на миг
        if (!started) unfreezeRotationIfIdle()
        refreshUi()
    }

    private fun cancelPhoneRecordingStart() {
        if (!recStarting) return
        main.removeCallbacks(beginPhoneRecording)
        recStarting = false
        unfreezeRotationIfIdle()
        refreshUi()
    }

    private fun stopPhoneRecording() {
        if (recStarting) {
            cancelPhoneRecordingStart()
            return
        }
        val r = recording ?: return
        if (recStopping) return
        recStopping = true
        recordingStoppedAt = SystemClock.elapsedRealtime()
        r.stop()
        refreshUi()
        // Состояние сбросится в событии Finalize, когда файл будет дописан.
    }

    /** @return true, если запись запущена. */
    private fun startRecordingNow(): Boolean {
        val video = videoCapture ?: return false
        if (recording != null) return false
        video.targetRotation = recordRotation
        recAudioProblem = false
        recAudioLost = false

        val name = "VSD_" + SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date())
        val values = ContentValues().apply {
            put(MediaStore.Video.Media.DISPLAY_NAME, name)
            put(MediaStore.Video.Media.MIME_TYPE, "video/mp4")
            put(MediaStore.Video.Media.RELATIVE_PATH, "Movies/VideoStreamDevice")
        }
        val output = MediaStoreOutputOptions.Builder(contentResolver, MediaStore.Video.Media.EXTERNAL_CONTENT_URI)
            .setContentValues(values)
            .build()

        return try {
            var pending = video.output.prepareRecording(this, output)
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                pending = pending.withAudioEnabled()
                audioGranted = true
            } else {
                audioGranted = false
            }
            recording = pending.start(ContextCompat.getMainExecutor(this)) { event -> onRecordEvent(event, name) }
            true
        } catch (e: Exception) {
            Log.e(TAG, "start recording", e)
            refuse(0, "Не удалось начать запись: ${e.message}", hideAfterMs = 0)
            false
        }
    }

    private fun onRecordEvent(event: VideoRecordEvent, name: String) {
        when (event) {
            is VideoRecordEvent.Start -> {
                isRecording = true
                recordingStartedAt = SystemClock.elapsedRealtime()
                tickerZeroMs = recordingStartedAt
                hideMessage()
                // У некоторых телефонов запуск записи гасит фонарик — включаем обратно.
                if (torchWanted && !torchOn) applyTorch(true)
                checkRecordingAudio(event)
                refreshUi()
                binding.overlayPreview.invalidate() // бегущая строка пошла
            }
            is VideoRecordEvent.Finalize -> {
                isRecording = false
                recStopping = false
                recording = null
                if (pcState == PcState.IDLE) tickerZeroMs = 0L
                val stats = event.recordingStats
                val sec = stats.recordedDurationNanos / 1_000_000_000
                if (sec >= 10) recordBytesPerSec = (stats.numBytesRecorded / sec).coerceIn(500_000L, 20_000_000L)
                if (isDestroyed) return // экран закрыли, пока дописывался файл: сам файл уже сохранён
                infoAt = 0 // место в памяти изменилось
                chimes.playStop()
                if (event.hasError() && event.error != VideoRecordEvent.Finalize.ERROR_NONE) {
                    val why = when (event.error) {
                        VideoRecordEvent.Finalize.ERROR_INSUFFICIENT_STORAGE -> "недостаточно места в памяти"
                        VideoRecordEvent.Finalize.ERROR_SOURCE_INACTIVE -> "камера была закрыта"
                        VideoRecordEvent.Finalize.ERROR_NO_VALID_DATA -> "нет данных (слишком короткая запись)"
                        VideoRecordEvent.Finalize.ERROR_ENCODING_FAILED -> "ошибка кодировщика"
                        VideoRecordEvent.Finalize.ERROR_FILE_SIZE_LIMIT_REACHED -> "достигнут предельный размер файла"
                        VideoRecordEvent.Finalize.ERROR_INVALID_OUTPUT_OPTIONS -> "не удалось создать файл"
                        VideoRecordEvent.Finalize.ERROR_RECORDER_ERROR -> "сбой записи — попробуйте ещё раз"
                        else -> "неизвестная ошибка (код ${event.error})"
                    }
                    val saved = stats.numBytesRecorded > 0 && event.error != VideoRecordEvent.Finalize.ERROR_NO_VALID_DATA &&
                        event.error != VideoRecordEvent.Finalize.ERROR_INVALID_OUTPUT_OPTIONS
                    refuse(0, "Запись остановлена: $why." +
                        if (saved) " Записанная часть сохранена: Фильмы/VideoStreamDevice/$name.mp4" else "", hideAfterMs = 0)
                } else {
                    showMessage("Сохранено: Фильмы/VideoStreamDevice/$name.mp4" +
                        if (!audioGranted) " (без звука)" else if (recAudioLost) " (часть записи — без звука)" else "")
                }
                unfreezeRotationIfIdle()
                // Надписи меняли во время записи — подключаем или отключаем их эффект сейчас.
                onOverlaySettingsChanged()
                refreshUi()
            }
            is VideoRecordEvent.Status -> checkRecordingAudio(event)
            else -> Unit
        }
    }

    /** Камера пишет видео и без звука, если микрофон занят или отключён, — об этом нужно сказать сразу. */
    private fun checkRecordingAudio(event: VideoRecordEvent) {
        val state = event.recordingStats.audioStats.audioState
        val problem = state == AudioStats.AUDIO_STATE_SOURCE_SILENCED || state == AudioStats.AUDIO_STATE_SOURCE_ERROR ||
            state == AudioStats.AUDIO_STATE_ENCODER_ERROR
        if (problem == recAudioProblem || (!problem && state != AudioStats.AUDIO_STATE_ACTIVE)) return
        recAudioProblem = problem
        if (problem) {
            recAudioLost = true
            refuse(0, "Микрофон занят другим приложением или отключён в настройках: видео пишется без звука.", hideAfterMs = 0)
        } else refuse(0, "Микрофон снова работает.")
        refreshUi()
    }

    // ---------------- Запись на компьютер ----------------

    private fun onPcRecordCommand(viewer: Int, value: Long) {
        // Действие, высота кадра (0 — старый компьютер: запись из кадров JPEG) и сжатие — см. Protocol.MSG_PC_RECORD.
        val action = Protocol.pcAction(value)
        val height = Protocol.pcHeight(value)
        val codec = Protocol.pcCodec(value)
        when (action) {
            1 -> {
                if (pcState == PcState.STARTING || pcState == PcState.ACTIVE) {
                    if (viewer != pcViewer) server.notice(viewer, "Телефон уже передаёт запись на другой компьютер.")
                    return
                }
                val refusal = when {
                    phoneRecBusy -> "Компьютер просит начать запись, но уже идёт запись на телефоне."
                    torchTestJob != null -> "Идёт проверка подсветки — запись на компьютер можно начать после неё."
                    else -> null
                }
                if (refusal != null) {
                    refuse(viewer, refusal)
                    return
                }
                // Прошлую запись компьютер бросил (связь пропадала): новая — в нынешней ориентации.
                if (pcState == PcState.SUSPENDED) { mic.stop(); stopEncoder(); rotationFrozen = false }
                main.removeCallbacks(pcSuspendTimeout)
                main.removeCallbacks(dropPcRest)
                pcStoppedAt = 0L
                pcState = PcState.STARTING
                pcViewer = viewer
                pcHeight = height
                pcCodec = codec
                freezeRotation()
                chimes.playStart()
                // Пока звучит сигнал, камера перестраивается под нужный размер кадра.
                if (height > 0 && camera != null && (!pcBinding || pcBoundHeight != height)) enterPcBinding(height)
                main.postDelayed(beginPcCapture, ChimePlayer.PRE_ROLL_MS)
            }
            2 -> {
                // Компьютер переподключился и продолжает ту же запись — без сигнала.
                if (pcState == PcState.IDLE && pcStoppedAt != 0L && SystemClock.elapsedRealtime() - pcStoppedAt < PC_STOPPED_MS) {
                    // Эту запись остановил человек у телефона: досылаем снятое, но съёмку сами не возобновляем.
                    if (server.resumeRecording(viewer)) {
                        main.removeCallbacks(dropPcRest)
                        main.postDelayed(dropPcRest, PC_SUSPEND_MS)
                        showMessage("Компьютер вернулся на связь и получает остаток записи.", hideAfterMs = 6_000)
                    }
                    server.notice(viewer, "Запись остановили на телефоне.")
                    return
                }
                if (pcState == PcState.ACTIVE && viewer != pcViewer && server.hasPartOfRecording(viewer)) {
                    // Он вернулся с другим адресом (кабель → Wi‑Fi) раньше, чем закрылось старое подключение.
                    pcViewer = viewer
                    server.resumeRecording(viewer)
                    return
                }
                if (phoneRecBusy || torchTestJob != null || pcState == PcState.ACTIVE || pcState == PcState.STARTING) {
                    if (viewer != pcViewer) server.notice(viewer, "Телефон занят другой записью.")
                    return
                }
                main.removeCallbacks(pcSuspendTimeout)
                pcViewer = viewer
                if (pcState == PcState.SUSPENDED) {
                    // Телефон всё это время снимал: досылаем накопленное.
                    if (!server.resumeRecording(viewer)) { pcViewer = 0; main.postDelayed(pcSuspendTimeout, PC_SUSPEND_MS); return }
                    pcState = PcState.ACTIVE
                    if (pcHeight > 0 && !pcEncodeWanted) videoToPc()
                    hideMessage()
                } else {
                    // Приложение на телефоне запустили заново.
                    pcState = PcState.STARTING
                    freezeRotation()
                    pcHeight = height
                    pcCodec = codec
                    if (height > 0 && camera != null) enterPcBinding(height)
                    beginPcCapture.run()
                }
            }
            else -> {
                if (viewer != pcViewer && pcState != PcState.SUSPENDED) return
                stopPcRecording(chime = true)
            }
        }
        refreshUi()
    }

    private val beginPcCapture = object : Runnable {
        override fun run() {
            if (pcState != PcState.STARTING) return
            if (camera == null) {
                // Экран камеры только что открыли — начнём, когда камера будет готова (см. onCameraBound).
                pcAwaitCamera = true
                return
            }
            pcRecordingId = server.startRecording(pcViewer)
            if (pcRecordingId == 0) { stopPcRecording(chime = false); return }
            pcStartedAt = SystemClock.elapsedRealtime()
            tickerZeroMs = pcStartedAt
            // Камера не дала поток кадров (резервный режим) — пишем по-старому, из картинок.
            if (pcHeight > 0 && imageAnalysis == null) pcHeight = 0
            audioGranted = granted(Manifest.permission.RECORD_AUDIO)
            pcState = PcState.ACTIVE
            if (audioGranted && !mic.start()) onMicState(false)
            // Сначала компьютер узнаёт, что запись идёт, и только потом получает видео: первые кадры
            // и параметры сжатия, пришедшие раньше, он бы пропустил — а без них не раскодировать остальное.
            refreshUi()
            if (pcHeight > 0) videoToPc()
            else analysisEncoder.quality = JPEG_QUALITY_RECORD // старая программа записывает картинки — делаем их чётче
            binding.overlayPreview.invalidate()
        }
    }

    /** Видео для записи сжимает аппаратный кодировщик телефона (H.264 или H.265), картинка для окна — обычная. */
    private fun videoToPc() {
        analysisEncoder.quality = JPEG_QUALITY_PREVIEW
        pcEncodeWanted = true
    }

    /**
     * Связь с компьютером пропала во время записи. Продолжаем снимать: когда он подключится снова,
     * получит всё накопленное (см. RecordingQueue). Не вернулся за 30 с — останавливаемся.
     */
    private fun suspendPcRecording() {
        if (pcState != PcState.ACTIVE && pcState != PcState.STARTING) return
        main.removeCallbacks(beginPcCapture)
        pcViewer = 0
        if (pcState == PcState.STARTING) { stopPcRecording(chime = false); return }
        pcState = PcState.SUSPENDED
        main.postDelayed(pcSuspendTimeout, PC_SUSPEND_MS)
        refreshUi()
    }

    /** «Остановить запись», пока компьютер без связи. Снятое ждёт его ещё полминуты, но съёмка не возобновится. */
    private fun stopWithoutComputer() {
        pcStoppedAt = SystemClock.elapsedRealtime()
        stopPcRecording(chime = true, keepRest = true)
        main.postDelayed(dropPcRest, PC_SUSPEND_MS)
        showMessage("Запись остановлена. Не закрывайте камеру ещё несколько секунд: если компьютер скоро вернётся на связь, " +
            "он получит и то, что снято без него.", hideAfterMs = PC_SUSPEND_MS)
    }

    private val dropPcRest = object : Runnable {
        override fun run() {
            if (server.delivering) main.postDelayed(this, PC_SUSPEND_MS) // медленная сеть: пусть заберёт всё
            else server.dropRecording()
        }
    }

    private val pcSuspendTimeout = Runnable {
        stopPcRecording(chime = true)
        showMessage("Компьютер не вернулся на связь — запись на компьютер остановлена.")
    }

    /** @param keepRest снятое без связи пока не выбрасывать: компьютер может за ним вернуться */
    private fun stopPcRecording(chime: Boolean, keepRest: Boolean = false) {
        main.removeCallbacks(beginPcCapture)
        main.removeCallbacks(pcSuspendTimeout)
        pcAwaitCamera = false
        if (pcState == PcState.IDLE) return
        pcState = PcState.IDLE
        pcViewer = 0
        if (!isRecording) tickerZeroMs = 0L
        mic.stop()
        stopEncoder(keepRest)
        pcHeight = 0
        pcVideoSize = ""
        analysisEncoder.quality = JPEG_QUALITY_PREVIEW
        unfreezeRotationIfIdle()
        exitPcBinding() // обратно в обычный режим: предпросмотр + запись в телефон + поток для зрителя
        if (chime) chimes.playStop()
        refreshUi()
    }

    /** Микрофон замолчал (или снова заработал) во время записи на компьютер; MicStreamer пробует снова сам. */
    private fun onMicState(ok: Boolean) {
        if (pcState == PcState.IDLE) return
        if (ok) refuse(0, "Микрофон снова работает.")
        else refuse(0, "Микрофон занят другим приложением или не отвечает: запись на компьютер пока идёт без звука.", hideAfterMs = 0)
        refreshUi()
    }

    /**
     * Режим записи на компьютер: камера отдаёт только предпросмотр и кадры нужного размера
     * (1920×1080 или 1280×720) — без записи в телефон, так камера наверняка потянет Full HD.
     */
    private fun enterPcBinding(height: Int) {
        val provider = cameraProvider ?: return
        val size = if (height >= 1080) Size(1920, 1080) else Size(1280, 720)
        pcBinding = true
        pcBoundHeight = height
        try {
            provider.unbindAll()
            val selector = backSelector()
            val pv = buildPreview(pickFrameRate(provider, selector))
            val analysis = newAnalysis(size)
            preview = pv
            videoCapture = null
            imageAnalysis = analysis
            camera = provider.bindToLifecycle(this, selector, pv, analysis)
            fallbackMode = false
            onCameraBound()
        } catch (e: Exception) {
            Log.w(TAG, "PC binding $size failed", e)
            pcBinding = false
            bindUseCases() // обычный режим: запись пойдёт в том размере, что даёт поток для зрителя
        }
    }

    private fun exitPcBinding() {
        if (!pcBinding) return
        pcBinding = false
        cameraProvider?.unbindAll()
        bindUseCases()
    }

    /** Постоянные 30 кадров/с, если камера их поддерживает (как в видеорежиме). */
    private fun pickFrameRate(provider: ProcessCameraProvider, selector: CameraSelector): Range<Int>? = try {
        val ranges = provider.getCameraInfo(selector).supportedFrameRateRanges
        ranges.firstOrNull { it.lower == 30 && it.upper == 30 }
            ?: ranges.filter { it.upper == 30 }.maxByOrNull { it.lower }
    } catch (e: Exception) {
        null
    }

    // ---------------- Состояние на экране ----------------

    /** На узком экране длинное слово переносилось бы посередине («Останови-ть») — тогда короткая подпись. */
    private fun MaterialButton.label(full: Int, short: Int) {
        val text = getString(full)
        val room = width - compoundPaddingLeft - compoundPaddingRight
        this.text = if (width == 0 || text.split(' ').all { paint.measureText(it) <= room }) text else getString(short)
    }

    private fun refreshUi() {
        val pcActive = pcState == PcState.ACTIVE || pcState == PcState.STARTING
        val rec = binding.btnRecord
        rec.showStop(pcState == PcState.SUSPENDED || !pcActive && !recStopping && (phoneRecPending || isRecording))
        when {
            pcActive -> { rec.label(R.string.recording_on_pc, R.string.recording_on_pc_short); rec.isEnabled = false }
            pcState == PcState.SUSPENDED -> { rec.label(R.string.record_stop, R.string.record_stop_short); rec.isEnabled = true }
            recStopping -> { rec.label(R.string.record_saving, R.string.record_saving_short); rec.isEnabled = false }
            phoneRecPending -> { rec.text = getString(R.string.record_starting); rec.isEnabled = true }
            isRecording -> { rec.label(R.string.record_stop, R.string.record_stop_short); rec.isEnabled = true }
            else -> {
                rec.label(R.string.record_start, R.string.record_start_short)
                rec.isEnabled = cameraOpen && videoCapture != null && !binding.permissionPanel.isVisible
            }
        }

        binding.btnOverlay.isEnabled = !phoneRecBusy && pcState == PcState.IDLE
        // Надписи включены — значок в цвете темы.
        binding.btnOverlay.iconTint = if (overlayOn && binding.btnOverlay.isEnabled) ColorStateList.valueOf(themeColor(R.attr.vsdAccent)) else torchDefaultIcon
        // Во время записи надписи не меняются — окно на компьютере должно об этом знать.
        val locked = phoneRecBusy || pcState != PcState.IDLE
        backGuard.isEnabled = locked
        if (locked && overlaySheet?.isShowing == true) overlaySheet?.dismiss() // запись начали с планшета или компьютера
        overlayLocked = locked
        if (locked != overlayLockedSent) {
            overlayLockedSent = locked
            pushOverlayState()
        }

        val testing = torchTestJob != null
        binding.btnTorchTest.isVisible = hasFlash && camera != null && !phoneRecBusy &&
            pcState == PcState.IDLE && (testing || torchWarned || torchTestSummary != null)
        binding.btnTorchTest.isEnabled = !testing
        binding.btnTorchTest.text = if (testing) "Проверка: $torchTestStep…" else getString(R.string.torch_test)
        if (testing) rec.isEnabled = false

        val torch = binding.btnTorch
        torch.isEnabled = hasFlash && camera != null && !testing
        // Кнопка честно показывает, если камера сообщает, что фонарик на самом деле не горит.
        // На узком экране длинная подпись отняла бы место у кнопки записи, а при очень крупном шрифте — и короткая:
        // тогда остаётся только значок (горящая подсветка видна по цвету кнопки).
        val room = resources.configuration.run { screenWidthDp / fontScale }
        val full = getString(if (torchProblem()) R.string.torch_not_lit else if (torchOn) R.string.torch_on else R.string.torch)
        torch.contentDescription = full
        torch.text = when {
            room < 320 -> ""
            room >= 480 || !torchOn && !torchProblem() -> full
            else -> getString(if (torchProblem()) R.string.torch_not_lit_short else R.string.torch_on_short)
        }
        torch.iconPadding = if (room < 320) 0 else torchIconPadding
        if (torchOn) {
            val dark = ColorStateList.valueOf(Color.BLACK)
            torch.backgroundTintList = ColorStateList.valueOf(ContextCompat.getColor(this, R.color.torch_on))
            torch.setTextColor(dark)
            torch.iconTint = dark
        } else {
            torch.backgroundTintList = torchDefaultBg
            torchDefaultText?.let { torch.setTextColor(it) }
            torch.iconTint = torchDefaultIcon
        }

        val showRec = isRecording || pcState != PcState.IDLE
        binding.recFrame.isVisible = showRec
        binding.txtRec.isVisible = showRec
        val now = SystemClock.elapsedRealtime()
        binding.txtRec.text = when {
            isRecording -> (if (recStopping) "Сохранение… " else "●  Запись ") + NetUtils.formatDuration(recordedMs(now))
            pcState == PcState.ACTIVE -> "●  Запись на компьютер " + NetUtils.formatDuration(now - pcStartedAt)
            pcState == PcState.STARTING -> "●  Запись на компьютер…"
            pcState == PcState.SUSPENDED -> "●  Нет связи, съёмка продолжается " + NetUtils.formatDuration(now - pcStartedAt)
            else -> ""
        }
        markLost(binding.txtRec, binding.recFrame, pcState == PcState.SUSPENDED)
        binding.txtOrientWarn.isVisible = orientationMismatch
        binding.btnDim.isVisible = cameraOpen && !testing
        binding.btnQr.isVisible = cameraOpen && !testing && !locked
        if (scanning && !binding.btnQr.isVisible) setScanning(false) // запись начали с другого монитора
        if (dimmed) refreshDim(now)
        updateFlags()
    }

    // ---------------- Притушенный экран ----------------

    /**
     * Снимать можно только при включённом экране, а он разряжает и греет телефон сильнее всего остального.
     * Поэтому его можно «притушить»: чёрная картинка и наименьшая яркость. На съёмку и передачу это не влияет.
     */
    private var dimmed = false
    private val dimBack = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() = setDimmed(false)
    }

    private fun setDimmed(on: Boolean) {
        if (dimmed == on) return
        dimmed = on
        dimBack.isEnabled = on
        binding.dimPanel.isVisible = on
        window.attributes = window.attributes.apply {
            screenBrightness = if (on) 0.01f else WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
        }
        if (on) refreshDim(SystemClock.elapsedRealtime())
    }

    private fun refreshDim(now: Long) {
        binding.txtDim.text = listOfNotNull(
            binding.txtRec.text.takeIf { binding.txtRec.isVisible },
            binding.txtMessage.text.takeIf { binding.txtMessage.isVisible },
            getString(R.string.dim_hint),
        ).joinToString("\n\n")
        // Раз в минуту текст сдвигается, чтобы не оставить след на экране за долгую съёмку.
        binding.txtDim.translationY = (now / 60_000 % 7 - 3) * 24 * resources.displayMetrics.density
    }

    /** Длительность записи в телефон; после остановки, пока файл дописывается, больше не растёт. */
    private fun recordedMs(now: Long) = (if (recStopping) recordingStoppedAt else now) - recordingStartedAt

    private fun updateFlags() {
        var f = Protocol.FLAG_REMOTE or Protocol.FLAG_PC_RESUME
        if (isRecording) f = f or Protocol.FLAG_RECORDING
        if (recStopping) f = f or Protocol.FLAG_SAVING
        val audioOk = audioGranted && (pcState != PcState.ACTIVE || mic.isRunning) && !(isRecording && recAudioProblem)
        if (audioOk) f = f or Protocol.FLAG_AUDIO
        if (fallbackMode) f = f or Protocol.FLAG_FALLBACK
        if (torchOn) f = f or Protocol.FLAG_TORCH
        if (hasFlash) f = f or Protocol.FLAG_HAS_FLASH
        if (phoneRecPending) f = f or Protocol.FLAG_RECORDING_STARTING
        if (orientationMismatch) f = f or Protocol.FLAG_ORIENTATION_MISMATCH
        if (pcState == PcState.ACTIVE) f = f or Protocol.FLAG_PC_RECORDING
        if (pcState == PcState.STARTING) f = f or Protocol.FLAG_PC_STARTING
        if (pcState == PcState.SUSPENDED) f = f or Protocol.FLAG_PC_WAITING
        if (cameraOpen && (videoCapture != null || pcBinding)) f = f or Protocol.FLAG_CAMERA_READY
        f = f or Protocol.FLAG_H264
        if (hevcAvailable) f = f or Protocol.FLAG_HEVC
        f = f or Protocol.FLAG_OVERLAY
        if (pcState != PcState.IDLE && pcHeight > 0) f = f or Protocol.FLAG_PC_VIDEO
        server.recordingMs = if (isRecording) recordedMs(SystemClock.elapsedRealtime()) else 0
        server.flags = f
    }

    private val uiTicker = object : Runnable {
        @SuppressLint("SetTextI18n")
        override fun run() {
            val now = SystemClock.elapsedRealtime()
            if (now - viewersAt >= 1000) {
                viewersText = describeViewers(server.viewers(), if (viewersAt == 0L) 1000 else now - viewersAt)
                viewersAt = now
            }
            pollPhone(now)
            // Телефон повернули во время записи — предупреждаем (с задержкой 1 с, чтобы не мигало).
            checkTorch(now)
            updateOverlayPreview()
            if (rotationFrozen && targetSurfaceRotation != recordRotation) {
                if (mismatchSince == 0L) mismatchSince = now
                orientationMismatch = now - mismatchSince >= 1000
            } else {
                mismatchSince = 0
                orientationMismatch = false
            }
            refreshUi()
            refreshInfo()
            main.postDelayed(this, 500)
        }
    }

    /** Сведения вверху экрана показаны подробно. */
    private var infoOpen = false

    /** Сведения вверху: кто подключён, адрес, кадр; по касанию — подробности. Неполадки видны всегда. */
    @SuppressLint("SetTextI18n")
    private fun refreshInfo() {
        val ips = addresses
        val connected = viewersText.isNotEmpty()
        binding.icInfo.rotation = if (infoOpen) 180f else 0f
        val dot = themeColor(if (connected) R.attr.vsdOk else R.attr.vsdWarn)
        if (binding.dotViewer.backgroundTintList?.defaultColor != dot) binding.dotViewer.backgroundTintList = ColorStateList.valueOf(dot)
        binding.txtViewer.show(viewersText.ifEmpty { "Жду подключения монитора" })
        binding.txtAddress.show(when {
            connected && !infoOpen -> ""
            ips == null -> "Узнаю адрес телефона…"
            ips.isEmpty() -> "Нет сети Wi‑Fi"
            else -> "Адрес: ${ips.joinToString("  или  ")}"
        })
        val videoRes = videoCapture?.resolutionInfo?.resolution
        val streamRes = imageAnalysis?.resolutionInfo?.resolution
        val orient = if (isPortrait(streamRotation())) "вертикальный" else "горизонтальный"
        val room = if (phoneInfo.recordMinutes >= 0) PhoneInfo.formatMinutes(phoneInfo.recordMinutes) else null
        binding.txtStatus.show(if (infoOpen) listOfNotNull(
            "Кадр $orient" + if (rotationFrozen) " (на время записи)" else " — как держите телефон",
            // Запись на компьютер: камера отдаёт кадры нужного размера, телефон сжимает их сам.
            if (pcBinding) "Видео на компьютер: ${pcVideoSize.ifEmpty { sizeText(streamRes) }}"
            else "Видео: ${sizeText(videoRes)}, на мониторы: ${if (fallbackMode) "с экрана" else sizeText(streamRes)}",
            room?.let { "Места в телефоне: примерно на $it записи" },
            "Камера: $hardwareLevel",
        ).joinToString("\n") else listOfNotNull("Кадр $orient", qualityName(videoRes ?: streamRes), room?.let { "места на $it" }).joinToString(" · "))
        binding.txtTrouble.show(listOfNotNull(
            if (ips?.isEmpty() == true) "Подключитесь к Wi‑Fi или включите точку доступа." else null,
            if (phoneInfo.hot) "Телефон перегревается: дайте ему остыть, иначе запись может прерваться" else null,
            if (pcState == PcState.SUSPENDED) "Связь с компьютером потеряна. Снимаем дальше и дошлём, когда он вернётся." else null,
            if (!audioGranted) "Звук: нет разрешения на микрофон" else null,
            if (overlayOn && overlayEffectFailed) "Надписи: в запись на телефон не попадают (камера не поддерживает)" else null,
            // Подробности о фонарике — только если камера сообщает, что он не загорелся.
            if (torchProblem()) "Подсветка: ${describeFlash()}" else null,
            torchTestSummary?.let { "Проверка подсветки: $it" },
        ).joinToString("\n"))
    }

    /** Пустую строку прячем, а прежний текст не ставим заново: экран не перестраивается дважды в секунду. */
    private fun TextView.show(value: String) {
        if (text.toString() != value) text = value
        isVisible = value.isNotEmpty()
    }

    private fun qualityName(s: Size?) = when (val lines = if (s == null) 0 else min(s.width, s.height)) {
        0 -> null
        in 2160..Int.MAX_VALUE -> "4K"
        in 1080 until 2160 -> "Full HD"
        in 720 until 1080 -> "HD"
        else -> "${lines}p"
    }

    /** «1920×1080» — длинная сторона первой: как повёрнут кадр, сказано отдельной строкой. */
    private fun sizeText(s: Size?) = if (s == null) "—" else "${max(s.width, s.height)}×${min(s.width, s.height)}"

    private fun describeViewers(list: List<StreamServer.Viewer>, windowMs: Long): String {
        return list.joinToString("\n") { v ->
            v.name.ifEmpty { "Монитор ${v.address}" } + " · ${(v.framesShown * 1000L + windowMs / 2) / windowMs.coerceAtLeast(1)} к/с" +
                if (v.latencyMs >= 0) " · ${v.latencyMs} мс" else ""
        }
    }

    /** Раз в 3 с: адреса, заряд, свободное место. Опрос системы — в фоне, чтобы не задерживать экран. */
    private fun pollPhone(now: Long) {
        if (infoAt != 0L && now - infoAt < 3000) return
        if (!infoBusy.compareAndSet(false, true)) return
        infoAt = now
        val rate = recordBytesPerSec
        infoIo.execute {
            try {
                val ips = NetUtils.localIpv4Addresses()
                val battery = getSystemService(BATTERY_SERVICE) as BatteryManager
                val percent = battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
                val hot = (getSystemService(POWER_SERVICE) as PowerManager).currentThermalStatus >= PowerManager.THERMAL_STATUS_SEVERE
                val free = getExternalFilesDir(null)?.let { StatFs(it.path).availableBytes } ?: -1L
                main.post {
                    addresses = ips
                    phoneInfo = phoneInfo.copy(
                        app = BuildConfig.VERSION_NAME,
                        battery = if (percent in 0..100) percent else -1, charging = battery.isCharging, hot = hot,
                        freeMb = if (free < 0) -1 else free / (1024 * 1024),
                        recordMinutes = if (free < 0) -1 else PhoneInfo.minutesLeft(free, rate),
                    )
                    sendInfo()
                }
            } catch (e: Exception) {
                Log.w(TAG, "phone info", e)
            } finally {
                infoBusy.set(false)
            }
        }
    }

    private fun sendInfo() {
        if (phoneInfo == infoSent) return
        infoSent = phoneInfo
        server.offerInfo(phoneInfo.toJson())
    }

    /** @param hideAfterMs через сколько убрать сообщение с экрана; 0 — оставить до следующего или до начала записи. */
    private fun showMessage(text: String, hideAfterMs: Long = 0) {
        serverErrorShown = false
        main.removeCallbacks(hideMessageLater)
        binding.txtMessage.text = text
        binding.txtMessage.visibility = View.VISIBLE
        if (hideAfterMs > 0) main.postDelayed(hideMessageLater, hideAfterMs)
    }

    private val hideMessageLater = Runnable { hideMessage() }

    private fun hideMessage() {
        main.removeCallbacks(hideMessageLater)
        binding.txtMessage.visibility = View.GONE
    }

    // ---------------- Новые мониторы ----------------

    private lateinit var access: ViewerAccess
    private val guestPrompt = GuestPrompt(this, onShow = { setDimmed(false) }) { guest, allow ->
        if (allow) server.allowGuest(guest.id)
        else if (server.denyGuest(guest.id)) {
            showMessage("Подключение отклонено. Чтобы телефон спросил снова, закройте камеру и откройте её ещё раз.", hideAfterMs = 10_000)
        }
    }

    // ---------------- StreamServer.Listener (фоновые потоки) ----------------

    override fun onGuestAsks(guest: StreamServer.Guest) {
        main.post { guestPrompt.ask(guest) }
    }

    override fun onGuestGone(id: Int) {
        main.post { guestPrompt.gone(id) }
    }

    override fun onInvitedCame(name: String) {
        main.post { onCalledCame(name) }
    }

    override fun onViewerConnected(viewer: Int, address: String) {
        main.post {
            viewersAt = 0 // строка «Зритель» обновится сразу
            // Он и сам искал этот телефон и успел раньше, чем пришло приглашение. Если с ключом — сначала представится, поэтому ждём.
            if (address in calledHosts) main.postDelayed({ if (address in calledHosts) onCalledCame("") }, 2_000)
        }
    }

    override fun onViewerGone(viewer: Int) {
        main.post {
            viewersAt = 0
            if (viewer == pcViewer) suspendPcRecording()
        }
    }

    override fun onServerError(message: String) {
        main.post { showMessage(message); serverErrorShown = true }
    }

    override fun onServerReady() {
        main.post { if (serverErrorShown) { hideMessage(); serverErrorShown = false } }
    }

    override fun onVideoOverflow() {
        // Сеть не успела: очередь сброшена, без ключевого кадра остальные не раскодировать.
        try { analysisExecutor.execute { videoEncoder?.requestKeyFrame() } } catch (_: Exception) {}
    }

    override fun onOverlayGet(value: Long, fresh: Boolean) {
        if (value and 2L != 0L) overlayDemoStartMs = SystemClock.elapsedRealtime()
        if (value and 1L == 0L) return
        overlayIo.execute {
            if (fresh) {
                // Новый зритель: логотип и свой шрифт — заново.
                overlaySentLogoRev = -1
                overlaySentFontRev = -1
            }
            sendOverlayState(null)
        }
    }

    override fun onOverlayUpload(type: Int, data: ByteArray) {
        overlayIo.execute {
            val msg = try {
                applyOverlayUpload(type, data)
            } catch (e: Throwable) { // и нехватка памяти на огромной картинке
                Log.w(TAG, "overlay upload", e)
                "Не удалось применить: ${e.message}"
            }
            sendOverlayState(msg)
        }
    }

    /** Поток overlayIo: применить то, что прислал компьютер. @return сообщение для окна или null. */
    private fun applyOverlayUpload(type: Int, data: ByteArray): String? {
        if (overlayLocked) return "Надписи можно менять, когда запись остановлена."
        return when (type) {
            Protocol.MSG_OVERLAY_SET -> {
                OverlayStore.update(this, OverlaySettings.fromJson(JSONObject(String(data, Charsets.UTF_8))))
                null
            }
            Protocol.MSG_OVERLAY_LOGO_SET -> OverlayStore.setLogo(this, data.takeIf { it.isNotEmpty() })
            Protocol.MSG_OVERLAY_FONT_SET -> {
                if (data.isEmpty()) return OverlayStore.setCustomFont(this, null, null)
                val bb = ByteBuffer.wrap(data)
                val n = bb.int
                if (n < 0 || n > 1024 || n > data.size - 4) return "Неверные данные шрифта."
                val name = String(data, 4, n, Charsets.UTF_8)
                OverlayStore.setCustomFont(this, data.copyOfRange(4 + n, data.size), name)
                    ?: "Шрифт «${OverlayStore.customFontName}» загружен — выберите его в списке шрифтов."
            }
            else -> null
        }
    }

    /** Отправить окну на компьютере текущие надписи (если оно их просило). Можно из любого потока. */
    private fun pushOverlayState() {
        if (!::server.isInitialized || !server.overlayWanted) return
        try { overlayIo.execute { sendOverlayState(null) } } catch (_: Exception) {}
    }

    /** Поток overlayIo: настройки и шрифты (JSON), а если поменялись — логотип и свой шрифт. */
    private fun sendOverlayState(message: String?) {
        if (!server.overlayWanted) return
        try { buildOverlayState(message) } catch (e: Throwable) { Log.w(TAG, "overlay state", e) }
    }

    private fun buildOverlayState(message: String?) {
        val o = JSONObject()
        o.put("settings", OverlayStore.settings.toJson())
        val fonts = JSONArray()
        for (f in FontCatalog.all(this)) {
            fonts.put(JSONObject().put("id", f.id).put("name", f.name).put("note", f.note)
                .put("min", f.minWeight).put("max", f.maxWeight).put("variable", f.variable).put("weights", f.hasWeights)
                .put("file", f.file ?: JSONObject.NULL).put("italicFile", f.italicFile ?: JSONObject.NULL)
                .put("system", f.systemFamily ?: JSONObject.NULL))
        }
        o.put("fonts", fonts)
        val logoFile = OverlayStore.logoFile(this)
        val logo = JSONObject().put("has", logoFile.exists()).put("rev", OverlayStore.logoRev)
        if (logoFile.exists()) {
            val b = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(logoFile.path, b)
            logo.put("w", b.outWidth).put("h", b.outHeight)
        }
        o.put("logo", logo)
        o.put("customFont", OverlayStore.customFontName?.let { JSONObject().put("name", it).put("rev", OverlayStore.fontRev) }
            ?: JSONObject.NULL)
        o.put("visible", OverlayStore.anyVisible(this))
        o.put("effectFailed", overlayEffectFailed)
        o.put("locked", overlayLocked)
        val now = SystemClock.elapsedRealtime()
        if (message != null) {
            overlayMsg = message
            overlayMsgId++
            overlayMsgAt = now
        }
        if (overlayMsg != null && now - overlayMsgAt < 3000) o.put("message", overlayMsg).put("messageId", overlayMsgId)
        server.offerOverlay(Protocol.MSG_OVERLAY, o.toString().toByteArray(Charsets.UTF_8))

        if (OverlayStore.logoRev != overlaySentLogoRev) {
            overlaySentLogoRev = OverlayStore.logoRev
            val bytes = try { if (logoFile.exists()) logoFile.readBytes() else ByteArray(0) } catch (_: Exception) { ByteArray(0) }
            server.offerOverlay(Protocol.MSG_OVERLAY_LOGO, if (bytes.size < Protocol.MAX_PAYLOAD - 4096) bytes else ByteArray(0))
        }
        if (OverlayStore.fontRev != overlaySentFontRev) {
            overlaySentFontRev = OverlayStore.fontRev
            val name = OverlayStore.customFontName
            val f = OverlayStore.customFontFile(this)
            // Большие шрифты (например, с иероглифами) окну не нужны: оно покажет название обычным шрифтом.
            val payload = if (name != null && f.exists() && f.length() < Protocol.MAX_PAYLOAD - 8192) {
                val nb = name.toByteArray(Charsets.UTF_8)
                val fb = f.readBytes()
                ByteBuffer.allocate(4 + nb.size + fb.size).putInt(nb.size).put(nb).put(fb).array()
            } else ByteArray(0)
            server.offerOverlay(Protocol.MSG_OVERLAY_FONT, payload)
        }
    }

    override fun onCommand(viewer: Int, type: Int, value: Long) {
        main.post {
            when (type) {
                Protocol.MSG_TORCH -> setTorch(value != 0L, viewer)
                Protocol.MSG_PHONE_RECORD -> if (value != 0L) requestPhoneRecording(viewer) else stopPhoneRecording()
                Protocol.MSG_PC_RECORD -> onPcRecordCommand(viewer, value)
                Protocol.MSG_ZOOM -> setZoom(value.coerceIn(1, 100_000) / 100f)
            }
        }
    }

    companion object {
        private const val TAG = "CameraActivity"
        /** Не чаще ~40 кадров/с (камера обычно даёт 30). */
        private const val MIN_FRAME_INTERVAL_MS = 25L
        /** Во время записи на компьютер в H.264 картинка для окна — не чаще ~15 кадров/с. */
        private const val PC_PREVIEW_INTERVAL_MS = 66L
        private const val MAX_ENCODER_FAILURES = 6
        /** Как часто искать QR-код в кадрах и сколько ждать монитор, когда код считан. */
        private const val QR_INTERVAL_MS = 200L
        private const val CALL_MS = 10_000L
        private const val BACK_TWICE_MS = 3000L
        private const val NO_MIC = "Нет доступа к микрофону: видео будет записываться без звука."
        /** Столько ждём компьютер, пропавший во время записи; снятое за это время копится. */
        private const val PC_SUSPEND_MS = 30_000L
        /**
         * Когда запись на компьютер остановили на телефоне. Компьютер мог об этом не узнать (не было связи), а экран камеры
         * могли с тех пор закрыть и открыть: какое-то время его просьбу «продолжить» не выполняем.
         */
        private var pcStoppedAt = 0L
        private const val PC_STOPPED_MS = 60_000L
        private const val JPEG_QUALITY_PREVIEW = 70
        /** Во время записи на компьютер кадры сжимаются слабее — запись чётче. */
        private const val JPEG_QUALITY_RECORD = 85
        private const val OK = "ДА"
        private const val KEY_TORCH_WAY = "torchWay"
        private const val KEY_CAMERA_ID = "cameraId"
        private const val KEY_INFO = "infoOpen"

        /** Поворот по часовой (0/90/180/270), при котором кадр в естественной ориентации становится «прямым». */
        private fun deviceDegrees(rotation: Int) = when (rotation) {
            Surface.ROTATION_270 -> 90
            Surface.ROTATION_180 -> 180
            Surface.ROTATION_90 -> 270
            else -> 0
        }

        private fun surfaceDegrees(rotation: Int) = when (rotation) {
            Surface.ROTATION_90 -> 90
            Surface.ROTATION_180 -> 180
            Surface.ROTATION_270 -> 270
            else -> 0
        }
    }
}
