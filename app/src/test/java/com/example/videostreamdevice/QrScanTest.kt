package com.example.videostreamdevice

import java.io.File
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.util.Random
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.sin
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** QR-код монитора: рисунок, чтение камерой, содержимое и приглашение, которое телефон отправляет в ответ. */
class QrScanTest {
    private val key = "K7Q2M9XB4TPA"
    private val reader = QrReader()

    /**
     * Кадр камеры 1280×720 с кодом на экране: код повёрнут на [angle]°, снят наискосок ([tilt]), клетка — [cell] точек.
     * Чёрное на экране светится, картинка немного размыта и шумит, а в строке кадра точек больше, чем видно ([STRIDE]).
     */
    private fun photo(grid: List<BooleanArray>, angle: Double, cell: Double, tilt: Double = 0.0): ByteArray {
        val a = Math.toRadians(angle)
        val n = grid.size
        val noise = Random(7)
        val sharp = Array(720) { y -> IntArray(1280) { x ->
            val dx = x - 640.0
            val dy = y - 360.0
            val w = cell * (1 + tilt * dx / 640)
            val u = floor((dx * cos(a) + dy * sin(a)) / w + n / 2.0).toInt()
            val v = floor((dy * cos(a) - dx * sin(a)) / w + n / 2.0).toInt()
            if (u !in 0 until n || v !in 0 until n) 45 else if (grid[v][u]) 75 else 215
        } }
        val luma = ByteArray(STRIDE * 720) { 0x55 }
        for (y in 0 until 720) for (x in 0 until 1280) {
            var sum = 0
            for (j in -1..1) for (i in -1..1) sum += sharp[(y + j).coerceIn(0, 719)][(x + i).coerceIn(0, 1279)]
            luma[y * STRIDE + x] = (sum / 9 + noise.nextInt(25) - 12).coerceIn(0, 255).toByte()
        }
        return luma
    }

    private fun read(luma: ByteArray) = reader.read(luma, STRIDE, 1280, 720)

    private fun List<BooleanArray>.withMargin(): List<BooleanArray> {
        val side = size + 8
        return List(side) { y -> BooleanArray(side) { x -> getOrNull(y - 4)?.getOrNull(x - 4) ?: false } }
    }

    /** Коды рисует программа на компьютере (desktop/public/qr.js); эти рисунки сверяет с ней тест pair.test.js. */
    @Test fun readsTheCodesDrawnOnTheComputer() {
        val samples = File("../desktop/test/qr-codes.txt").readText().replace("\r", "").trimEnd().split("\n\n")
        assertEquals(6, samples.size)
        for (s in samples) {
            val (text, rows) = s.split('\n').let { it.first() to it.drop(1) }
            val grid = rows.map { row -> BooleanArray(row.length) { row[it] == '1' } }.withMargin()
            assertEquals(text, read(photo(grid, 17.0, 6.0)))
        }
    }

    @Test fun readsTheCodeAtAnyAngle() {
        val text = QrPair.text(key, 52344, listOf("192.168.1.10", "10.0.0.5"))
        val grid = qrGrid(text)
        assertEquals("чем меньше клеток, тем издалека его видно", 29 + 8, grid.size)
        for (angle in 0 until 360 step 20) assertEquals("$angle°", text, read(photo(grid, angle.toDouble(), 5.0, tilt = 0.35)))
        assertEquals("издалека", text, read(photo(grid, 8.0, 3.2)))
        assertNull("кода в кадре нет", read(photo(List(37) { BooleanArray(37) }, 0.0, 5.0)))
    }

    @Test fun readsTheCodeFromTheScreenOfThePhone() {
        val text = QrPair.text(key, 5000, listOf("192.168.43.17"))
        val grid = qrGrid(text)
        val side = grid.size * 7
        val pixels = IntArray(side * side) { if (grid[it / side / 7][it % side / 7]) 0xFF202020.toInt() else 0xFFF0F0F0.toInt() }
        assertEquals(text, reader.read(pixels, side, side))
    }

    @Test fun onlyMonitorCodesAreAccepted() {
        val code = QrPair.parse("VSD1:$key:52344:192.168.1.10/10.0.0.5")!!
        assertEquals(listOf(key, 52344, listOf("192.168.1.10", "10.0.0.5")), listOf(code.key, code.port, code.hosts))
        assertEquals("VSD1:$key:1:1.1.1.1/2.2.2.2/3.3.3.3/4.4.4.4", QrPair.text(key, 1, listOf("1.1.1.1", "2.2.2.2", "3.3.3.3", "4.4.4.4", "5.5.5.5")))
        for (bad in listOf("", "https://example.com", "WIFI:S:дом;T:WPA;P:12345678;;", "VSD1:$key:52344:", "VSD1:$key:0:192.168.1.10",
            "VSD1:$key:65536:192.168.1.10", "VSD1:$key:52344:192.168.1.300", "VSD1:$key:52344:192.168.1", "VSD1:$key:52344:192.168.1.10/",
            "VSD1:$key:52344:1.1.1.1/1.1.1.2/1.1.1.3/1.1.1.4/1.1.1.5", "VSD1:${key.lowercase()}:52344:192.168.1.10", "VSD1:$key:52344:192.168.1.10\n"))
            assertNull(bad, QrPair.parse(bad))
    }

    /** Приглашение понимает и компьютер: desktop/lib/pair.js. */
    @Test fun invitation() {
        val packet = QrPair.packet(key, 8765)
        assertArrayEquals("VSDQR1 $key 8765".toByteArray(), packet)
        assertEquals(key to 8765, QrPair.parsePacket(packet, packet.size))
        assertNull("обрывок", QrPair.parsePacket(packet, 12))
        assertNull(QrPair.parsePacket("VSDQR1 $key 99999".toByteArray(), 25))
        val keys = List(200) { QrPair.newKey() }
        assertEquals(200, keys.toSet().size)
        assertTrue(keys.all { QrPair.parsePacket(QrPair.packet(it, 1), QrPair.packet(it, 1).size) != null })
    }

    @Test fun tabletHearsThePhone() {
        val calls = LinkedBlockingQueue<String>()
        val listener = PairListener { k, host, port -> calls += "$k $host $port" }
        assertEquals(0, listener.port)
        listener.start()
        val port = listener.port
        assertTrue(port > 0)
        DatagramSocket().use { s ->
            for (data in listOf(ByteArray(0), ByteArray(3000) { 65 }, QrPair.packet(key, 8765))) {
                s.send(DatagramPacket(data, data.size, InetAddress.getByName("127.0.0.1"), port))
            }
        }
        assertEquals("$key 127.0.0.1 8765", calls.poll(3, TimeUnit.SECONDS))
        listener.stop()
        assertEquals(0, listener.port)
        listener.start()
        assertNotNull(listener.port.takeIf { it > 0 })
        listener.stop()
    }

    private companion object { const val STRIDE = 1344 }
}
