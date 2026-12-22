package com.example.videostreamdevice

import android.Manifest
import android.annotation.SuppressLint
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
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
import kotlinx.coroutines.suspendCancellableCoroutine
import android.hardware.display.DisplayManager
import android.media.AudioManager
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
import android.view.OrientationEventListener
import android.view.Surface
import android.view.View
import android.view.WindowManager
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
import androidx.camera.core.CameraEffect
import androidx.camera.core.CameraSelector
import androidx.camera.core.CameraState
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.TorchState
import androidx.camera.core.UseCase
import androidx.camera.core.UseCaseGroup
import androidx.camera.effects.OverlayEffect
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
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
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import com.example.videostreamdevice.databinding.ActivityCameraBinding
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.nio.ByteBuffer
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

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
    private var isRecording = false
    private var recStarting = false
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

    // Запись на компьютер.
    private var pcState = PcState.IDLE
    private var pcStartedAt = 0L
    /** Высота кадра записи на компьютер сжатым видео (720/1080); 0 — старый режим из кадров JPEG. */
    private var pcHeight = 0
    /** Камера перестроена под запись на компьютер: предпросмотр + кадры нужного размера. */
    private var pcBinding = false
    /** Сжатие для записи на компьютер: Protocol.PC_CODEC_H264 или PC_CODEC_HEVC. */
    @Volatile private var pcCodec = Protocol.PC_CODEC_H264
    /** Сжимать кадры для компьютера (читает поток анализатора). */
    @Volatile private var pcEncodeWanted = false
    /** Кодировщик видео; создаётся и останавливается только в потоке анализатора. */
    private var videoEncoder: VideoEncoder? = null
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
    /** Окно на компьютере с открытой панелью надписей: бегущая строка всё время видна на картинке для зрителя. */
    @Volatile private var overlayDemo = false
    @Volatile private var overlayDemoStartMs = 0L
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
    private var clientAddress: String? = null
    private var lastLatencyMs = -1
    private var framesSentInWindow = 0
    private var sendFps = 0
    private var lastFpsAt = 0L

    private var audioGranted = false

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { onPermissionsResult() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityCameraBinding.inflate(layoutInflater)
        setContentView(binding.root)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        // Кнопки громкости регулируют громкость сигналов начала/конца записи.
        volumeControlStream = AudioManager.STREAM_MUSIC

        // Android 15+ рисует приложение под системными панелями — отодвигаем кнопки.
        ViewCompat.setOnApplyWindowInsetsListener(binding.overlay) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val pad = (12 * resources.displayMetrics.density).toInt()
            v.setPadding(bars.left + pad, bars.top + pad, bars.right + pad, bars.bottom + pad)
            insets
        }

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
        server = StreamServer(this)
        nsd = NsdHelper(this)
        chimes = ChimePlayer(this)
        mic = MicStreamer { us, rate, pcm -> server.offerAudio(us, rate, pcm) }
        displayManager = getSystemService(DISPLAY_SERVICE) as DisplayManager

        torchWay = prefs.getString(KEY_TORCH_WAY, "A") ?: "A"
        preferredCameraId = prefs.getString(KEY_CAMERA_ID, null)

        torchDefaultBg = binding.btnTorch.backgroundTintList
        torchDefaultText = binding.btnTorch.textColors
        torchDefaultIcon = binding.btnTorch.iconTint

        binding.btnRecord.setOnClickListener {
            if (isRecording || recStarting) stopPhoneRecording() else requestPhoneRecording()
        }
        binding.btnTorch.setOnClickListener { setTorch(!torchWanted) }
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

    override fun onStart() {
        super.onStart()
        if (orientationListener.canDetectOrientation()) orientationListener.enable()
        displayManager.registerDisplayListener(displayListener, main)
        server.start()
        nsd.register("Камера ${Build.MANUFACTURER} ${Build.MODEL}")
        main.post(uiTicker)
        if (fallbackMode) { main.removeCallbacks(fallbackGrabber); main.post(fallbackGrabber) }
        // Надписи могли поменять на другом экране, пока этот был скрыт.
        onOverlaySettingsChanged()
        // Вернулись из настроек, где пользователь выдал разрешение вручную.
        if (binding.permissionPanel.isVisible && granted(Manifest.permission.CAMERA)) onPermissionsResult()
    }

    override fun onStop() {
        // Приложение ушло в фон: CameraX сама закроет камеру (она привязана к жизненному циклу),
        // запись корректно завершаем, чтобы файл не повредился. Подсветка гаснет вместе с камерой.
        torchTestJob?.cancel() // проверка подсветки прервана — камера вернётся в обычный режим
        if (recStarting) cancelPhoneRecordingStart()
        if (isRecording) recording?.stop()
        stopPcRecording(chime = false)
        torchWanted = false
        orientationListener.disable()
        displayManager.unregisterDisplayListener(displayListener)
        nsd.unregister()
        server.stop()
        clientAddress = null
        main.removeCallbacksAndMessages(null)
        super.onStop()
    }

    override fun onDestroy() {
        recording?.close()
        recording = null
        mic.stop()
        cameraProvider?.unbindAll() // освобождаем камеру
        OverlayStore.removeListener(overlayListener)
        overlayEffect?.close()
        overlayEffect = null
        overlayThread?.quitSafely()
        overlayIo.shutdown()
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
        if (!audioGranted) showMessage("Нет доступа к микрофону: видео будет записываться без звука.")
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
        val wantEffect = overlayOn && !overlayEffectFailed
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
            // Надписи — прямо в кадр: так они попадут и в запись на компьютер, и в картинку для зрителя.
            if (overlayOn) applyOverlay(image, tickerTime(captureUs / 1000))
            // Запись на компьютер: каждый кадр — в аппаратный кодировщик H.264.
            if (pcEncodeWanted) encodeForPc(image, captureUs)
            // Картинка для окна зрителя (во время записи на компьютер — реже и меньше).
            val interval = if (pcEncodeWanted) PC_PREVIEW_INTERVAL_MS else MIN_FRAME_INTERVAL_MS
            if (server.wantsFrame() && now - lastEncodeAt >= interval) {
                lastEncodeAt = now
                val down = if (pcEncodeWanted && image.width > 1280) 2 else 1
                server.offerFrame(analysisEncoder.encode(image, down), image.imageInfo.rotationDegrees, captureUs / 1000)
            }
        } catch (e: Exception) {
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
        if (tt < 0 && overlayDemo) {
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
        effect.setOnDrawListener { frame -> drawer.draw(frame) }
        overlayEffect = effect
        return effect
    }

    private fun onOverlayEffectError() {
        if (overlayEffectFailed) return
        overlayEffectFailed = true
        pushOverlayState()
        showMessage("Надписи не получилось рисовать при записи в телефон — запись идёт без них. " +
            "При записи на компьютер и на мониторе надписи будут.")
        if (!isRecording && !recStarting && pcState == PcState.IDLE && !pcBinding && torchTestJob == null) bindUseCases()
    }

    /** Надписи поменяли (здесь, на другом экране или с компьютера). */
    private fun onOverlaySettingsChanged() {
        overlayOn = OverlayStore.anyVisible(this)
        pushOverlayState()
        updateOverlayPreview()
        binding.overlayPreview.invalidate()
        // Эффект для записи в телефон подключается вместе с камерой: включили или выключили надписи —
        // перестраиваем камеру (только когда запись не идёт).
        val want = overlayOn && !overlayEffectFailed
        if (want != overlayEffectBound && cameraProvider != null && !pcBinding && !isRecording && !recStarting &&
            pcState == PcState.IDLE && torchTestJob == null) {
            bindUseCases()
        }
    }

    private fun openOverlaySettings() {
        if (isRecording || recStarting || pcState != PcState.IDLE) {
            showMessage("Надписи можно менять, когда запись остановлена.")
            return
        }
        OverlaySettingsPanel.showSheet(this, overlayPicker)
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
        if (enc != null && (enc.width != image.width || enc.height != image.height)) {
            enc.stop()
            enc = null
            videoEncoder = null
        }
        if (enc == null) {
            enc = startEncoder(image) ?: return
            videoEncoder = enc
        }
        enc.encode(image, ptsUs)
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
            val e = VideoEncoder(if (hevc) VideoEncoder.HEVC else VideoEncoder.AVC, w, h, bitrate) { pts, fl, data ->
                server.offerVideo(pts, fl or extra, w, h, rotation, data)
            }
            if (e.start()) {
                if (wantHevc && !hevc) main.post { showMessage("Сжатие H.265 не запустилось — запись на компьютер идёт в H.264.") }
                pcVideoSize = "${max(w, h)}×${min(w, h)}, ${if (hevc) "H.265" else "H.264"}"
                return e
            }
        }
        pcEncodeWanted = false
        main.post {
            showMessage("Не удалось запустить сжатие видео на телефоне — запись на компьютер остановлена.")
            stopPcRecording(chime = true)
        }
        return null
    }

    /** Остановить кодировщик — в потоке анализатора, чтобы не столкнуться с подачей кадра. */
    private fun stopEncoder() {
        pcEncodeWanted = false
        try {
            analysisExecutor.execute { videoEncoder?.stop(); videoEncoder = null }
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
        observedInfo?.let { it.torchState.removeObservers(this); it.cameraState.removeObservers(this) }
        observedInfo = cam.cameraInfo
        // Камеру перезапустили в другом составе — дождёмся её открытия и вернём подсветку.
        cameraOpen = false
        cam.cameraInfo.torchState.observe(this) { state ->
            torchOn = state == TorchState.ON
            refreshUi()
        }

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
            // Камера переоткрылась (например, после звонка) — возвращаем подсветку, если её включали.
            if (open && !cameraOpen && torchWanted) applyTorch(true)
            cameraOpen = open
            refreshUi()
        }

        if (fallbackMode) {
            showMessage("Резервный режим: камера не поддерживает отдельный поток для зрителя. Изображение на планшете будет реже.")
            main.removeCallbacks(fallbackGrabber); main.post(fallbackGrabber)
        }
        refreshUi()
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
        if (isRecording || recStarting || pcState != PcState.IDLE) return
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

    private fun setTorch(on: Boolean) {
        if (torchTestJob != null) return
        if (on && !hasFlash) {
            showMessage(if (camera == null) "Камера ещё не готова." else "У задней камеры этого телефона нет вспышки — подсветка недоступна.")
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
                if (on && torchWanted && cameraOpen) {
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
        if (isRecording || recStarting || pcState != PcState.IDLE) {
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
                "Фонарик загорается только в части способов. Перепишите строку «Проверка подсветки» вверху экрана — по ней я сделаю исправление."
            else ->
                "Ни один способ не зажёг фонарик. Перепишите строку «Проверка подсветки» вверху экрана."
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

    private fun requestPhoneRecording() {
        if (isRecording || recStarting || recording != null) return
        if (torchTestJob != null) {
            showMessage("Идёт проверка подсветки — подождите полминуты.")
            return
        }
        if (pcState != PcState.IDLE) {
            showMessage("Идёт запись на компьютер. Остановите её в программе на компьютере.")
            return
        }
        if (videoCapture == null || !cameraOpen) {
            showMessage("Камера ещё не готова.")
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
        recStarting = false
        if (!startRecordingNow()) unfreezeRotationIfIdle()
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
        recording?.stop()
        // isRecording сбросится в событии Finalize, когда файл будет дописан.
    }

    /** @return true, если запись запущена. */
    private fun startRecordingNow(): Boolean {
        val video = videoCapture ?: return false
        if (recording != null) return false
        video.targetRotation = recordRotation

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
            showMessage("Не удалось начать запись: ${e.message}")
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
                refreshUi()
            }
            is VideoRecordEvent.Finalize -> {
                isRecording = false
                recording = null
                if (pcState == PcState.IDLE) tickerZeroMs = 0L
                chimes.playStop()
                if (event.hasError() && event.error != VideoRecordEvent.Finalize.ERROR_NONE) {
                    val why = when (event.error) {
                        VideoRecordEvent.Finalize.ERROR_INSUFFICIENT_STORAGE -> "недостаточно места в памяти"
                        VideoRecordEvent.Finalize.ERROR_SOURCE_INACTIVE -> "камера была закрыта"
                        VideoRecordEvent.Finalize.ERROR_NO_VALID_DATA -> "нет данных (слишком короткая запись)"
                        VideoRecordEvent.Finalize.ERROR_ENCODING_FAILED -> "ошибка кодировщика"
                        else -> "код ${event.error}"
                    }
                    val saved = event.error == VideoRecordEvent.Finalize.ERROR_INSUFFICIENT_STORAGE ||
                        event.error == VideoRecordEvent.Finalize.ERROR_SOURCE_INACTIVE
                    showMessage("Запись остановлена: $why." + if (saved) " Записанная часть сохранена." else "")
                } else {
                    showMessage("Сохранено: Фильмы/VideoStreamDevice/$name.mp4" +
                        if (!audioGranted) " (без звука)" else "")
                }
                unfreezeRotationIfIdle()
                // Надписи меняли во время записи — подключаем или отключаем их эффект сейчас.
                onOverlaySettingsChanged()
                refreshUi()
            }
            else -> Unit
        }
    }

    // ---------------- Запись на компьютер ----------------

    private fun onPcRecordCommand(value: Long) {
        // Действие, высота кадра (0 — старый компьютер: запись из кадров JPEG) и сжатие — см. Protocol.MSG_PC_RECORD.
        val action = Protocol.pcAction(value)
        val height = Protocol.pcHeight(value)
        val codec = Protocol.pcCodec(value)
        when (action) {
            1 -> {
                if (pcState == PcState.STARTING || pcState == PcState.ACTIVE) return
                if (isRecording || recStarting) {
                    showMessage("Компьютер просит начать запись, но уже идёт запись на телефоне.")
                    return
                }
                if (torchTestJob != null) {
                    showMessage("Идёт проверка подсветки — запись на компьютер начнётся после неё.")
                    return
                }
                main.removeCallbacks(pcSuspendTimeout)
                pcState = PcState.STARTING
                pcHeight = height
                pcCodec = codec
                freezeRotation()
                chimes.playStart()
                // Пока звучит сигнал, камера перестраивается под нужный размер кадра.
                if (height > 0 && !pcBinding) enterPcBinding(height)
                main.postDelayed(beginPcCapture, ChimePlayer.PRE_ROLL_MS)
            }
            2 -> {
                // Компьютер переподключился и продолжает ту же запись — без сигнала.
                if (isRecording || recStarting || pcState == PcState.ACTIVE) return
                if (pcState == PcState.IDLE) {
                    freezeRotation()
                    pcHeight = height
                    pcCodec = codec
                    if (height > 0 && !pcBinding) enterPcBinding(height)
                }
                main.removeCallbacks(pcSuspendTimeout)
                main.removeCallbacks(beginPcCapture)
                beginPcCapture.run()
            }
            else -> stopPcRecording(chime = true)
        }
        refreshUi()
    }

    private val beginPcCapture = Runnable {
        if (pcState == PcState.IDLE || pcState == PcState.STARTING) pcStartedAt = SystemClock.elapsedRealtime()
        tickerZeroMs = pcStartedAt
        pcState = PcState.ACTIVE
        // Камера не дала поток кадров (резервный режим) — пишем по-старому, из картинок.
        if (pcHeight > 0 && imageAnalysis == null) pcHeight = 0
        if (pcHeight > 0) {
            // Видео для записи сжимает аппаратный кодировщик телефона (H.264 или H.265), картинка для окна — обычная.
            analysisEncoder.quality = JPEG_QUALITY_PREVIEW
            pcEncodeWanted = true
        } else {
            // Старая программа на компьютере записывает из картинок JPEG — делаем их чётче.
            analysisEncoder.quality = JPEG_QUALITY_RECORD
        }
        if (granted(Manifest.permission.RECORD_AUDIO)) {
            if (!mic.start()) showMessage("Микрофон занят другим приложением: запись на компьютер идёт без звука.")
        }
        refreshUi()
    }

    /** Зритель пропал во время записи на компьютер: ждём его 30 с, ориентацию и режим камеры не меняем. */
    private fun suspendPcRecording() {
        if (pcState != PcState.ACTIVE && pcState != PcState.STARTING) return
        main.removeCallbacks(beginPcCapture)
        pcState = PcState.SUSPENDED
        mic.stop()
        stopEncoder() // при продолжении запустится заново — с ключевого кадра
        main.postDelayed(pcSuspendTimeout, 30_000)
        refreshUi()
    }

    private val pcSuspendTimeout = Runnable { stopPcRecording(chime = false) }

    private fun stopPcRecording(chime: Boolean) {
        main.removeCallbacks(beginPcCapture)
        main.removeCallbacks(pcSuspendTimeout)
        if (pcState == PcState.IDLE) return
        pcState = PcState.IDLE
        if (!isRecording) tickerZeroMs = 0L
        mic.stop()
        stopEncoder()
        pcHeight = 0
        pcVideoSize = ""
        analysisEncoder.quality = JPEG_QUALITY_PREVIEW
        unfreezeRotationIfIdle()
        exitPcBinding() // обратно в обычный режим: предпросмотр + запись в телефон + поток для зрителя
        if (chime) chimes.playStop()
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

    private fun refreshUi() {
        val pcActive = pcState == PcState.ACTIVE || pcState == PcState.STARTING
        val rec = binding.btnRecord
        when {
            pcActive -> { rec.text = getString(R.string.recording_on_pc); rec.isEnabled = false }
            recStarting -> { rec.text = getString(R.string.record_starting); rec.isEnabled = true }
            isRecording -> { rec.text = getString(R.string.record_stop); rec.isEnabled = true }
            else -> {
                rec.text = getString(R.string.record_start)
                rec.isEnabled = cameraOpen && videoCapture != null && !binding.permissionPanel.isVisible
            }
        }

        binding.btnOverlay.isEnabled = !isRecording && !recStarting && !pcActive && pcState == PcState.IDLE
        binding.btnOverlay.alpha = if (overlayOn) 1f else 0.75f
        // Во время записи надписи не меняются — окно на компьютере должно об этом знать.
        val locked = isRecording || recStarting || pcState != PcState.IDLE
        overlayLocked = locked
        if (locked != overlayLockedSent) {
            overlayLockedSent = locked
            pushOverlayState()
        }

        val testing = torchTestJob != null
        binding.btnTorchTest.isVisible = hasFlash && camera != null && !isRecording && !recStarting &&
            pcState == PcState.IDLE && (testing || torchWarned || torchTestSummary != null)
        binding.btnTorchTest.isEnabled = !testing
        binding.btnTorchTest.text = if (testing) "Проверка: $torchTestStep…" else getString(R.string.torch_test)
        if (testing) rec.isEnabled = false

        val torch = binding.btnTorch
        torch.isEnabled = hasFlash && camera != null && !testing
        // Кнопка честно показывает, если камера сообщает, что фонарик на самом деле не горит.
        torch.text = when {
            torchProblem() -> getString(R.string.torch_not_lit)
            torchOn -> getString(R.string.torch_on)
            else -> getString(R.string.torch)
        }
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

        val showRec = isRecording || pcActive
        binding.recFrame.isVisible = showRec
        binding.txtRec.isVisible = showRec
        val now = SystemClock.elapsedRealtime()
        binding.txtRec.text = when {
            isRecording -> "● ЗАПИСЬ  " + NetUtils.formatDuration(now - recordingStartedAt)
            pcState == PcState.ACTIVE -> "● ЗАПИСЬ НА КОМПЬЮТЕР  " + NetUtils.formatDuration(now - pcStartedAt)
            pcState == PcState.STARTING -> "● ЗАПИСЬ НА КОМПЬЮТЕР…"
            else -> ""
        }
        binding.txtOrientWarn.isVisible = orientationMismatch
        updateFlags()
    }

    private fun updateFlags() {
        var f = Protocol.FLAG_REMOTE
        if (isRecording) f = f or Protocol.FLAG_RECORDING
        val audioOk = audioGranted && (pcState != PcState.ACTIVE || mic.isRunning)
        if (audioOk) f = f or Protocol.FLAG_AUDIO
        if (fallbackMode) f = f or Protocol.FLAG_FALLBACK
        if (torchOn) f = f or Protocol.FLAG_TORCH
        if (hasFlash) f = f or Protocol.FLAG_HAS_FLASH
        if (recStarting) f = f or Protocol.FLAG_RECORDING_STARTING
        if (orientationMismatch) f = f or Protocol.FLAG_ORIENTATION_MISMATCH
        if (pcState == PcState.ACTIVE) f = f or Protocol.FLAG_PC_RECORDING
        if (pcState == PcState.STARTING) f = f or Protocol.FLAG_PC_STARTING
        if (cameraOpen && (videoCapture != null || pcBinding)) f = f or Protocol.FLAG_CAMERA_READY
        f = f or Protocol.FLAG_H264
        if (hevcAvailable) f = f or Protocol.FLAG_HEVC
        f = f or Protocol.FLAG_OVERLAY
        if (pcState != PcState.IDLE && pcHeight > 0) f = f or Protocol.FLAG_PC_VIDEO
        server.flags = f
        server.recordingMs = if (isRecording) SystemClock.elapsedRealtime() - recordingStartedAt else 0
    }

    private val uiTicker = object : Runnable {
        @SuppressLint("SetTextI18n")
        override fun run() {
            val now = SystemClock.elapsedRealtime()
            if (now - lastFpsAt >= 1000) {
                sendFps = framesSentInWindow
                framesSentInWindow = 0
                lastFpsAt = now
            }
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

            val ips = NetUtils.localIpv4Addresses()
            val sb = StringBuilder()
            sb.append(if (ips.isEmpty()) "Нет сети Wi-Fi. Подключитесь к Wi-Fi или включите точку доступа."
                      else "Адрес для планшета и компьютера: ${ips.joinToString("  или  ")}")
            sb.append('\n')
            val client = clientAddress
            if (client == null) {
                sb.append("Зритель: ожидание подключения…")
            } else {
                sb.append("Зритель: подключён ($client), $sendFps к/с")
                if (lastLatencyMs >= 0) sb.append(", задержка ≈ $lastLatencyMs мс")
            }
            sb.append('\n')
            val videoRes = videoCapture?.resolutionInfo?.resolution
            val streamRes = imageAnalysis?.resolutionInfo?.resolution
            if (pcBinding) {
                // Запись на компьютер: камера отдаёт кадры нужного размера, телефон сжимает их сам.
                val size = pcVideoSize.ifEmpty { streamRes?.let { "${it.width}×${it.height}" } ?: "—" }
                sb.append("Видео на компьютер: $size")
            } else {
                sb.append("Видео: ${videoRes?.let { "${it.width}×${it.height}" } ?: "—"}")
                sb.append(", поток: ${if (fallbackMode) "с экрана" else streamRes?.let { "${it.width}×${it.height}" } ?: "—"}")
            }
            sb.append(", камера: $hardwareLevel")
            sb.append('\n')
            val orient = if (isPortrait(streamRotation())) "вертикальная" else "горизонтальная"
            sb.append("Ориентация видео: $orient")
            sb.append(if (rotationFrozen) " (на время записи)" else " — как держите телефон")
            if (pcState == PcState.SUSPENDED) sb.append("\nЗапись на компьютер: связь потеряна, ждём компьютер…")
            if (!audioGranted) sb.append("\nЗвук: нет разрешения на микрофон")
            if (overlayOn && overlayEffectFailed) sb.append("\nНадписи: в запись на телефон не попадают (камера не поддерживает)")
            // Подробности о фонарике — только если камера сообщает, что он не загорелся.
            if (torchProblem()) sb.append("\nПодсветка: ").append(describeFlash())
            torchTestSummary?.let { sb.append("\nПроверка подсветки: ").append(it) }
            binding.txtStatus.text = sb.toString()
            main.postDelayed(this, 500)
        }
    }

    private fun showMessage(text: String) {
        binding.txtMessage.text = text
        binding.txtMessage.visibility = View.VISIBLE
    }

    private fun hideMessage() {
        binding.txtMessage.visibility = View.GONE
    }

    // ---------------- StreamServer.Listener (фоновые потоки) ----------------

    override fun onClientChanged(address: String?) {
        main.post {
            clientAddress = address
            if (address == null) lastLatencyMs = -1
            overlayDemo = false // новый зритель сам скажет, открыта ли у него панель надписей
            // Сменился или пропал зритель — приостанавливаем передачу звука; компьютер,
            // подключившись снова, сам попросит продолжить запись.
            suspendPcRecording()
        }
    }

    override fun onFrameDelivered(latencyMs: Int) {
        main.post {
            lastLatencyMs = latencyMs
            framesSentInWindow++
        }
    }

    override fun onServerError(message: String) {
        main.post { showMessage(message) }
    }

    override fun onVideoOverflow() {
        // Сеть не успела: очередь сброшена, без ключевого кадра остальные не раскодировать.
        try { analysisExecutor.execute { videoEncoder?.requestKeyFrame() } } catch (_: Exception) {}
    }

    override fun onOverlayGet(value: Long, fresh: Boolean) {
        val demo = value and 2L != 0L
        if (demo && !overlayDemo) overlayDemoStartMs = SystemClock.elapsedRealtime()
        overlayDemo = demo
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
            } catch (e: Exception) {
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

    override fun onCommand(type: Int, value: Long) {
        main.post {
            when (type) {
                Protocol.MSG_TORCH -> setTorch(value != 0L)
                Protocol.MSG_PHONE_RECORD -> if (value != 0L) requestPhoneRecording() else stopPhoneRecording()
                Protocol.MSG_PC_RECORD -> onPcRecordCommand(value)
            }
        }
    }

    companion object {
        private const val TAG = "CameraActivity"
        /** Не чаще ~40 кадров/с (камера обычно даёт 30). */
        private const val MIN_FRAME_INTERVAL_MS = 25L
        /** Во время записи на компьютер в H.264 картинка для окна — не чаще ~15 кадров/с. */
        private const val PC_PREVIEW_INTERVAL_MS = 66L
        private const val JPEG_QUALITY_PREVIEW = 70
        /** Во время записи на компьютер кадры сжимаются слабее — запись чётче. */
        private const val JPEG_QUALITY_RECORD = 85
        private const val OK = "ДА"
        private const val KEY_TORCH_WAY = "torchWay"
        private const val KEY_CAMERA_ID = "cameraId"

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
