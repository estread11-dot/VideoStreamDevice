package com.example.videostreamdevice

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.system.ErrnoException
import android.system.OsConstants
import android.util.Log
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.net.ConnectException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.Executors
import kotlin.concurrent.thread

/**
 * Клиент на планшете. Подключается к телефону и автоматически переподключается
 * при потере связи, пока не вызван [stop].
 *
 * Потоки:
 *  - reader: читает сообщения из сети, хранит только самый свежий непоказанный кадр
 *    (звук, который телефон передаёт для записи на компьютер, планшет пропускает);
 *  - decoder: декодирует JPEG и отдаёт Bitmap на экран, затем подтверждает кадр (ACK);
 *  - pinger: раз в секунду сообщает телефону, что планшет жив.
 */
class StreamClient(
    private val host: String,
    private val port: Int,
    /** Кто мы — для телефона: постоянный номер и название, две строки (см. Protocol.MSG_HELLO). */
    private val hello: String,
    private val cb: Callback,
) {

    /** WAITING — связь есть, но на телефоне ещё не разрешили подключение; REFUSED — там отказали. */
    enum class State { CONNECTING, WAITING, REFUSED, CONNECTED, RECONNECTING, STOPPED }

    data class Status(val flags: Int, val recordingMs: Long, val rttMs: Int)

    interface Callback {
        /** Все колбэки вызываются из фоновых потоков. */
        fun onState(state: State, detail: String)
        fun onStatus(status: Status)
        fun onFrame(bitmap: Bitmap, rotation: Int)
        /** Сведения о телефоне: заряд, место, увеличение (приложение 0.8+). */
        fun onInfo(info: PhoneInfo)
        /** Пояснение с телефона: почему команда не выполнена. */
        fun onNotice(text: String)
    }

    @Volatile private var running = false
    @Volatile private var socket: Socket? = null
    private var worker: Thread? = null
    /** Отправка в текущую сессию (null — сейчас нет связи). */
    @Volatile private var sessionSend: ((Int, Long) -> Unit)? = null
    private val commands = Executors.newSingleThreadExecutor()

    /** Неудачных попыток подряд. Сбрасывается только первым настоящим сообщением телефона. */
    private var attempt = 0
    /** Связь с этим телефоном уже была. */
    private var wasConnected = false
    /** По адресу отвечает что-то другое (роутер, компьютер…). */
    private var foreign = false
    /** Такого имени в сети нет (опечатка в адресе). */
    private var unknownHost = false
    /** Отказов в подключении подряд: телефон в сети, но никто не ждёт зрителей. */
    private var refusals = 0
    /** Экран камеры на телефоне закрыт (а не просто пропала связь): запись, если она шла, закончена. */
    val cameraClosed: Boolean get() = closed
    @Volatile private var closed = false

    /** Команда телефону (MSG_TORCH, MSG_PHONE_RECORD …). Сеть — не в главном потоке. */
    fun sendCommand(type: Int, value: Long) {
        if (commands.isShutdown) return
        commands.execute {
            try { sessionSend?.invoke(type, value) } catch (e: Exception) { Log.i(TAG, "command not sent: ${e.message}") }
        }
    }

    fun start() {
        running = true
        worker = thread(name = "vsd-client", isDaemon = true) { loop() }
    }

    fun stop() {
        running = false
        sessionSend = null
        commands.shutdown()
        try { socket?.close() } catch (_: Exception) {}
        worker?.interrupt()
        cb.onState(State.STOPPED, "")
    }

    private fun loop() {
        while (running) {
            cb.onState(if (attempt == 0) State.CONNECTING else State.RECONNECTING, describeAttempt())
            unknownHost = false
            try {
                val s = Socket()
                socket = s
                s.tcpNoDelay = true
                s.connect(InetSocketAddress(host, port), 3000)
                s.soTimeout = Protocol.READ_TIMEOUT_MS
                runSession(s)
            } catch (e: Exception) {
                unknownHost = e is UnknownHostException
                refusals = if (isRefusal(e)) refusals + 1 else 0
                closed = refusals >= REFUSALS
                Log.i(TAG, "session ended: ${e.message}")
            } finally {
                try { socket?.close() } catch (_: Exception) {}
            }
            if (!running) break
            attempt++
            try {
                Thread.sleep(if (attempt <= 3) 500L else 2000L)
            } catch (_: InterruptedException) {
                break
            }
        }
    }

    private fun describeAttempt(): String = when {
        foreign -> "По адресу $host отвечает не приложение-камера. Проверьте адрес на экране телефона (попытка\u00A0$attempt)…"
        unknownHost -> "Адрес «$host» не найден. Проверьте, как он написан на экране телефона (попытка\u00A0$attempt)…"
        closed && wasConnected -> "Телефон в сети, но экран камеры на нём закрыт. Если шла запись, она закончена и сохранена."
        closed -> "Устройство $host в сети, но камера на нём не открыта.\n" +
            "Откройте на телефоне «Телефон — камера» и сверьте адрес с его экраном."
        attempt == 0 -> "Подключение к $host…"
        wasConnected -> "Нет связи с телефоном. Переподключение (попытка\u00A0$attempt)…"
        attempt < 3 -> "Телефон $host пока не отвечает (попытка\u00A0$attempt)…"
        else -> "Телефон $host не отвечает (попытка\u00A0$attempt).\n" +
            "Откройте на нём «Телефон — камера» и проверьте, что оба устройства в одной сети Wi-Fi."
    }

    private fun isRefusal(e: Exception) =
        e is ConnectException && (e.cause as? ErrnoException)?.errno == OsConstants.ECONNREFUSED

    private class Pending(val jpeg: ByteArray, val rotation: Int, val sentAtMs: Long)

    private fun runSession(s: Socket) {
        val out = DataOutputStream(BufferedOutputStream(s.getOutputStream()))
        val input = DataInputStream(BufferedInputStream(s.getInputStream(), 256 * 1024))
        val outLock = Any()
        val slotLock = Object()
        var slot: Pending? = null
        val aliveFlag = java.util.concurrent.atomic.AtomicBoolean(true)

        fun send(type: Int, value: Long, data: ByteArray? = null) {
            synchronized(outLock) {
                out.writeInt(type)
                out.writeLong(value)
                if (data != null) out.write(data)
                out.flush()
            }
        }
        sessionSend = { type, value -> send(type, value) }

        val pinger = thread(name = "vsd-ping", isDaemon = true) {
            try {
                while (aliveFlag.get()) {
                    send(Protocol.MSG_PING, 0)
                    Thread.sleep(Protocol.HEARTBEAT_MS)
                }
            } catch (_: Exception) {
                aliveFlag.set(false)
                try { s.close() } catch (_: Exception) {}
            }
        }

        val decoder = thread(name = "vsd-decode", isDaemon = true) {
            try {
                while (aliveFlag.get()) {
                    val p: Pending = synchronized(slotLock) {
                        while (slot == null && aliveFlag.get()) slotLock.wait(500)
                        val taken = slot
                        slot = null
                        taken
                    } ?: break
                    val bmp = try {
                        BitmapFactory.decodeByteArray(p.jpeg, 0, p.jpeg.size)
                    } catch (e: OutOfMemoryError) {
                        Log.w(TAG, "no memory for a frame") // пропускаем один кадр, а не всё приложение
                        null
                    }
                    if (bmp != null) cb.onFrame(bmp, p.rotation)
                    send(Protocol.MSG_ACK, p.sentAtMs)
                }
            } catch (_: Exception) {
                aliveFlag.set(false)
                try { s.close() } catch (_: Exception) {}
            }
        }

        var announced = false
        var introduced = false
        var connected = false
        var guestSaid = ""
        try {
            while (running && aliveFlag.get()) {
                val h = try {
                    Protocol.readHeader(input)
                } catch (e: SocketTimeoutException) {
                    throw IOException("телефон не отвечает ${Protocol.READ_TIMEOUT_MS / 1000} с")
                } catch (e: Protocol.FormatException) {
                    foreign = !announced
                    throw e
                }
                val payload = ByteArray(h.payloadLength)
                input.readFully(payload)
                if (!announced) {
                    announced = true
                    attempt = 0
                    foreign = false
                }
                if (!introduced && h.flags and Protocol.FLAG_HELLO != 0) {
                    introduced = true
                    val data = hello.toByteArray(Charsets.UTF_8)
                    send(Protocol.MSG_HELLO, data.size.toLong(), data)
                }
                if (h.flags and Protocol.FLAG_GUEST != 0) {
                    val text = when {
                        h.flags and Protocol.FLAG_DENIED != 0 -> "На телефоне отклонили подключение этого устройства.\n" +
                            "Чтобы телефон спросил снова, закройте на нём камеру и откройте её ещё раз."
                        h.flags and Protocol.FLAG_ASKING != 0 -> "Разрешите подключение на телефоне: на его экране появился вопрос\n" +
                            "об устройстве «${hello.split('\n')[1]}»."
                        else -> continue // телефон ещё узнаёт, кто мы
                    }
                    if (text != guestSaid) cb.onState(if (h.flags and Protocol.FLAG_DENIED != 0) State.REFUSED else State.WAITING, text)
                    guestSaid = text
                    continue
                }
                if (!connected) {
                    connected = true
                    wasConnected = true
                    cb.onState(State.CONNECTED, "Подключено к $host")
                }
                cb.onStatus(Status(h.flags, h.recordingMs, h.rttMs))
                when (h.type) {
                    Protocol.MSG_FRAME -> {
                        val dropped: Pending?
                        synchronized(slotLock) {
                            dropped = slot
                            slot = Pending(payload, h.rotation, h.sentAtMs)
                            slotLock.notifyAll()
                        }
                        // Кадр не успели показать — сразу подтверждаем, чтобы телефон не ждал.
                        if (dropped != null) send(Protocol.MSG_ACK, dropped.sentAtMs)
                    }
                    Protocol.MSG_INFO -> PhoneInfo.fromJson(payload)?.let { cb.onInfo(it) }
                    Protocol.MSG_NOTICE -> cb.onNotice(String(payload, Charsets.UTF_8))
                }
            }
        } finally {
            sessionSend = null
            aliveFlag.set(false)
            try { s.close() } catch (_: Exception) {}
            synchronized(slotLock) { slotLock.notifyAll() }
            pinger.interrupt()
            decoder.join(1000)
        }
    }

    companion object {
        private const val TAG = "StreamClient"
        /** Один-два отказа бывают, и когда телефон на секунду перезапускает сервер. */
        private const val REFUSALS = 3
    }
}
