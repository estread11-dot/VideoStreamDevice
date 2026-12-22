package com.example.videostreamdevice

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTimestamp
import android.media.MediaRecorder
import android.os.SystemClock
import android.util.Log
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import kotlin.math.abs
import kotlin.math.max

/**
 * Захват звука с микрофона телефона для записи на компьютер.
 * Звук отдаётся кусками по 40 мс (PCM 16 бит, моно) вместе с точным временем
 * первого отсчёта по часам телефона (elapsedRealtime) — по этому времени компьютер
 * совмещает звук с кадрами.
 *
 * Источник CAMCORDER — тот же, что использует запись видео в самом телефоне.
 *
 * Если микрофон не запустился или замолчал посреди записи (его занял звонок или другое приложение),
 * вызывается onState(false), а захват каждую секунду пробует начаться снова — до [stop].
 * Звук вернулся — onState(true). Оба вызова — из фонового потока.
 */
class MicStreamer(
    private val onState: (ok: Boolean) -> Unit,
    private val sink: (captureTimeUs: Long, sampleRate: Int, pcm: ByteArray) -> Unit,
) {

    /** Флаг текущего захвата; у каждого запуска свой, чтобы старый поток не мешал новому. */
    @Volatile private var active: AtomicBoolean? = null
    private var worker: Thread? = null

    private val isStarted: Boolean get() = active?.get() == true
    /** Звук действительно идёт. */
    @Volatile var isRunning = false
        private set

    /** Вызывать только при выданном разрешении RECORD_AUDIO. @return false, если микрофон сейчас недоступен (пробуем дальше). */
    fun start(): Boolean {
        if (isStarted) return isRunning
        val flag = AtomicBoolean(true)
        active = flag
        val first = open()
        isRunning = first != null
        worker = thread(name = "vsd-mic", isDaemon = true) { captureLoop(first, flag) }
        return first != null
    }

    /** Частота, с которой микрофон уже работал: посреди записи она не должна меняться. */
    private var goodRate = 48000

    /** Готовый к чтению микрофон или null. */
    @SuppressLint("MissingPermission")
    private fun open(): AudioRecord? {
        for (rate in if (goodRate == 44100) intArrayOf(44100, 48000) else intArrayOf(48000, 44100)) {
            val minBuf = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            if (minBuf <= 0) continue
            val r = try {
                AudioRecord(MediaRecorder.AudioSource.CAMCORDER, rate, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT, max(minBuf * 2, rate / 2 * 2))
            } catch (e: Exception) {
                Log.w(TAG, "AudioRecord $rate", e); null
            } ?: continue
            try {
                if (r.state == AudioRecord.STATE_INITIALIZED) {
                    r.startRecording()
                    if (r.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                        goodRate = rate
                        return r
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "startRecording $rate", e)
            }
            r.release()
        }
        return null
    }

    fun stop() {
        active?.set(false)
        active = null
        isRunning = false
        val w = worker
        worker = null
        w?.interrupt() // если ждёт секунду перед новой попыткой
        try { w?.join(1000) } catch (_: InterruptedException) {}
    }

    private fun captureLoop(first: AudioRecord?, running: AtomicBoolean) {
        var rec = first
        while (running.get()) {
            val r = rec ?: open()?.also { if (running.get()) { isRunning = true; onState(true) } }
            rec = null
            if (r != null) {
                try {
                    capture(r, running)
                } catch (e: Exception) {
                    Log.w(TAG, "mic capture stopped", e)
                } finally {
                    try { r.stop() } catch (_: Exception) {}
                    r.release()
                }
                if (!running.get()) break
                isRunning = false
                onState(false)
            }
            try { Thread.sleep(1000) } catch (_: InterruptedException) { break }
        }
        if (active == null) isRunning = false
    }

    private fun capture(rec: AudioRecord, running: AtomicBoolean) {
        val rate = rec.sampleRate
        val chunkFrames = rate / 25 // 40 мс
        val buf = ByteArray(chunkFrames * 2)
        val ts = AudioTimestamp()
        var framesRead = 0L
        var silenced = false
        while (running.get()) {
            // Микрофон отдали другому приложению (звонок, диктофон): Android вместо звука присылает тишину.
            if (framesRead / chunkFrames % 25 == 0L) {
                val now = rec.activeRecordingConfiguration?.isClientSilenced == true
                if (now != silenced) { silenced = now; onState(!now) }
            }
            var off = 0
            while (off < buf.size && running.get()) {
                val n = rec.read(buf, off, buf.size - off)
                if (n < 0) throw IllegalStateException("AudioRecord.read = $n")
                off += n
            }
            if (!running.get() || off == 0) break
            val chunkStart = framesRead
            framesRead += off / 2
            val nowUs = SystemClock.elapsedRealtimeNanos() / 1000
            // Время первого отсчёта куска. Основной способ — отметка времени самого
            // AudioRecord (те же часы BOOTTIME, что и у elapsedRealtime).
            var captureUs = if (rec.getTimestamp(ts, AudioTimestamp.TIMEBASE_BOOTTIME) == AudioRecord.SUCCESS) {
                (ts.nanoTime + (chunkStart - ts.framePosition) * 1_000_000_000L / rate) / 1000
            } else {
                nowUs - (off / 2) * 1_000_000L / rate
            }
            // Защита от странных значений у некоторых устройств.
            if (abs(nowUs - captureUs) > 2_000_000) captureUs = nowUs - (off / 2) * 1_000_000L / rate
            sink(captureUs, rate, buf.copyOf(off))
        }
    }

    companion object { private const val TAG = "MicStreamer" }
}
