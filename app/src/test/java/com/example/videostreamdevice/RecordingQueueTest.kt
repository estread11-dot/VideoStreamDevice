package com.example.videostreamdevice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

class RecordingQueueTest {
    private val pc = Any()
    private val pcAgain = Any()

    /** Кадр [n]: 30 кадров/с, ключевой — каждый 30-й. */
    private fun frame(n: Int, size: Int = 100) =
        RecordingQueue.Video(n * 33_333L, if (n % 30 == 0) Protocol.VIDEO_KEY else 0, 1920, 1080, 90, ByteArray(size))
    private val config = RecordingQueue.Video(0, Protocol.VIDEO_CONFIG, 1920, 1080, 90, ByteArray(20))

    /** Кадр текущей записи (в этих тестах запись одна — № 1, если не сказано иначе). */
    private fun RecordingQueue.video(v: RecordingQueue.Video, id: Int = 1) = offerVideo(id, v)

    private fun RecordingQueue.drain(who: Any, max: Int = Int.MAX_VALUE): List<Int> {
        val out = ArrayList<Int>()
        while (out.size < max) {
            val v = pollVideo(who) ?: break
            out += when {
                v.isConfig -> -1
                v.frameFlags and Protocol.VIDEO_END != 0 -> -2
                else -> ((v.ptsUs + 16_000) / 33_333).toInt()
            }
        }
        return out
    }

    @Test fun startsWithConfigAndKeyFrame() {
        val q = RecordingQueue()
        q.video(frame(0)) // запись ещё не начата
        q.open(); q.attach(pc)
        q.video(frame(7)); q.video(config); q.video(frame(29)); q.video(frame(30)); q.video(frame(31))
        assertEquals(listOf(-1, 30, 31), q.drain(pc))
        assertEquals(0L, q.videoBytes)
    }

    @Test fun continuesExactlyWhereTheComputerStopped() {
        val q = RecordingQueue()
        q.open(); q.attach(pc)
        q.video(config)
        for (i in 0..50) q.video(frame(i))
        assertEquals(41, q.drain(pc, 41).size) // отправили по 39-й кадр, но дошли только по 35-й
        q.detach()
        for (i in 51..400) q.video(frame(i)) // связи нет — снимаем дальше
        assertNull(q.pollVideo(pc))
        q.attach(pcAgain, 35 * 33_333L)
        assertNull("старое подключение ничего не забирает", q.pollVideo(pc))
        assertEquals(listOf(-1) + (36..400), q.drain(pcAgain))
    }

    @Test fun linkLostBeforeTheFirstFrameSendsTheRecordingFromTheStart() {
        val q = RecordingQueue()
        fun a(n: Int) = RecordingQueue.Audio(n * 40_000L, 48000, ByteArray(10))
        q.open(); q.attach(pc)
        q.video(config)
        for (i in 0..20) { q.video(frame(i)); q.offerAudio(a(i)) }
        assertEquals(22, q.drain(pc).size) // отправили, но всё застряло в сети
        repeat(21) { q.pollAudio(pc) }
        q.detach()
        for (i in 21..40) q.video(frame(i))
        q.attach(pcAgain, -1) // «у меня нет ни одного кадра»
        assertEquals(listOf(-1) + (0..40), q.drain(pcAgain))
        assertEquals(21, generateSequence { q.pollAudio(pcAgain) }.count())
    }

    @Test fun oldComputerGetsKeyFrameAfterTheGap() {
        val q = RecordingQueue()
        q.open(); q.attach(pc)
        q.video(config)
        for (i in 0..50) q.video(frame(i))
        q.drain(pc, 41)
        q.detach()
        for (i in 51..70) q.video(frame(i))
        q.attach(pcAgain) // программа 1.3 не сообщает, что получила
        assertEquals(listOf(-1) + (60..70), q.drain(pcAgain))
    }

