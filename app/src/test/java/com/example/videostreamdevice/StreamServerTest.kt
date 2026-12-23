package com.example.videostreamdevice

import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.EOFException
import java.io.IOException
import java.net.BindException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Сервер телефона на настоящих сокетах. У каждого «устройства» свой адрес 127.0.0.x:
 * сервер различает зрителей по адресу.
 */
class StreamServerTest {

    private class Log : StreamServer.Listener {
        val events = CopyOnWriteArrayList<String>()
        @Volatile var onCommandHook: (Int, Int, Long) -> Unit = { _, _, _ -> }
        override fun onViewerConnected(viewer: Int, address: String) { events += "+$viewer $address" }
        override fun onViewerGone(viewer: Int) { events += "-$viewer" }
        override fun onServerError(message: String) { events += "error" }
        override fun onServerReady() { events += "ready" }
        override fun onCommand(viewer: Int, type: Int, value: Long) { events += "cmd $viewer $type $value"; onCommandHook(viewer, type, value) }
        override fun onVideoOverflow() { events += "overflow" }
        override fun onOverlayGet(value: Long, fresh: Boolean) { events += "get $value $fresh" }
        override fun onOverlayUpload(type: Int, data: ByteArray) { events += "upload $type ${data.size}" }
    }

    private val log = Log()
    private val port = ServerSocket(0).use { it.localPort }
    private val server = StreamServer(log, port) { System.nanoTime() / 1_000_000 }
    private val sockets = ArrayList<Socket>()

    @After fun cleanUp() {
        server.stop()
        sockets.forEach { it.close() }
    }

    /** Зритель с адресом 127.0.0.[host]. */
    private inner class Client(host: Int, hello: Boolean = true) {
        val socket = open(host).also { sockets += it; it.soTimeout = 3000 }
        private val out = DataOutputStream(socket.getOutputStream())
        private val input = DataInputStream(socket.getInputStream())
        init { if (hello) send(Protocol.MSG_PING, 0) }

        fun send(type: Int, value: Long, data: ByteArray? = null) {
            val b = ByteArrayOutputStream()
            DataOutputStream(b).apply { writeInt(type); writeLong(value); if (data != null) write(data) }
            out.write(b.toByteArray())
        }

        fun next(): Pair<Protocol.Header, ByteArray> {
            val h = Protocol.readHeader(input)
            return h to ByteArray(h.payloadLength).also { input.readFully(it) }
        }

        /** Ждёт сообщение типа [type]; кадры по пути подтверждает. */
        fun waitFor(type: Int, ackFrames: Boolean = true): Pair<Protocol.Header, ByteArray> {
            while (true) {
                val m = next()
                if (m.first.type == Protocol.MSG_FRAME && ackFrames) send(Protocol.MSG_ACK, m.first.sentAtMs)
                if (m.first.type == type) return m
            }
        }

        fun isClosed(): Boolean = try {
            while (true) next()
            @Suppress("UNREACHABLE_CODE") false
        } catch (_: EOFException) { true } catch (_: SocketTimeoutException) { false } catch (_: IOException) { true }
    }

    /** Сервер открывает порт не мгновенно — пробуем до 2 с, каждый раз с новым сокетом. */
    private fun open(host: Int): Socket {
        var left = 100
        while (true) {
            val s = Socket()
            try {
                s.bind(InetSocketAddress(InetAddress.getByAddress(byteArrayOf(127, 0, 0, host.toByte())), 0))
                s.connect(InetSocketAddress("127.0.0.1", port), 1000)
                return s
            } catch (e: IOException) {
                s.close()
                if (--left == 0) throw e
                Thread.sleep(20)
            }
        }
    }

    private fun waitUntil(what: String, ms: Long = 3000, ok: () -> Boolean) {
        val end = System.nanoTime() + ms * 1_000_000
        while (!ok()) {
            if (System.nanoTime() > end) throw AssertionError("не дождались: $what; события: ${log.events}")
            Thread.sleep(5)
        }
    }

    private fun viewer(host: Int): Pair<Client, Int> {
        val before = log.events.size
        val c = Client(host)
        waitUntil("зритель 127.0.0.$host") { log.events.drop(before).any { it.startsWith("+") && it.endsWith("127.0.0.$host") } }
        val id = log.events.last { it.startsWith("+") && it.endsWith("127.0.0.$host") }.substring(1).substringBefore(' ').toInt()
        return c to id
    }

    @Test fun tabletAndComputerWatchTogether() {
        server.start()
        val (tablet, a) = viewer(2)
        val (pc, b) = viewer(3)
        assertTrue(a != b)
        assertTrue(server.wantsFrame())
        val jpeg = ByteArray(5000) { it.toByte() }
        server.offerFrame(jpeg, 90, 7)
        for (c in listOf(tablet, pc)) {
            val (h, data) = c.waitFor(Protocol.MSG_FRAME)
            assertEquals(90, h.rotation)
            assertArrayEquals(jpeg, data)
        }
        // Никто никого не вытеснил.
        assertFalse(log.events.toString(), log.events.any { it.startsWith("-") })
        assertEquals(2, server.viewers().size)
    }

