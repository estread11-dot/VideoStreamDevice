package com.example.videostreamdevice

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Log
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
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
class StreamClient(private val host: String, private val port: Int, private val cb: Callback) {

    enum class State { CONNECTING, CONNECTED, RECONNECTING, STOPPED }

    data class Status(val flags: Int, val recordingMs: Long, val rttMs: Int)

    interface Callback {
        /** Все колбэки вызываются из фоновых потоков. */
        fun onState(state: State, detail: String)
        fun onStatus(status: Status)
        fun onFrame(bitmap: Bitmap, rotation: Int)
    }

    @Volatile private var running = false
    @Volatile private var socket: Socket? = null
    private var worker: Thread? = null
    /** Отправка в текущую сессию (null — сейчас нет связи). */
    @Volatile private var sessionSend: ((Int, Long) -> Unit)? = null
    private val commands = Executors.newSingleThreadExecutor()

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
        var attempt = 0
        while (running) {
            cb.onState(if (attempt == 0) State.CONNECTING else State.RECONNECTING,
                if (attempt == 0) "Подключение к $host…" else "Нет связи с телефоном. Переподключение (попытка $attempt)…")
            try {
                val s = Socket()
                socket = s
                s.tcpNoDelay = true
                s.connect(InetSocketAddress(host, port), 3000)
                s.soTimeout = Protocol.READ_TIMEOUT_MS
                attempt = 0
                runSession(s)
            } catch (e: Exception) {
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

    private class Pending(val jpeg: ByteArray, val rotation: Int, val sentAtMs: Long)

    private fun runSession(s: Socket) {
        val out = DataOutputStream(BufferedOutputStream(s.getOutputStream()))
        val input = DataInputStream(BufferedInputStream(s.getInputStream(), 256 * 1024))
        val outLock = Any()
        val slotLock = Object()
        var slot: Pending? = null
        val aliveFlag = java.util.concurrent.atomic.AtomicBoolean(true)

        fun send(type: Int, value: Long) {
            synchronized(outLock) {
                out.writeInt(type)
                out.writeLong(value)
                out.flush()
            }
        }
        sessionSend = ::send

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
                    val bmp = BitmapFactory.decodeByteArray(p.jpeg, 0, p.jpeg.size)
                    if (bmp != null) cb.onFrame(bmp, p.rotation)
                    send(Protocol.MSG_ACK, p.sentAtMs)
                }
            } catch (_: Exception) {
                aliveFlag.set(false)
                try { s.close() } catch (_: Exception) {}
            }
        }

        var announced = false
        try {
            while (running && aliveFlag.get()) {
                val h = try {
                    Protocol.readHeader(input)
                } catch (e: SocketTimeoutException) {
                    throw java.io.IOException("телефон не отвечает ${Protocol.READ_TIMEOUT_MS / 1000} с")
                }
                val payload = ByteArray(h.payloadLength)
                input.readFully(payload)
                if (!announced) {
                    announced = true
                    cb.onState(State.CONNECTED, "Подключено к $host")
                }
                cb.onStatus(Status(h.flags, h.recordingMs, h.rttMs))
                if (h.type == Protocol.MSG_FRAME) {
                    val dropped: Pending?
                    synchronized(slotLock) {
                        dropped = slot
                        slot = Pending(payload, h.rotation, h.sentAtMs)
                        slotLock.notifyAll()
                    }
                    // Кадр не успели показать — сразу подтверждаем, чтобы телефон не ждал.
                    if (dropped != null) send(Protocol.MSG_ACK, dropped.sentAtMs)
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

    companion object { private const val TAG = "StreamClient" }
}
