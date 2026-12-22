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
 */
class MicStreamer(private val sink: (captureTimeUs: Long, sampleRate: Int, pcm: ByteArray) -> Unit) {

    /** Флаг текущего захвата; у каждого запуска свой, чтобы старый поток не мешал новому. */
    @Volatile private var active: AtomicBoolean? = null
    private var worker: Thread? = null

    val isRunning: Boolean get() = active?.get() == true

    /** Вызывать только при выданном разрешении RECORD_AUDIO. @return false, если микрофон недоступен. */
    @SuppressLint("MissingPermission")
    fun start(): Boolean {
        if (isRunning) return true
        var record: AudioRecord? = null
        var rate = 0
        for (candidate in intArrayOf(48000, 44100)) {
            val minBuf = AudioRecord.getMinBufferSize(candidate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            if (minBuf <= 0) continue
            val r = try {
                AudioRecord(MediaRecorder.AudioSource.CAMCORDER, candidate, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT, max(minBuf * 2, candidate / 2 * 2))
            } catch (e: Exception) {
                Log.w(TAG, "AudioRecord $candidate", e); null
            }
            if (r != null && r.state == AudioRecord.STATE_INITIALIZED) { record = r; rate = candidate; break }
            r?.release()
        }
        val rec = record ?: return false
        val flag = AtomicBoolean(true)
        active = flag
        worker = thread(name = "vsd-mic", isDaemon = true) { captureLoop(rec, rate, flag) }
        return true
    }

    fun stop() {
        active?.set(false)
        active = null
        val w = worker
        worker = null
        try { w?.join(1000) } catch (_: InterruptedException) {}
    }

    private fun captureLoop(rec: AudioRecord, rate: Int, running: AtomicBoolean) {
        val chunkFrames = rate / 25 // 40 мс
        val buf = ByteArray(chunkFrames * 2)
        val ts = AudioTimestamp()
        var framesRead = 0L
        try {
            rec.startRecording()
            while (running.get()) {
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
        } catch (e: Exception) {
            Log.w(TAG, "mic capture stopped", e)
        } finally {
            running.set(false)
            try { rec.stop() } catch (_: Exception) {}
            rec.release()
        }
    }

    companion object { private const val TAG = "MicStreamer" }
}
