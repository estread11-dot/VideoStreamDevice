package com.example.videostreamdevice

import android.os.SystemClock
import android.util.Log
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/**
 * TCP-сервер на телефоне. Обслуживает одного зрителя (планшет или компьютер).
 * Новое подключение вытесняет старое — это и есть «повторное подключение»:
 * если зритель потерял связь и подключился заново, старый «зависший» сокет
 * закрывается.
 *
 * Сервер полностью независим от записи видео на телефоне: что бы ни происходило
 * с сетью, запись в память телефона продолжается.
 */
class StreamServer(private val listener: Listener) {

    interface Listener {
        /** Вызывается из фоновых потоков. address == null — зритель отключился. */
        fun onClientChanged(address: String?)
        /** Кадр показан у зрителя; latencyMs — от съёмки до показа. */
        fun onFrameDelivered(latencyMs: Int)
        fun onServerError(message: String)
        /** Команда от зрителя: MSG_TORCH, MSG_PHONE_RECORD или MSG_PC_RECORD. */
        fun onCommand(type: Int, value: Long)
        /** Сеть не успевает передавать видео: очередь сброшена, нужен ключевой кадр. */
        fun onVideoOverflow()
        /** Зритель попросил присылать надписи (MSG_OVERLAY_GET); fresh — только что подписался. */
        fun onOverlayGet(value: Long, fresh: Boolean)
        /** От зрителя пришли настройки, логотип или шрифт (MSG_OVERLAY_*_SET). */
        fun onOverlayUpload(type: Int, data: ByteArray)
    }

    /** Флаги состояния. При изменении зритель узнаёт о нём сразу, не дожидаясь кадра. */
    @Volatile var flags: Int = 0
        set(value) {
            if (field != value) {
                field = value
                session?.wake()
            }
        }
    @Volatile var recordingMs: Long = 0

    @Volatile private var running = false
    private var serverSocket: ServerSocket? = null
    private val sessionLock = Any()
    @Volatile private var session: ClientSession? = null

    fun start() {
        if (running) return
        running = true
        thread(name = "vsd-accept", isDaemon = true) { acceptLoop() }
    }

    fun stop() {
        running = false
        try { serverSocket?.close() } catch (_: Exception) {}
        synchronized(sessionLock) {
            session?.close()
            session = null
        }
    }

    val hasClient: Boolean get() = session?.isAlive == true

    /** Стоит ли кодировать новый кадр (есть зритель и он успевает). */
    fun wantsFrame(): Boolean = session?.canAcceptFrame() == true

    fun offerFrame(jpeg: ByteArray, rotation: Int, captureTimeMs: Long) {
        session?.offer(jpeg, rotation, captureTimeMs)
    }

    fun offerAudio(captureTimeUs: Long, sampleRate: Int, pcm: ByteArray) {
        session?.offerAudio(AudioChunk(captureTimeUs, sampleRate, pcm))
    }

    /** Сжатое видео H.264 для записи на компьютер (не пропускается, кроме переполнения сети). */
    fun offerVideo(ptsUs: Long, frameFlags: Int, width: Int, height: Int, rotation: Int, data: ByteArray) {
        session?.offerVideo(VideoChunk(ptsUs, frameFlags, width, height, rotation, data))
    }

    /** Надписи для окна на компьютере (только зрителю, который их попросил). */
    fun offerOverlay(type: Int, data: ByteArray) {
        session?.offerControl(type, data)
    }

    /** Текущий зритель попросил присылать надписи. */
    val overlayWanted: Boolean get() = session?.overlayWanted == true

    private class AudioChunk(val captureTimeUs: Long, val sampleRate: Int, val pcm: ByteArray)
    private class VideoChunk(
        val ptsUs: Long, val frameFlags: Int, val width: Int, val height: Int, val rotation: Int, val data: ByteArray,
    )

    private fun acceptLoop() {
        while (running) {
            try {
                val ss = ServerSocket()
                ss.reuseAddress = true
                ss.bind(InetSocketAddress(Protocol.PORT))
                serverSocket = ss
                while (running) {
                    val socket = ss.accept()
                    socket.tcpNoDelay = true
                    socket.soTimeout = Protocol.READ_TIMEOUT_MS
                    // Небольшой буфер отправки: меньше кадров «застревает» в пути.
                    socket.sendBufferSize = 128 * 1024
                    val newSession = ClientSession(socket)
                    synchronized(sessionLock) {
                        session?.close()
                        session = newSession
                    }
                    newSession.start()
                    listener.onClientChanged(socket.inetAddress?.hostAddress ?: "?")
                }
            } catch (e: Exception) {
                if (running) {
                    Log.w(TAG, "server error", e)
                    listener.onServerError("Ошибка сервера: ${e.message}. Повтор…")
                    try { serverSocket?.close() } catch (_: Exception) {}
                    SystemClock.sleep(1000)
                }
            }
        }
    }