    @Test fun nothingBufferedMeansWaitForKeyFrame() {
        val q = RecordingQueue()
        q.open(); q.attach(pc)
        q.video(config)
        for (i in 0..45) q.video(frame(i))
        q.drain(pc)
        q.attach(pcAgain)
        q.video(frame(46))
        assertEquals(listOf(-1), q.drain(pcAgain))
        q.video(frame(47)); q.video(frame(60)); q.video(frame(61))
        assertEquals(listOf(60, 61), q.drain(pcAgain))
    }

    @Test fun overflowDropsOldestWholeGroups() {
        val q = RecordingQueue(maxVideoBytes = 100_000) // ~3,3 группы по 30 кадров
        q.open(); q.attach(pc)
        q.video(config)
        for (i in 0..5) q.video(frame(i, 1000))
        q.drain(pc)
        q.detach()
        for (i in 6..299) assertTrue(q.video(frame(i, 1000)))
        assertTrue(q.videoBytes <= 100_000)
        q.attach(pcAgain, 5 * 33_333L)
        val got = q.drain(pcAgain)
        assertEquals(-1, got[0])
        assertEquals("начинается с ключевого кадра", 0, got[1] % 30)
        assertEquals((got[1]..299).toList(), got.drop(1)) // дальше без пропусков и до самого конца
        assertTrue("сохранилось не меньше 2 с", got.size > 60)
    }

    @Test fun hugeFrameAsksForNewKeyFrame() {
        val q = RecordingQueue(maxVideoBytes = 1000)
        q.open(); q.attach(pc)
        q.video(config)
        assertFalse(q.video(frame(0, 5000)))
        assertTrue(q.video(frame(1)))
        assertEquals(listOf(-1, -1), listOf(q.drain(pc).first(), -1))
        q.video(frame(30))
        assertEquals(listOf(30), q.drain(pc))
    }

    @Test fun tailIsDeliveredAndMarked() {
        val q = RecordingQueue()
        q.open(); q.attach(pc)
        q.video(config)
        for (i in 0..9) q.video(frame(i))
        q.finish(1)
        q.video(frame(10)) // после остановки не нужно
        assertEquals(listOf(-1) + (0..9) + listOf(-2), q.drain(pc))
        assertFalse(q.hasDataFor(pc))
        assertFalse(q.canResume)
    }

    /** Запись остановили без компьютера, он вернулся, и связь снова пропала — хоть посреди остатка, хоть перед самым концом. */
    @Test fun breaksAfterTheStopLoseNothing() {
        for (sentBefore in listOf(0, 5, 100)) {
            val q = RecordingQueue()
            val third = Any()
            q.open(); q.attach(pc)
            q.video(config)
            for (i in 0..50) q.video(frame(i))
            q.drain(pc, 41)
            q.detach()
            for (i in 51..70) q.video(frame(i))
            q.finish(1, keep = true)
            q.attach(pcAgain, 35 * 33_333L)
            q.drain(pcAgain, sentBefore) // ушло с телефона (100 — вместе с отметкой конца), но до компьютера не дошло
            q.detach()
            assertTrue(q.canResume)
            assertTrue(q.attach(third, 35 * 33_333L))
            assertEquals(listOf(-1) + (36..70) + listOf(-2), q.drain(third))
            q.clear()
            assertFalse(q.canResume)
        }
    }

    @Test fun stoppedWithoutTheComputerTheRestWaitsForIt() {
        val q = RecordingQueue()
        fun record(): Int {
            val id = q.open()
            q.attach(pc)
            q.video(config, id)
            for (i in 0..50) q.video(frame(i), id)
            q.drain(pc, 41)
            q.detach()
            for (i in 51..70) q.video(frame(i), id)
            q.finish(id, keep = true) // «Остановить запись» нажали на телефоне, компьютера на связи нет
            return id
        }
        record()
        assertTrue(q.canResume)
        assertTrue(q.attach(pcAgain, 35 * 33_333L))
        assertEquals(listOf(-1) + (36..70) + listOf(-2), q.drain(pcAgain))
        // Старая программа не сообщает, что получила: ей — конец с ближайшего ключевого кадра.
        record()
        q.attach(pcAgain)
        assertEquals(listOf(-1) + (60..70) + listOf(-2), q.drain(pcAgain))
        // Компьютер так и не вернулся — память освобождается.
        val last = record()
        q.clear()
        assertEquals(0L, q.videoBytes)
        assertFalse(q.canResume)
        q.finish(last)
        assertFalse(q.canResume)
    }

