package com.example.videostreamdevice

/**
 * Звук и сжатое видео записи на компьютер, которые ждут отправки.
 *
 * Очередь живёт дольше подключения. Если связь пропала, телефон продолжает снимать; подключившись
 * снова, компьютер сообщает, какой кадр получил последним (MSG_PC_RESUME), и телефон досылает
 * остальное — в записи нет ни пропуска, ни застывшего кадра. Поэтому здесь хранятся и недавно
 * отправленные куски: последние из них могли не дойти.
 *
 * Получатель один ([attach]); куски достаёт только он — поток старого подключения ничего не заберёт.
 */
class RecordingQueue(private val maxVideoBytes: Long = MAX_VIDEO_BYTES) {

    class Audio(val captureTimeUs: Long, val sampleRate: Int, val pcm: ByteArray)

    class Video(
        val ptsUs: Long, val frameFlags: Int, val width: Int, val height: Int, val rotation: Int, val data: ByteArray,
    ) {
        val isConfig: Boolean get() = frameFlags and Protocol.VIDEO_CONFIG != 0
        val isKey: Boolean get() = frameFlags and Protocol.VIDEO_KEY != 0
        /** Отметка конца записи: кадра в ней нет. */
        val isEnd: Boolean get() = frameFlags and Protocol.VIDEO_END != 0
    }

    private val audio = ArrayDeque<Audio>()
    private val video = ArrayDeque<Video>()
    private val sentAudio = ArrayDeque<Audio>()
    private val sentVideo = ArrayDeque<Video>()
    private var sentBytes = 0L
    /** Последние параметры кодека: с них начинается передача новому подключению. */
    private var config: Video? = null
    /** Следующим можно принять только ключевой кадр: без него остальные не раскодировать. */
    private var needKey = true
    private var opened = false
    /** Запись остановлена, но её конец ждёт компьютер, с которым пропала связь. */
    private var keepRest = false
    /** Время первого кадра нынешней записи. */
    private var firstUs = NO_FRAMES
    private var owner: Any? = null
    /** Номер текущей записи: опоздавшие кадры и остановка прошлой записи новую не заденут. */
    private var current = 0

    /** Сколько сжатого видео ждёт отправки, байт. */
    @Volatile var videoBytes = 0L
        private set

    /** Начать новую запись: остатки прошлой не нужны. @return номер записи. */
    @Synchronized fun open(): Int {
        clear()
        opened = true
        return ++current
    }

    /**
     * Запись [id] остановлена: новое не принимается, получателю досылается остаток и отметка конца.
     * @param keep получатель сейчас без связи, но ещё может вернуться: остаток ждёт его до [clear]
     */
    @Synchronized fun finish(id: Int, keep: Boolean = false) {
        if (!opened || id != current) return
        if (owner == null && !keep) { clear(); return }
        opened = false
        keepRest = keep
        video.addLast(Video(0, Protocol.VIDEO_END, 0, 0, 0, ByteArray(0)))
    }

    @Synchronized fun clear() {
        opened = false
        keepRest = false
        firstUs = NO_FRAMES
        owner = null
        config = null
        needKey = true
        audio.clear(); video.clear()
        sentAudio.clear(); sentVideo.clear()
        videoBytes = 0; sentBytes = 0
    }

    /** Запись идёт, или конец остановленной ещё ждёт компьютер. */
    @get:Synchronized val canResume: Boolean get() = opened || keepRest

    /** Кадр с таким временем — из нынешней записи: компьютер, у которого он есть, её уже получал. */
    @Synchronized fun covers(ptsUs: Long): Boolean = opened && firstUs != NO_FRAMES && ptsUs >= firstUs