    private inner class ClientSession(private val socket: Socket) {
        private val out = DataOutputStream(BufferedOutputStream(socket.getOutputStream(), 64 * 1024))
        private val lock = Object()
        private var pendingJpeg: ByteArray? = null
        private var pendingRotation = 0
        private var pendingCaptureMs = 0L
        private val audioQueue = ArrayDeque<AudioChunk>()
        private val videoQueue = ArrayDeque<VideoChunk>()
        private var videoBytes = 0L
        /** Надписи, логотип, шрифт: от каждого вида отправляется только последнее. */
        private val control = LinkedHashMap<Int, ByteArray>()
        @Volatile var overlayWanted = false
        /** Новый зритель получает видео только с параметров кодека или ключевого кадра. */
        private var dropUntilKey = true
        private val inFlight = AtomicInteger(0)
        @Volatile private var lastLatencyMs = -1
        private val alive = AtomicBoolean(true)
        val isAlive: Boolean get() = alive.get()
        private var lastSentAt = 0L
        private var lastSentFlags = -1

        fun start() {
            thread(name = "vsd-writer", isDaemon = true) { writerLoop() }
            thread(name = "vsd-reader", isDaemon = true) { readerLoop() }
        }

        fun canAcceptFrame() = isAlive && inFlight.get() < Protocol.MAX_IN_FLIGHT

        fun offer(jpeg: ByteArray, rotation: Int, captureMs: Long) {
            synchronized(lock) {
                pendingJpeg = jpeg // старый неотправленный кадр выбрасывается
                pendingRotation = rotation
                pendingCaptureMs = captureMs
                lock.notifyAll()
            }
        }

        fun offerAudio(chunk: AudioChunk) {
            synchronized(lock) {
                audioQueue.addLast(chunk)
                // Сеть стоит дольше ~4 с — выбрасываем самое старое: компьютер заполнит пропуск тишиной.
                while (audioQueue.size > MAX_AUDIO_CHUNKS) audioQueue.removeFirst()
                lock.notifyAll()
            }
        }

        fun offerVideo(chunk: VideoChunk) {
            val isKey = chunk.frameFlags and Protocol.VIDEO_KEY != 0
            val isConfig = chunk.frameFlags and Protocol.VIDEO_CONFIG != 0
            var overflow = false
            synchronized(lock) {
                // После переполнения ждём ключевой кадр: без него кадры не раскодировать.
                if (dropUntilKey && !isKey && !isConfig) return
                if (isKey) dropUntilKey = false
                videoQueue.addLast(chunk)
                videoBytes += chunk.data.size
                if (videoBytes > MAX_VIDEO_BYTES) {
                    // Сеть не успевает ~10 с видео — сбрасываем очередь (параметры кодека оставляем).
                    val config = videoQueue.lastOrNull { it.frameFlags and Protocol.VIDEO_CONFIG != 0 }
                    videoQueue.clear()
                    videoBytes = 0
                    if (config != null) { videoQueue.addLast(config); videoBytes = config.data.size.toLong() }
                    dropUntilKey = true
                    overflow = true
                }
                lock.notifyAll()
            }
            if (overflow) listener.onVideoOverflow()
        }

        fun offerControl(type: Int, data: ByteArray) {
            if (!overlayWanted) return
            synchronized(lock) {
                control.remove(type)
                control[type] = data
                lock.notifyAll()
            }
        }

        fun wake() {
            synchronized(lock) { lock.notifyAll() }
        }

        private fun writerLoop() {
            try {
                while (isAlive) {
                    var jpeg: ByteArray? = null
                    var rotation = 0
                    var captureMs = 0L
                    var audio: AudioChunk? = null
                    var video: VideoChunk? = null
                    var ctlType = 0
                    var ctl: ByteArray? = null
                    synchronized(lock) {
                        val frameReady = pendingJpeg != null && inFlight.get() < Protocol.MAX_IN_FLIGHT
                        if (audioQueue.isEmpty() && videoQueue.isEmpty() && control.isEmpty() && !frameReady &&
                            flags == lastSentFlags) {
                            lock.wait(250)
                        }
                        // Порядок важности: звук, надписи (редко и немного), видео для записи, картинка для окна.
                        audio = audioQueue.removeFirstOrNull()
                        if (audio == null && control.isNotEmpty()) {
                            val e = control.entries.first()
                            ctlType = e.key
                            ctl = e.value
                            control.remove(e.key)
                        }
                        if (audio == null && ctl == null) {
                            video = videoQueue.removeFirstOrNull()
                            video?.let { videoBytes -= it.data.size }
                        }
                        if (audio == null && video == null && pendingJpeg != null && inFlight.get() < Protocol.MAX_IN_FLIGHT) {
                            jpeg = pendingJpeg
                            rotation = pendingRotation
                            captureMs = pendingCaptureMs
                            pendingJpeg = null
                        }
                    }
                    if (!isAlive) break
                    val now = SystemClock.elapsedRealtime()
                    val f = flags
                    val chunk = audio
                    val vid = video
                    val frame = jpeg
                    val ctlData = ctl
                    when {
                        chunk != null -> Protocol.writeAudio(out, f, chunk.sampleRate, chunk.captureTimeUs,
                            now, recordingMs, lastLatencyMs, chunk.pcm)
                        ctlData != null -> Protocol.writeMessage(out, ctlType, 0, f, now, recordingMs, lastLatencyMs, ctlData)
                        vid != null -> Protocol.writeVideo(out, f, vid.rotation, now, recordingMs, lastLatencyMs,
                            vid.ptsUs, vid.frameFlags, vid.width, vid.height, vid.data)
                        frame != null -> {
                            inFlight.incrementAndGet()
                            Protocol.writeMessage(out, Protocol.MSG_FRAME, rotation, f, captureMs,
                                recordingMs, lastLatencyMs, frame)
                        }
                        f != lastSentFlags || now - lastSentAt >= Protocol.HEARTBEAT_MS ->
                            // Нет кадров (камера запускается / зритель не успевает) или изменилось
                            // состояние — сообщаем его, чтобы зритель знал, что связь жива.
                            Protocol.writeMessage(out, Protocol.MSG_STATUS, 0, f, now,
                                recordingMs, lastLatencyMs, null)
                        else -> continue
                    }
                    lastSentAt = now
                    lastSentFlags = f
                }
            } catch (e: Exception) {
                Log.i(TAG, "writer finished: ${e.message}")
            } finally {
                closeAndNotify()
            }
        }

        private fun readerLoop() {
            try {
                val input = DataInputStream(BufferedInputStream(socket.getInputStream()))
                while (isAlive) {
                    val type = input.readInt()
                    val value = input.readLong()
                    when (type) {
                        Protocol.MSG_ACK -> {
                            if (inFlight.decrementAndGet() < 0) inFlight.set(0)
                            val latency = (SystemClock.elapsedRealtime() - value).toInt()
                            lastLatencyMs = latency
                            listener.onFrameDelivered(latency)
                            synchronized(lock) { lock.notifyAll() }
                        }
                        Protocol.MSG_PING -> Unit
                        Protocol.MSG_TORCH, Protocol.MSG_PHONE_RECORD, Protocol.MSG_PC_RECORD ->
                            listener.onCommand(type, value)
                        Protocol.MSG_OVERLAY_GET -> {
                            val was = overlayWanted
                            overlayWanted = value and 1L != 0L
                            if (!overlayWanted) synchronized(lock) { control.clear() }
                            listener.onOverlayGet(value, overlayWanted && !was)
                        }
                        Protocol.MSG_OVERLAY_SET, Protocol.MSG_OVERLAY_LOGO_SET, Protocol.MSG_OVERLAY_FONT_SET -> {
                            if (value < 0 || value > Protocol.MAX_UPLOAD) throw IOException("Слишком большие данные: $value")
                            val data = ByteArray(value.toInt())
                            input.readFully(data)
                            listener.onOverlayUpload(type, data)
                        }
                        // Неизвестное сообщение от более новой версии — пропускаем, а не рвём связь.
                        else -> Log.w(TAG, "unknown message $type ignored")
                    }
                }
            } catch (e: SocketTimeoutException) {
                Log.i(TAG, "client silent for ${Protocol.READ_TIMEOUT_MS} ms, dropping")
            } catch (e: Exception) {
                Log.i(TAG, "reader finished: ${e.message}")
            } finally {
                closeAndNotify()
            }
        }

        /** @return true, если именно этот вызов закрыл сессию. */
        fun close(): Boolean {
            val closedNow = alive.compareAndSet(true, false)
            try { socket.close() } catch (_: Exception) {}
            synchronized(lock) { lock.notifyAll() }
            return closedNow
        }

        private fun closeAndNotify() {
            if (!close()) return
            val isCurrent = synchronized(sessionLock) {
                if (session === this) { session = null; true } else false
            }
            if (isCurrent && running) listener.onClientChanged(null)
        }
    }

    companion object {
        private const val TAG = "StreamServer"
        /** ~4 секунды звука кусками по 40 мс. */
        private const val MAX_AUDIO_CHUNKS = 100
        /** ~10 секунд Full HD видео: дальше очередь сбрасывается до ключевого кадра. */
        private const val MAX_VIDEO_BYTES = 12L * 1024 * 1024
    }
}