    @Test fun strangersDoNotDisturbTheViewer() {
        server.start()
        val (pc, id) = viewer(2)
        val silent = Client(9, hello = false)                       // открыл порт и молчит
        val browser = Client(8, hello = false)
        browser.socket.getOutputStream().write("GET / HTTP/1.1\r\nHost: phone\r\n\r\n".toByteArray()) // браузер
        assertTrue(browser.isClosed())
        server.offerFrame(ByteArray(10), 0, 1)
        pc.waitFor(Protocol.MSG_FRAME)
        assertEquals(listOf("+$id 127.0.0.2"), log.events.toList())
        assertTrue("молчащее подключение закрывается само", run { silent.socket.soTimeout = 5000; silent.isClosed() })
        assertEquals(listOf("+$id 127.0.0.2"), log.events.toList())
    }

    @Test fun browserPostCannotSendCommands() {
        server.start()
        val body = ByteArrayOutputStream()
        repeat(4) { DataOutputStream(body).apply { writeInt(Protocol.MSG_PHONE_RECORD); writeLong(0) } }
        val c = Client(8, hello = false)
        c.socket.getOutputStream().write("POST / HTTP/1.1\r\nHost: phone\r\nContent-Length: 48\r\n\r\n".toByteArray() + body.toByteArray())
        assertTrue(c.isClosed())
        assertTrue(log.events.toString(), log.events.isEmpty())
    }

    @Test fun reconnectReplacesOldConnectionInOrder() {
        server.start()
        val (old, a) = viewer(2)
        assertEquals(1, server.startRecording(a))
        // То же устройство подключилось заново и сразу просит продолжить запись.
        val again = Client(2, hello = false)
        val resume = Protocol.pcRecordValue(2, 1080, 0)
        again.send(Protocol.MSG_PC_RECORD, resume)
        waitUntil("команда") { log.events.any { it.startsWith("cmd") } }
        val b = a + 1
        // Порядок важен: старый ушёл, новый пришёл, и только потом его команда.
        assertEquals(listOf("+$a 127.0.0.2", "-$a", "+$b 127.0.0.2", "cmd $b ${Protocol.MSG_PC_RECORD} $resume"), log.events.toList())
        assertTrue(old.isClosed())
        assertFalse(server.resumeRecording(a))
        assertTrue(server.resumeRecording(b))
    }

    @Test fun recordingGoesOnlyToTheOneWhoAskedForIt() {
        server.start()
        val (tablet, _) = viewer(2)
        val (pc, id) = viewer(3)
        assertEquals(1, server.startRecording(id))
        val key = ByteArray(100) { 1 }
        server.offerVideo(1, 1, 0, 1920, 1080, 90, ByteArray(9))                    // до ключевого кадра — не нужен
        server.offerVideo(1, 2, Protocol.VIDEO_CONFIG, 1920, 1080, 90, ByteArray(20))
        server.offerVideo(1, 3, Protocol.VIDEO_KEY, 1920, 1080, 90, key)
        server.offerAudio(5, 48000, ByteArray(3840))
        val got = HashMap<Int, Int>()
        var videos = 0
        while (videos < 2 || got[Protocol.MSG_AUDIO] == null) {
            val (h, data) = pc.next()
            got[h.type] = data.size
            if (h.type == Protocol.MSG_VIDEO) {
                videos++
                if (videos == 1) assertEquals(20 + 20, data.size) else assertArrayEquals(key, data.copyOfRange(20, data.size))
            }
        }
        assertEquals(8 + 3840, got[Protocol.MSG_AUDIO])
        // Планшету — только картинка и состояние.
        server.offerFrame(ByteArray(10), 0, 1)
        while (true) {
            val (h, _) = tablet.next()
            assertTrue("тип ${h.type}", h.type == Protocol.MSG_STATUS || h.type == Protocol.MSG_FRAME)
            if (h.type == Protocol.MSG_FRAME) break
        }
        // Запись закончилась: больше ничего не идёт и компьютеру.
        server.finishRecording(1)
        server.offerAudio(6, 48000, ByteArray(3840))
        server.flags = 1
        while (true) {
            val (h, _) = pc.next()
            assertTrue(h.type != Protocol.MSG_AUDIO)
            if (h.type == Protocol.MSG_STATUS && h.flags == 1) break
        }
    }