    @Test fun nothingButTheEndMarkIsLeft() {
        val q = RecordingQueue()
        q.open(); q.attach(pc)
        q.video(config)
        for (i in 0..5) q.video(frame(i))
        q.drain(pc)
        q.detach()
        q.finish(1, keep = true)
        q.attach(pcAgain) // ключевого кадра уже не будет, но конец записи компьютер узнаёт
        assertEquals(listOf(-1, -2), q.drain(pcAgain))
    }

    /** Связь пропала, вернулась и снова пропала, не успев передать ни одного нового кадра. */
    @Test fun secondBreakSoonAfterTheFirstLosesNothing() {
        for (sentBetween in listOf(0, 1, 10)) {
            val q = RecordingQueue()
            val third = Any()
            q.open(); q.attach(pc)
            q.video(config)
            for (i in 0..50) q.video(frame(i))
            q.drain(pc, 41)
            q.detach()
            for (i in 51..100) q.video(frame(i))
            q.attach(pcAgain, 35 * 33_333L)
            q.drain(pcAgain, sentBetween) // ушло с телефона, но до компьютера не дошло
            q.detach()
            for (i in 101..110) q.video(frame(i))
            assertTrue(q.attach(third, 35 * 33_333L))
            assertEquals((36..110).toList(), q.drain(third).filter { it >= 0 })
        }
    }

    @Test fun knowsItsOwnFrames() {
        val q = RecordingQueue()
        assertFalse(q.covers(5 * 33_333L))
        q.open(); q.attach(pc)
        q.video(config)
        assertFalse(q.covers(5 * 33_333L))
        for (i in 30..40) q.video(frame(i))
        assertTrue(q.covers(30 * 33_333L)); assertTrue(q.covers(39 * 33_333L))
        assertFalse("кадр прошлой записи", q.covers(29 * 33_333L))
        assertFalse(q.covers(-1)); assertFalse(q.covers(RecordingQueue.NOT_TOLD))
        q.open()
        assertFalse(q.covers(39 * 33_333L))
    }

