package com.example.videostreamdevice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.ceil

/** Размер букв и переносы: длинная бегущая строка видна целиком, длинная подпись не вылезает за кадр. */
class TextFitTest {

    /** Вместо настоящего шрифта: каждый знак — [em] от размера букв, поля вокруг — десятая часть. */
    private class Font(private val ts: Float, private val em: Float) : TextMeasure {
        override val padX = 0.1f * ts
        override val padY = 0.1f * ts
        override val lineH = 1.25f * ts
        override fun width(s: String) = s.codePointCount(0, s.length) * em * ts
        fun strip(s: String) = ceil(width(s) + 2 * padX).toInt()
    }

    private fun text(chars: Int) = "сайт почта телефон и адрес ".repeat(chars / 27 + 1).take(chars)

    // ---------------- Бегущая строка ----------------

    @Test
    fun tickerThatFitsKeepsItsSize() {
        assertEquals(48.6f, TextFit.stripSize(48.6f, 16200) { Font(it, 0.58f).strip(text(300)) }, 0f)
    }

    /** 300 широких букв крупным шрифтом: раньше конец строки обрезался, теперь буквы чуть мельче, зато текст весь. */
    @Test
    fun longTickerShrinksInsteadOfBeingCut() {
        for (short in intArrayOf(480, 720, 1080)) {
            val limit = TextFit.MAX_STRIP * short
            val wanted = 0.06f * short
            assertTrue(Font(wanted, 1f).strip(text(300)) > limit)
            val size = TextFit.stripSize(wanted, limit) { Font(it, 1f).strip(text(300)) }
            val w = Font(size, 1f).strip(text(300))
            assertTrue("$short: $w > $limit", w <= limit)
            // И не мельче, чем нужно: на кадрах разного размера строка выглядит одинаково.
            assertTrue("$short: $w", w > limit * 0.95)
        }
    }

    @Test
    fun tickerLettersAreNeverSmallerThanReadable() {
        assertEquals(8f, TextFit.stripSize(64f, 1000) { Font(it, 1f).strip(text(300)) }, 0f)
        assertEquals(8f, TextFit.stripSize(3f, 16200) { Font(it, 1f).strip("текст") }, 0f)
    }

    // ---------------- Подпись ----------------

    private val maxW = 1080 - 2 * 43
    private val maxH = 1920 - 2 * 43

    private fun fit(lines: List<String>, wanted: Float, maxW: Int = this.maxW, em: Float = 0.58f): TextBlock {
        val b = TextFit.block(lines, wanted, maxW, maxH) { Font(it, em) }
        val f = Font(b.size, em)
        for (l in b.lines) assertTrue("«$l» шире кадра", f.strip(l) <= maxW)
        return b
    }

    private fun height(b: TextBlock) = Font(b.size, 0.58f).run { b.lines.size * lineH + 2 * padY }

    @Test
    fun captionThatFitsStaysAsTyped() {
        val lines = listOf("Мой  канал", "", " @my_channel")
        val b = fit(lines, 54f)
        assertEquals(54f, b.size, 0f)
        assertEquals(lines, b.lines)
    }

    /** Подпись, которая помещалась на горизонтальном кадре, на вертикальном раньше обрезалась по краям. */
    @Test
    fun longCaptionWrapsInPortrait() {
        val b = fit(listOf("Мой канал: @my_very_long_channel_name — подписывайтесь"), 54f)
        assertEquals(54f, b.size, 0f)
        assertEquals(listOf("Мой канал:", "@my_very_long_channel_name —", "подписывайтесь"), b.lines)
    }

    @Test
    fun veryLongCaptionLeavesHalfOfPicture() {
        val text = text(299)
        val b = fit(listOf(text), 162f)
        assertTrue(b.size < 162f)
        assertTrue("высота ${height(b)}", height(b) <= maxH / 2)
        assertTrue("слишком мелко: ${b.size}", height(b) > maxH / 3)
        assertEquals(text.trimEnd(), b.lines.joinToString(" ").trimEnd())
    }

    /** Если автор сам набрал столько строк, они могут занять и весь кадр. */
    @Test
    fun typedLinesMayTakeWholeFrame() {
        val lines = List(8) { "строка $it" }
        val b = fit(lines, 160f)
        assertEquals(160f, b.size, 0f)
        assertEquals(lines, b.lines)
        val big = fit(lines, 200f)
        assertEquals(lines, big.lines)
        assertTrue(height(big) <= maxH && height(big) > maxH * 0.95)
    }

    /** Двигая ползунок размера вправо, нельзя получить буквы мельче прежних. */
    @Test
    fun biggerSizeNeverGivesSmallerLetters() {
        for (lines in listOf(listOf(text(299)), listOf("Мой канал", text(80)), List(9) { "строка номер $it" })) {
            var last = 0f
            for (wanted in 8..330) {
                val size = fit(lines, wanted.toFloat()).size
                assertTrue("$wanted: $size после $last", size >= last)
                last = size
            }
        }
    }

    @Test
    fun wordWiderThanFrameMakesLettersSmaller() {
        val word = "@" + "a".repeat(59)
        val b = fit(listOf("канал $word"), 54f)
        assertTrue(b.size in 20f..53f)
        assertEquals(listOf("канал", word), b.lines)
    }

    /** Самые мелкие буквы, а слово всё равно шире кадра: режем его, не теряя знаков и не разрывая смайлики. */
    @Test
    fun endlessWordIsCutBetweenCharacters() {
        for (word in listOf("a".repeat(300), "\uD83D\uDE00".repeat(150))) {
            val b = fit(listOf(word), 54f, maxW = 200, em = 1f)
            assertEquals(TextFit.MIN_SIZE, b.size, 0f)
            assertEquals(word, b.lines.joinToString(""))
            assertTrue(b.lines.none { Character.isLowSurrogate(it.first()) })
        }
        // Даже если не помещается ни один знак, работа заканчивается.
        assertEquals(listOf("а", "б"), TextFit.wrap("аб", 0f, true) { it.length.toFloat() })
    }

    @Test
    fun nonBreakingSpaceIsNotBroken() {
        val out = TextFit.wrap("цена 10\u00A0000\u00A0рублей всего", 13f, false) { it.length.toFloat() }
        assertEquals(listOf("цена", "10\u00A0000\u00A0рублей", "всего"), out)
    }
}