    @Test fun recordingSurvivesLostConnection() {
        server.start()
        val (pc, a) = viewer(2)
        assertEquals(1, server.startRecording(a))
        fun frame(n: Int) = server.offerVideo(1, n * 1000L, if (n % 10 == 0) Protocol.VIDEO_KEY else 0, 1280, 720, 90, ByteArray(2000) { n.toByte() })
        server.offerVideo(1, 0, Protocol.VIDEO_CONFIG, 1280, 720, 90, ByteArray(30))
        for (n in 0..20) frame(n)
        var last = -1L
        while (last < 15_000) {
            val (_, data) = pc.waitFor(Protocol.MSG_VIDEO)
            last = java.nio.ByteBuffer.wrap(data).long
        }
        pc.socket.close() // связь пропала: кадры 16–20 уже отправлены, но не дошли
        waitUntil("зритель ушёл") { log.events.last() == "-$a" }
        for (n in 21..60) frame(n)
        // Как программа на компьютере: представиться, сообщить последний полученный кадр, продолжить.
        val again = Client(2)
        again.send(Protocol.MSG_PC_RESUME, last)
        again.send(Protocol.MSG_PC_RECORD, Protocol.pcRecordValue(2, 720, Protocol.PC_CODEC_H264))
        waitUntil("команда «продолжить»") { log.events.last().startsWith("cmd ") }
        val b = log.events.last().split(' ')[1].toInt()
        assertTrue(server.resumeRecording(b))
        server.finishRecording(1)
        val got = ArrayList<Long>()
        while (true) {
            val (_, data) = again.waitFor(Protocol.MSG_VIDEO)
            val bb = java.nio.ByteBuffer.wrap(data)
            val pts = bb.long
            val fl = bb.int
            if (fl and Protocol.VIDEO_END != 0) { assertEquals(20, data.size); break }
            if (fl and Protocol.VIDEO_CONFIG == 0) got += pts / 1000
        }
        assertEquals((16L..60L).toList(), got) // ни пропуска, ни повтора
    }

    @Test fun tabletPictureStaysSmoothWhileTheComputerIsAway() {
        server.start()
        val (tablet, _) = viewer(2)
        val (pc, id) = viewer(3)
        assertEquals(1, server.startRecording(id))
        server.offerVideo(1, 0, Protocol.VIDEO_CONFIG, 1920, 1080, 90, ByteArray(30))
        server.offerVideo(1, 1, Protocol.VIDEO_KEY, 1920, 1080, 90, ByteArray(1000))
        pc.waitFor(Protocol.MSG_VIDEO)
        pc.socket.close()
        waitUntil("компьютер пропал") { log.events.last() == "-$id" }
        for (i in 2..61) server.offerVideo(1, i * 33_333L, 0, 1920, 1080, 90, ByteArray(40_000))
        assertTrue(server.recordingBacklog > 2_000_000)
        // Накопленное ждёт компьютера, а не сети: кадры для планшета из-за него не пропускаются.
        repeat(5) {
            assertTrue(server.wantsFrame())
            server.offerFrame(ByteArray(1000), 0, 1)
            tablet.waitFor(Protocol.MSG_FRAME)
            waitUntil("планшет подтвердил кадр") { server.viewers().single().framesShown > 0 }
        }
    }

    /** Кабель выдернули — тот же компьютер вернулся по Wi‑Fi, а старое подключение ещё «живо». */
    @Test fun computerWithNewAddressTakesItsRecordingOver() {
        server.start()
        val (cable, a) = viewer(2)
        val (other, b) = viewer(3)
        server.startRecording(a)
        server.offerVideo(1, 0, Protocol.VIDEO_CONFIG, 1920, 1080, 90, ByteArray(30))
        for (i in 30..60) server.offerVideo(1, i * 33_333L, if (i % 30 == 0) Protocol.VIDEO_KEY else 0, 1920, 1080, 90, ByteArray(1000))
        repeat(20) { cable.waitFor(Protocol.MSG_VIDEO) }
        val (wifi, c) = viewer(4)
        wifi.send(Protocol.MSG_PC_RESUME, 40 * 33_333L)
        other.send(Protocol.MSG_PC_RESUME, 7 * 33_333L) // кадр прошлой записи: это другой компьютер
        wifi.send(Protocol.MSG_PC_RECORD, 2); other.send(Protocol.MSG_PC_RECORD, 2)
        waitUntil("команды") { log.events.count { it.startsWith("cmd ") } == 2 }
        assertTrue(server.hasPartOfRecording(c))
        assertFalse(server.hasPartOfRecording(b))
        assertTrue(server.resumeRecording(c))
        val frames = ArrayList<Long>()
        while (frames.lastOrNull() != 60 * 33_333L) {
            val body = java.nio.ByteBuffer.wrap(wifi.waitFor(Protocol.MSG_VIDEO).second)
            val pts = body.long
            if (body.int and Protocol.VIDEO_CONFIG == 0) frames += pts
        }
        assertEquals((41L..60L).map { it * 33_333L }, frames)
    }

