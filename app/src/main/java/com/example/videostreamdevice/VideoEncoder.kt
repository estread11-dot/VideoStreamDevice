package com.example.videostreamdevice

import android.media.Image
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Bundle
import android.util.Log
import androidx.camera.core.ImageProxy
import kotlin.concurrent.thread
import kotlin.math.max

/**
 * Аппаратное сжатие кадров камеры в H.264 или H.265 (HEVC) — для записи на компьютер в 720p или Full HD.
 *
 * Кадры (YUV_420_888 из ImageAnalysis) подаются методом [encode] в потоке анализатора;
 * в том же потоке нужно вызывать [stop]. Сжатые данные (Annex-B) выдаются из отдельного
 * потока в [sink] вместе со временем кадра и признаками «ключевой кадр» / «параметры кодека».
 */
class VideoEncoder(
    val mime: String,
    val width: Int,
    val height: Int,
    private val bitrate: Int,
    private val sink: (ptsUs: Long, frameFlags: Int, data: ByteArray) -> Unit,
) {
    private var codec: MediaCodec? = null
    @Volatile private var running = false
    /** Кодировщик сломался (перегрев, его отобрала система): нужен новый. */
    @Volatile var failed = false
        private set
    private var drainThread: Thread? = null

    // Переиспользуемые буферы для копирования плоскостей.
    private var uArr = ByteArray(0)
    private var vArr = ByteArray(0)
    private var row = ByteArray(0)

    /** @return false, если кодировщик не запустился. */
    fun start(): Boolean {
        // H.265 — только аппаратный: программный на телефоне не успеет сжимать Full HD.
        val info = findEncoder(mime, width, height, hardwareOnly = mime == HEVC)
        if (info == null && mime == HEVC) return false
        // Сначала с профилем получше (High для H.264, Main для H.265) и описанием цвета; не вышло —
        // проще, как предложит кодировщик.
        for (attempt in 0..2) {
            val withProfile = attempt < 2
            val withColor = attempt == 0
            var c: MediaCodec? = null
            try {
                c = if (info != null) MediaCodec.createByCodecName(info.name) else MediaCodec.createEncoderByType(mime)
                c.configure(format(c, withProfile, withColor), null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                c.start()
                codec = c
                running = true
                drainThread = thread(name = "vsd-encoder", isDaemon = true) { drainLoop(c) }
                Log.i(TAG, "encoder ${c.name} $mime ${width}x$height ${bitrate / 1000} kbit/s, profile=$withProfile, color=$withColor")
                return true
            } catch (e: Exception) {
                Log.w(TAG, "encoder $mime ${width}x$height profile=$withProfile color=$withColor", e)
                try { c?.release() } catch (_: Exception) {}
            }
        }
        return false
    }

    private fun format(c: MediaCodec, withProfile: Boolean, withColor: Boolean): MediaFormat {
        val f = MediaFormat.createVideoFormat(mime, width, height)
        f.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
        f.setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
        f.setInteger(MediaFormat.KEY_FRAME_RATE, 30)
        f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1) // ключевой кадр раз в секунду
        f.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)     // без B-кадров: кадры идут по порядку времени
        f.setInteger(MediaFormat.KEY_PRIORITY, 0)         // работа в реальном времени
        if (withColor) {
            // Кадры камеры — в полном диапазоне яркости и цветах BT.601 (как JPEG). Без этой пометки
            // проигрыватели считают диапазон ограниченным: тени и светлые места проваливаются.
            f.setInteger(MediaFormat.KEY_COLOR_RANGE, MediaFormat.COLOR_RANGE_FULL)
            f.setInteger(MediaFormat.KEY_COLOR_STANDARD, MediaFormat.COLOR_STANDARD_BT601_PAL)
            f.setInteger(MediaFormat.KEY_COLOR_TRANSFER, MediaFormat.COLOR_TRANSFER_SDR_VIDEO)
        }
        val caps = try { c.codecInfo.getCapabilitiesForType(mime) } catch (_: Exception) { null }
        try {
            if (caps?.encoderCapabilities?.isBitrateModeSupported(MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR) == true) {
                f.setInteger(MediaFormat.KEY_BITRATE_MODE, MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR)
            }
        } catch (_: Exception) {}
        if (withProfile && caps != null) {
            val want = if (mime == HEVC) MediaCodecInfo.CodecProfileLevel.HEVCProfileMain
                       else MediaCodecInfo.CodecProfileLevel.AVCProfileHigh
            val level = caps.profileLevels.filter { it.profile == want }.maxOfOrNull { it.level }
            if (level != null) {
                f.setInteger(MediaFormat.KEY_PROFILE, want)
                f.setInteger(MediaFormat.KEY_LEVEL, level)
            }
        }
        return f
    }

    /** Кадр — в кодировщик. @return false, если кадр пропущен (кодировщик занят или другой размер). */
    fun encode(image: ImageProxy, ptsUs: Long): Boolean {
        val c = codec ?: return false
        if (!running || image.width != width || image.height != height) return false
        return try {
            val index = c.dequeueInputBuffer(5_000)
            if (index < 0) return false
            val dst = c.getInputImage(index)
            if (dst == null) {
                c.queueInputBuffer(index, 0, 0, ptsUs, 0)
                return false
            }
            copyPlanes(image, dst)
            c.queueInputBuffer(index, 0, width * height * 3 / 2, ptsUs, 0)
            true
        } catch (e: IllegalStateException) { // в том числе MediaCodec.CodecException
            Log.w(TAG, "encode", e)
            failed = true
            false
        } catch (e: Exception) {
            Log.w(TAG, "encode", e)
            false
        }
    }

    /** Попросить ключевой кадр (после переполнения сети). */
    fun requestKeyFrame() {
        try {
            codec?.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) })
        } catch (_: Exception) {}
    }

    /** Изменить поток на ходу: [scale] — доля от обычного (сеть не успевает — сжимаем сильнее). */
    fun setBitrateScale(scale: Float) {
        try {
            codec?.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, (bitrate * scale).toInt()) })
        } catch (e: Exception) {
            Log.w(TAG, "bitrate", e)
        }
    }

    fun stop() {
        running = false
        try { drainThread?.join(500) } catch (_: InterruptedException) {}
        drainThread = null
        try { codec?.stop() } catch (_: Exception) {}
        try { codec?.release() } catch (_: Exception) {}
        codec = null
    }

    /**
     * Копирует YUV 4:2:0 из кадра камеры во входной кадр кодировщика. У камеры и кодировщика
     * могут быть разные шаги строк и пикселей (I420, NV12, NV21) — учитываются оба.
     */
    private fun copyPlanes(src: ImageProxy, dst: Image) {
        val w = width
        val h = height
        if (row.size < w) row = ByteArray(w)

        // Яркость — построчно.
        val sY = src.planes[0]
        val dY = dst.planes[0]
        val sYBuf = sY.buffer
        val dYBuf = dY.buffer
        for (r in 0 until h) {
            sYBuf.position(r * sY.rowStride)
            sYBuf.get(row, 0, w)
            dYBuf.position(r * dY.rowStride)
            dYBuf.put(row, 0, w)
        }
        sYBuf.rewind()

        // Цвет: сначала целиком в массивы, затем раскладка под формат кодировщика.
        val sU = src.planes[1]
        val sV = src.planes[2]
        val uBuf = sU.buffer
        val vBuf = sV.buffer
        uBuf.rewind(); vBuf.rewind()
        val uLen = uBuf.remaining()
        val vLen = vBuf.remaining()
        if (uArr.size < uLen) uArr = ByteArray(uLen)
        if (vArr.size < vLen) vArr = ByteArray(vLen)
        uBuf.get(uArr, 0, uLen); uBuf.rewind()
        vBuf.get(vArr, 0, vLen); vBuf.rewind()

        val cw = w / 2
        val ch = h / 2
        val sUrs = sU.rowStride
        val sUps = sU.pixelStride
        val sVrs = sV.rowStride
        val sVps = sV.pixelStride
        val dU = dst.planes[1]
        val dV = dst.planes[2]
        val dUBuf = dU.buffer
        val dVBuf = dV.buffer
        if (dU.pixelStride == 1 && dV.pixelStride == 1) {
            // Планарный формат (I420): строки целиком.
            if (row.size < max(cw, 1)) row = ByteArray(cw)
            for (r in 0 until ch) {
                var si = r * sUrs
                for (c in 0 until cw) { row[c] = uArr[si]; si += sUps }
                dUBuf.position(r * dU.rowStride); dUBuf.put(row, 0, cw)
                si = r * sVrs
                for (c in 0 until cw) { row[c] = vArr[si]; si += sVps }
                dVBuf.position(r * dV.rowStride); dVBuf.put(row, 0, cw)
            }
        } else {
            // Чередующиеся U и V (NV12/NV21): по точкам, с шагами кодировщика.
            val dUrs = dU.rowStride
            val dUps = dU.pixelStride
            val dVrs = dV.rowStride
            val dVps = dV.pixelStride
            for (r in 0 until ch) {
                var su = r * sUrs
                var sv = r * sVrs
                var du = r * dUrs
                var dv = r * dVrs
                for (c in 0 until cw) {
                    dUBuf.put(du, uArr[su])
                    dVBuf.put(dv, vArr[sv])
                    su += sUps; sv += sVps; du += dUps; dv += dVps
                }
            }
        }
    }

    private fun drainLoop(c: MediaCodec) {
        val info = MediaCodec.BufferInfo()
        try {
            while (running) {
                val index = c.dequeueOutputBuffer(info, 10_000)
                if (index >= 0) {
                    val buf = c.getOutputBuffer(index)
                    if (buf != null && info.size > 0) {
                        val data = ByteArray(info.size)
                        buf.position(info.offset)
                        buf.limit(info.offset + info.size)
                        buf.get(data)
                        var flags = 0
                        if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) flags = flags or Protocol.VIDEO_CONFIG
                        if (info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0) flags = flags or Protocol.VIDEO_KEY
                        sink(info.presentationTimeUs, flags, data)
                    }
                    c.releaseOutputBuffer(index, false)
                } else if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    // Параметры кодека (H.264: SPS и PPS; H.265: VPS, SPS и PPS в csd-0):
                    // часть кодировщиков отдаёт их только здесь.
                    val f = c.outputFormat
                    val parts = listOfNotNull(f.getByteBuffer("csd-0"), f.getByteBuffer("csd-1"))
                    if (parts.isNotEmpty()) {
                        val data = ByteArray(parts.sumOf { it.remaining() })
                        var pos = 0
                        for (p in parts) { val n = p.remaining(); p.get(data, pos, n); pos += n }
                        sink(0, Protocol.VIDEO_CONFIG, data)
                    }
                }
            }
        } catch (e: Exception) {
            if (running) { Log.w(TAG, "drain", e); failed = true }
        }
    }

    companion object {
        private const val TAG = "VideoEncoder"
        const val AVC: String = MediaFormat.MIMETYPE_VIDEO_AVC
        const val HEVC: String = MediaFormat.MIMETYPE_VIDEO_HEVC

        /**
         * Кодировщик для [mime], который тянет [w]×[h] при 30 к/с: сначала аппаратный,
         * затем (если [hardwareOnly] == false) любой. null — подходящего нет.
         */
        fun findEncoder(mime: String, w: Int, h: Int, hardwareOnly: Boolean): MediaCodecInfo? = try {
            val fit = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.filter { info ->
                info.isEncoder && !info.isAlias && info.supportedTypes.any { it.equals(mime, ignoreCase = true) } &&
                    try {
                        info.getCapabilitiesForType(mime).videoCapabilities.areSizeAndRateSupported(w, h, 30.0)
                    } catch (_: Exception) { false }
            }
            fit.firstOrNull { it.isHardwareAccelerated } ?: if (hardwareOnly) null else fit.firstOrNull()
        } catch (e: Exception) {
            null
        }

        /** Есть ли у телефона аппаратный кодировщик H.265 для Full HD. */
        fun hasHardwareHevc(): Boolean = findEncoder(HEVC, 1920, 1080, hardwareOnly = true) != null
    }
}
