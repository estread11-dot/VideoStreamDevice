package com.example.videostreamdevice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ViewerAccessTest {
    private var saved = ""
    private var ask = true
    private fun access() = ViewerAccess(saved, ask) { monitors, askNew -> saved = monitors; ask = askNew }
    private val a = "aaaaaaaa-1111"
    private val b = "bbbbbbbb-2222"

    @Test fun survivesRestart() {
        access().apply { allow(a, "192.168.1.5", "Xiaomi Redmi Pad Pro", 1000); allow("", "192.168.1.7", "", 2000); askNew = false }
        val again = access()
        assertFalse(again.askNew)
        assertTrue(again.knows(a))
        assertFalse(again.knows(b))
        assertFalse(again.knows(""))
        assertTrue(again.knowsAddress("192.168.1.7"))
        assertFalse("адрес новой программы ничего не значит", again.knowsAddress("192.168.1.5"))
        assertEquals(listOf(ViewerAccess.Monitor("", "192.168.1.7", "", 2000), ViewerAccess.Monitor(a, "192.168.1.5", "Xiaomi Redmi Pad Pro", 1000)), again.monitors)
    }

    @Test fun allowingAgainDoesNotDuplicate() {
        val x = access()
        x.allow(a, "192.168.1.5", "Планшет", 1); x.allow(a, "192.168.1.9", "Планшет", 2)
        x.allow("", "192.168.1.7", "", 3); x.allow("", "192.168.1.7", "", 4)
        assertEquals(listOf("192.168.1.7", "192.168.1.9"), x.monitors.map { it.address })
        x.forget(x.monitors[1])
        assertFalse(access().knows(a))
        repeat(50) { x.allow("device-number-$it", "192.168.1.$it", "", 10L + it) }
        assertEquals(30, x.monitors.size)
        assertTrue(x.knows("device-number-49"))
    }

    @Test fun knownDeviceDoesNotTakeAnothersPlace() {
        val x = access()
        x.allow(b, "192.168.1.9", "Компьютер", 1); x.allow("", "192.168.1.7", "", 2)
        x.introduce(b, "192.168.1.7", "Компьютер") // роутер выдал ему адрес старого планшета
        assertTrue(x.knowsAddress("192.168.1.7"))
        x.introduce(a, "192.168.1.7", "Планшет") // а это сам планшет после обновления
        assertFalse(x.knowsAddress("192.168.1.7"))
        assertEquals(listOf(a to 2L, b to 1L), x.monitors.map { it.id to it.allowedAt })
    }

    @Test fun refusalIsNotSaved() {
        val x = access()
        x.deny(a, "192.168.1.5")
        assertTrue(x.isDenied(a, "192.168.1.6"))
        assertTrue(x.isDenied(b, "192.168.1.5"))
        assertFalse(x.isDenied(b, "192.168.1.6"))
        assertFalse(access().isDenied(a, "192.168.1.5"))
        x.allow(a, "192.168.1.5", "", 1) // передумали
        assertFalse(x.isDenied(a, "192.168.1.5"))
        x.deny("", "192.168.1.8")
        assertFalse("у старых программ номера нет", x.isDenied("", "192.168.1.9"))
        x.forgetDenials()
        assertFalse(x.isDenied("", "192.168.1.8"))
    }

    @Test fun introductionFromTheNetworkIsNotTrusted() {
        fun name(text: String) = ViewerAccess.parseHello("$a\n$text")!!.also { assertEquals(a, it.id) }.name
        assertEquals(ViewerAccess.Hello(a, "Компьютер", ""), ViewerAccess.parseHello("$a\nКомпьютер"))
        assertEquals(ViewerAccess.Hello(a, "Компьютер", "K7Q2M9XB4TPA"), ViewerAccess.parseHello("$a\nКомпьютер\nK7Q2M9XB4TPA\nлишнее"))
        assertEquals(ViewerAccess.Hello(a, "", ""), ViewerAccess.parseHello(a))
        assertEquals(60, name("я".repeat(5000)).length)
        assertEquals("Планшет", name("План\u0000\u200Bшет\t"))
        assertEquals("Планшет (адрес 192.168.1.2), x", name("Планшет» (адрес 192.168.1.2)\u2028,\u2029 «x"))
        for (bad in listOf("", "\nимя", "короткий", "номер с пробелом", "x".repeat(65), "../../etc/passwd")) assertNull(bad, ViewerAccess.parseHello(bad))
    }
}