    @Test fun slowViewerDoesNotHoldUpTheOther() {
        server.start()
        val (slow, _) = viewer(2)
        val (fast, _) = viewer(3)
        val jpeg = ByteArray(1000)
        for (i in 1..20) {
            waitUntil("кадр $i") { server.wantsFrame() }
            server.offerFrame(jpeg, 0, i.toLong())
            assertEquals(i.toLong(), fast.waitFor(Protocol.MSG_FRAME).first.sentAtMs)
        }
        // Медленный не подтвердил ни одного кадра — ему ушло не больше двух.
        var frames = 0
        slow.socket.soTimeout = 300
        try { while (true) if (slow.next().first.type == Protocol.MSG_FRAME) frames++ } catch (_: SocketTimeoutException) {}
        assertEquals(Protocol.MAX_IN_FLIGHT, frames)
    }

    @Test fun overlayMessageDoesNotEatTheFrame() {
        server.start()
        val (pc, _) = viewer(2)
        pc.send(Protocol.MSG_OVERLAY_GET, 1)
        waitUntil("подписка") { log.events.last() == "get 1 true" }
        assertTrue(server.overlayWanted)
        repeat(10) { i ->
            waitUntil("место для кадра") { server.wantsFrame() }
            server.offerFrame(ByteArray(3000), 0, 100L + i)
            server.offerOverlay(Protocol.MSG_OVERLAY, "{}".toByteArray())
            assertEquals(100L + i, pc.waitFor(Protocol.MSG_FRAME).first.sentAtMs)
        }
    }

    @Test fun newViewerGetsPhoneInfoAtOnce() {
        server.offerInfo("старые".toByteArray())
        server.start()
        server.offerInfo("сведения".toByteArray())
        val (tablet, id) = viewer(2)
        assertEquals("сведения", String(tablet.waitFor(Protocol.MSG_INFO).second))
        server.notice(id, "Камера ещё не готова.")
        assertEquals("Камера ещё не готова.", String(tablet.waitFor(Protocol.MSG_NOTICE).second))
        server.notice(id + 100, "никому") // такого зрителя нет — не ошибка
    }

    @Test fun uploadsAreReadInFull() {
        server.start()
        val (pc, _) = viewer(2)
        val logo = ByteArray(300_000) { (it * 7).toByte() }
        pc.send(Protocol.MSG_OVERLAY_LOGO_SET, logo.size.toLong(), logo)
        pc.send(Protocol.MSG_ZOOM, 250)
        waitUntil("логотип и команда") { log.events.any { it.startsWith("cmd") } }
        assertEquals("upload ${Protocol.MSG_OVERLAY_LOGO_SET} 300000", log.events[1])
        assertTrue(log.events[2].endsWith("${Protocol.MSG_ZOOM} 250"))
        // Обещан слишком большой файл — подключение закрывается, память под него не выделяется.
        pc.send(Protocol.MSG_OVERLAY_SET, Protocol.MAX_SETTINGS + 1L)
        assertTrue(pc.isClosed())
    }

    @Test fun fifthViewerReplacesTheOldestButNotTheRecordingOne() {
        server.start()
        val first = viewer(2)
        assertEquals(1, server.startRecording(first.second))
        val second = viewer(3)
        val rest = (4..5).map { viewer(it) }
        val fifth = viewer(6)
        assertTrue(second.first.isClosed())
        assertEquals(listOf(first.second, rest[0].second, rest[1].second, fifth.second), server.viewers().map { it.id })
    }

    @Test fun quickRestartLeavesOneServer() {
        repeat(5) { server.start(); server.stop() }
        server.start()
        val (c, _) = viewer(2)
        server.offerFrame(ByteArray(10), 0, 1)
        c.waitFor(Protocol.MSG_FRAME)
        assertFalse(log.events.toString(), log.events.contains("error"))
        server.stop()
        assertTrue(c.isClosed())
        assertFalse(server.hasClient)
        // Порт свободен (в Linux он освобождается чуть позже, чем закрыт: когда проснётся принимавший подключения поток).
        waitUntil("порт свободен") {
            try {
                ServerSocket().use { it.reuseAddress = true; it.bind(InetSocketAddress(port)) }
                true
            } catch (_: BindException) { false }
        }
    }

    @Test fun busyPortIsReportedAndRecovers() {
        val other = ServerSocket().apply { bind(InetSocketAddress(port)) }
        server.start()
        waitUntil("ошибка") { "error" in log.events }
        other.close()
        waitUntil("сервер заработал") { "ready" in log.events }
        viewer(2)
        assertNull(log.events.firstOrNull { it.startsWith("-") })
        assertNotNull(server.viewers().firstOrNull())
    }
}
