package com.example.videostreamdevice

import android.content.Context
import android.media.AudioAttributes
import android.media.SoundPool
import android.util.Log

/**
 * Тихие сигналы начала и конца записи (два коротких мягких тона).
 * Звучат через «медиа»-громкость, поэтому слышны и в беззвучном режиме;
 * громкость регулируется кнопками громкости, пока открыто приложение.
 */
class ChimePlayer(context: Context) {
    private val pool = SoundPool.Builder()
        .setMaxStreams(2)
        .setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
        )
        .build()
    private val loaded = HashSet<Int>()
    private val startId: Int
    private val stopId: Int

    init {
        pool.setOnLoadCompleteListener { _, id, status ->
            if (status == 0) loaded.add(id) else Log.w(TAG, "sound $id failed to load: $status")
        }
        startId = pool.load(context, R.raw.chime_start, 1)
        stopId = pool.load(context, R.raw.chime_stop, 1)
    }

    fun playStart() = play(startId)
    fun playStop() = play(stopId)

    private fun play(id: Int) {
        if (id !in loaded) return
        val stream = pool.play(id, VOLUME, VOLUME, 1, 0, 1f)
        if (stream == 0) Log.w(TAG, "sound $id not played")
    }

    fun release() = pool.release()

    companion object {
        private const val TAG = "ChimePlayer"
        private const val VOLUME = 0.6f
        /** Сколько ждать после сигнала перед началом записи, чтобы сигнал не попал в видео. */
        const val PRE_ROLL_MS = 700L
    }
}