    /**
     * Дальше куски получает [newOwner]. [receivedUs] — время последнего кадра, который у него уже есть:
     * -1 — ни одного (связь пропала в самом начале), [NOT_TOLD] — не сообщил, программа на компьютере старая.
     * @return false — продолжить можно только с нового ключевого кадра, его надо запросить.
     */
    @Synchronized fun attach(newOwner: Any, receivedUs: Long = NOT_TOLD): Boolean {
        owner = newOwner
        val told = receivedUs != NOT_TOLD
        val last = if (!told) -1 else sentVideo.indexOfLast { !it.isConfig && !it.isEnd && it.ptsUs <= receivedUs }
        val again = when {
            !told -> emptyList()
            last >= 0 -> sentVideo.drop(last + 1) // продолжаем ровно с места обрыва
            else -> sentVideo.toList()
        }
        // Параметры кодека пойдут первыми; те же, что не успели отправить в прошлый раз, повторять незачем.
        if (config != null && video.firstOrNull() === config) videoBytes -= video.removeFirst().data.size
        for (v in again.asReversed()) if (!v.isConfig) { video.addFirst(v); videoBytes += v.data.size }
        if (last < 0) while (video.isNotEmpty() && !video.first().isKey && !video.first().isEnd) {
            videoBytes -= video.removeFirst().data.size
        }
        if (last < 0 && video.isEmpty()) needKey = true
        config?.let { video.addFirst(it); videoBytes += it.data.size }
        // Немного звука с запасом: лишнее компьютер обрежет по времени.
        if (told) {
            for (a in sentAudio.asReversed()) if (a.captureTimeUs > receivedUs - 1_000_000) audio.addFirst(a)
        }
        // Последний полученный кадр помним и дальше: если связь снова пропадёт раньше, чем дойдёт хоть один новый,
        // компьютер назовёт то же место.
        val seen = sentVideo.getOrNull(last)
        sentAudio.clear(); sentVideo.clear(); sentBytes = 0
        if (seen != null) { sentVideo.addLast(seen); sentBytes = seen.data.size.toLong() }
        return !needKey
    }

    /** Связь с получателем пропала: копим до [attach] (а если запись уже остановлена и его не ждут — досылать некому). */
    @Synchronized fun detach() { if (opened || keepRest) owner = null else clear() }

    @Synchronized fun offerAudio(a: Audio) {
        if (!opened) return
        audio.addLast(a)
        while (audio.size > MAX_AUDIO_CHUNKS) audio.removeFirst()
    }

    /** Кадр записи [id]. @return false — очередь переполнилась и опустела: нужен новый ключевой кадр. */
    @Synchronized fun offerVideo(id: Int, v: Video): Boolean {
        if (!opened || id != current) return true
        if (v.isConfig) config = v
        if (v.isKey) needKey = false
        if (needKey && !v.isConfig) return true
        if (firstUs == NO_FRAMES && !v.isConfig) firstUs = v.ptsUs
        video.addLast(v)
        videoBytes += v.data.size
        if (videoBytes <= maxVideoBytes) return true
        // Выбрасываем самое старое, целыми группами — до следующего ключевого кадра.
        while (videoBytes > maxVideoBytes * 3 / 4 && video.isNotEmpty()) {
            do videoBytes -= video.removeFirst().data.size while (video.isNotEmpty() && !video.first().isKey)
        }
        sentVideo.clear(); sentBytes = 0 // с места обрыва уже не продолжить
        config?.let { video.addFirst(it); videoBytes += it.data.size }
        if (video.any { it.isKey }) return true
        needKey = true
        return false
    }

    @Synchronized fun hasDataFor(who: Any): Boolean = owner === who && (audio.isNotEmpty() || video.isNotEmpty())

    @Synchronized fun pollAudio(who: Any): Audio? {
        if (owner !== who) return null
        val a = audio.removeFirstOrNull() ?: return null
        sentAudio.addLast(a)
        while (sentAudio.size > SENT_AUDIO_CHUNKS) sentAudio.removeFirst()
        return a
    }

    @Synchronized fun pollVideo(who: Any): Video? {
        if (owner !== who) return null
        val v = video.removeFirstOrNull() ?: return null
        videoBytes -= v.data.size
        if (v.isEnd && !keepRest) { clear(); return v }
        sentVideo.addLast(v)
        sentBytes += v.data.size
        while (sentBytes > SENT_VIDEO_BYTES && sentVideo.size > 1) sentBytes -= sentVideo.removeFirst().data.size
        return v
    }

    companion object {
        /** Компьютер не сообщил, что у него уже есть. */
        const val NOT_TOLD = Long.MIN_VALUE
        private const val NO_FRAMES = Long.MAX_VALUE
        /** ~20 с Full HD в H.264 и ~30 с в H.265. */
        const val MAX_VIDEO_BYTES = 24L * 1024 * 1024
        /** 40 с звука кусками по 40 мс. */
        private const val MAX_AUDIO_CHUNKS = 1000
        /** Отправленное хранится несколько секунд: столько может «застрять» в сети при обрыве. */
        private const val SENT_VIDEO_BYTES = 6L * 1024 * 1024
        private const val SENT_AUDIO_CHUNKS = 200
    }
}