    /**
     * Случайные обрывы связи: сколько бы их ни было, компьютер получает все кадры по порядку и отметку конца.
     * Последний полученный кадр он называет при каждом возвращении — как настоящая программа.
     */
    @Test fun randomBreaksLoseNothing() {
        for (seed in 0 until 1000) {
            val rnd = Random(seed)
            val q = RecordingQueue()
            var owner = Any()
            val id = q.open()
            q.attach(owner)
            q.video(config, id)
            var made = 0
            var needKey = false
            val wire = ArrayDeque<RecordingQueue.Video>()
            var lastUs = -1L
            val got = ArrayList<Int>()
            var ended = false
            fun produce() {
                val key = made % 30 == 0 || needKey
                needKey = false
                made++
                q.video(RecordingQueue.Video(made * 33_333L, if (key) Protocol.VIDEO_KEY else 0, 1920, 1080, 0, ByteArray(200)), id)
            }
            fun receive(v: RecordingQueue.Video) {
                if (v.isEnd) ended = true
                if (v.isEnd || v.isConfig || v.ptsUs <= lastUs) return
                lastUs = v.ptsUs
                got += (v.ptsUs / 33_333L).toInt()
            }
            fun comeBack() { owner = Any(); if (!q.attach(owner, lastUs)) needKey = true }
            var linked = true
            repeat(300) {
                when (rnd.nextInt(10)) {
                    in 0..3 -> repeat(rnd.nextInt(1, 12)) { produce() }
                    in 4..5 -> if (linked) repeat(rnd.nextInt(1, 25)) { q.pollVideo(owner)?.let { wire.addLast(it) } }
                    in 6..7 -> if (linked) repeat(rnd.nextInt(1, 25)) { wire.removeFirstOrNull()?.let { receive(it) } }
                    8 -> if (linked && rnd.nextInt(3) == 0) { q.detach(); wire.clear(); linked = false }
                    9 -> if (!linked) { comeBack(); linked = true }
                }
            }
            // Запись остановлена, а связь обрывается и дальше — пока компьютер не получит отметку конца.
            repeat(5) { produce() }
            if (linked) q.detach()
            wire.clear()
            q.finish(id, keep = true)
            while (!ended) {
                comeBack()
                val cut = if (rnd.nextInt(4) == 0) Int.MAX_VALUE else rnd.nextInt(1, 60)
                val sent = generateSequence { q.pollVideo(owner) }.take(cut).toList()
                sent.take(if (cut == Int.MAX_VALUE) sent.size else rnd.nextInt(sent.size + 1)).forEach { receive(it) }
                q.detach()
            }
            assertEquals("обрывы № $seed", (1..made).toList(), got)
            q.clear()
            assertEquals(0L, q.videoBytes)
        }
    }

    @Test fun lateStopOfThePreviousRecordingDoesNotTouchTheNewOne() {
        val q = RecordingQueue()
        q.open(); q.attach(pc)
        q.video(config); q.video(frame(0))
        assertEquals(2, q.open()); q.attach(pc)
        q.finish(1)                  // остановка прошлой записи запоздала
        q.video(frame(30), id = 1)   // и последний кадр её кодировщика тоже
        q.video(config, 2); q.video(frame(60), 2); q.video(frame(61), 2)
        assertEquals(listOf(-1, 60, 61), q.drain(pc))
        assertTrue(q.canResume)
    }

    @Test fun lostComputerDoesNotHoldMemoryAfterTheStop() {
        val q = RecordingQueue()
        q.open(); q.attach(pc)
        q.video(config)
        for (i in 0..40) q.video(frame(i))
        q.finish(1)
        q.detach() // компьютер отключился, не забрав остаток
        assertEquals(0L, q.videoBytes)
        assertFalse(q.canResume)
        // Или пропал чуть раньше, чем запись остановилась.
        q.open(); q.attach(pc)
        q.video(config, 2)
        for (i in 0..40) q.video(frame(i), 2)
        q.detach()
        q.finish(2)
        assertEquals(0L, q.videoBytes)
        assertFalse(q.canResume)
    }

    @Test fun saysWhenNewKeyFrameIsNeeded() {
        val q = RecordingQueue()
        q.open()
        assertFalse(q.attach(pc))
        q.video(config); q.video(frame(0)); q.video(frame(1))
        q.drain(pc)
        q.detach()
        assertTrue("продолжаем с места обрыва", q.attach(pcAgain, 33_333L))
        q.detach()
        assertFalse("старой программе нужен ключевой кадр", q.attach(pc))
    }

    @Test fun audioContinuesWithSmallOverlap() {
        val q = RecordingQueue()
        fun a(n: Int) = RecordingQueue.Audio(n * 40_000L, 48000, ByteArray(10))
        q.open(); q.attach(pc)
        for (i in 0..99) q.offerAudio(a(i))
        repeat(80) { q.pollAudio(pc) }
        q.detach()
        for (i in 100..199) q.offerAudio(a(i))
        q.attach(pcAgain, 75 * 40_000L)
        val got = generateSequence { q.pollAudio(pcAgain) }.map { (it.captureTimeUs / 40_000).toInt() }.toList()
        assertEquals((51..199).toList(), got) // на секунду раньше последнего полученного кадра
    }
}
