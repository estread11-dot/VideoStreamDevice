package com.example.videostreamdevice

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.nio.ByteBuffer
import kotlin.math.min

class OverlaySettingsTest {

    /** Строка "NaN" в присланных настройках читается как число и проходит через любые пределы. */
    @Test
    fun notANumberBecomesDefault() {
        assertEquals(4f, cleanNumber(Double.NaN, 4f, 0f, 20f), 0f)
        assertEquals(20f, cleanNumber(Double.POSITIVE_INFINITY, 4f, 0f, 20f), 0f)
        assertEquals(0f, cleanNumber(-3.0, 4f, 0f, 20f), 0f)
        assertEquals(7.5f, cleanNumber(7.5, 4f, 0f, 20f), 0f)
    }

    // ---------------- Чтение выбранного файла ----------------

    /** Бесконечный файл, отдаёт данные кусками разной длины. */
    private class Endless : InputStream() {
        var given = 0L
        override fun read(): Int { given++; return 7 }
        override fun read(b: ByteArray, off: Int, len: Int): Int {
            val n = min(len, 1 + (given % 5000).toInt())
            b.fill(7, off, off + n)
            given += n
            return n
        }
    }

    @Test
    fun hugeFileIsReadOnlyUpToLimit() {
        val s = Endless()
        assertEquals(300_001, readAtMost(s, 300_001).size)
        assertEquals(300_001L, s.given)
    }

    @Test
    fun ordinaryFileIsReadWhole() {
        for (size in intArrayOf(0, 1, 65_535, 65_536, 65_537, 200_000)) {
            val data = ByteArray(size) { (it * 31).toByte() }
            assertArrayEquals("$size", data, readAtMost(ByteArrayInputStream(data), 200_001))
        }
    }

    // ---------------- Насыщенность шрифта ----------------

    private fun steps(min: Int, max: Int) = FontInfo("custom", "", "", min, max, variable = true).weightSteps

    /** Ползунок насыщенности идёт по сотням: на пределах вроде 1…1000 он ронял приложение. */
    @Test
    fun weightSliderHasWholeSteps() {
        assertEquals(100..900, steps(100, 900))
        assertEquals(100..900, steps(1, 1000))
        assertEquals(300..900, steps(250, 900))
        assertEquals(300..700, steps(300, 799))
        // Выбирать не из чего — вместо ползунка будет выключатель «Жирный».
        assertNull(steps(400, 400))
        assertNull(steps(400, 450))
        assertNull(steps(910, 1000))
        for (min in 1..1000 step 7) for (max in min..1000 step 13) {
            val r = steps(min, max) ?: continue
            assertTrue("$min…$max: $r", r.first % 100 == 0 && r.last % 100 == 0 && r.first >= min && r.last <= max)
        }
        for (f in FontCatalog.bundled + FontCatalog.system) {
            assertEquals(f.name, if (f.hasWeights) f.minWeight..f.maxWeight else null, f.weightSteps)
        }
    }

    @Test
    fun weightLimitsAreReadFromFontFile() {
        for (f in FontCatalog.bundled.filter { it.variable }) {
            assertEquals(f.name, f.minWeight to f.maxWeight, FontCatalog.weightAxis(File("src/main/assets/fonts/" + f.file)))
        }
        // Испорченный файл: пределы перепутаны.
        val font = File.createTempFile("font", ".ttf")
        try {
            font.writeBytes(ByteBuffer.allocate(64).apply {
                putInt(0x00010000).putShort(1).putShort(0).putInt(0)                          // заголовок: одна таблица
                put("fvar".toByteArray()).putInt(0).putInt(28).putInt(36)                     // она начинается с 28-го байта
                putInt(0x00010000).putShort(16).putShort(2).putShort(1).putShort(20).putInt(0) // одна ось
                put("wght".toByteArray()).putInt(900 shl 16).putInt(400 shl 16).putInt(200 shl 16).putInt(0)
            }.array())
            assertEquals(200 to 900, FontCatalog.weightAxis(font))
        } finally {
            font.delete()
        }
    }
}
