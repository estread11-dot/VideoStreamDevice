package com.example.videostreamdevice

import java.security.SecureRandom

/**
 * Подключение по QR-коду. Монитор (программа на компьютере или планшет) показывает код с одноразовым ключом и своими адресами.
 * Телефон считывает его камерой и отправляет на эти адреса пакет UDP с тем же ключом. Монитор подключается к отправителю и
 * предъявляет ключ (третья строка Protocol.MSG_HELLO): такого гостя телефон пускает без вопроса — камеру на код навёл сам человек.
 * На компьютере то же самое делает desktop/lib/pair.js.
 */
object QrPair {
    /** @param port порт UDP, на котором монитор ждёт; [hosts] — его адреса в сетях, к которым он подключён */
    class Code(val key: String, val port: Int, val hosts: List<String>)

    private const val LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789" // без похожих друг на друга I, O, 0, 1
    private const val MAX_HOSTS = 4
    private val CODE = Regex("VSD1:([A-Z2-9]{12}):(\\d{1,5}):([\\d./]+)")
    private val PACKET = Regex("VSDQR1 ([A-Z2-9]{12}) (\\d{1,5})")
    private val random = SecureRandom()

    fun newKey() = String(CharArray(12) { LETTERS[random.nextInt(LETTERS.length)] })

    fun text(key: String, port: Int, hosts: List<String>) = "VSD1:$key:$port:${hosts.take(MAX_HOSTS).joinToString("/")}"

    /** null — это не код монитора. */
    fun parse(text: String): Code? {
        val (key, port, hosts) = CODE.matchEntire(text)?.destructured ?: return null
        val list = hosts.split('/')
        if (port.toInt() !in 1..65535 || list.size > MAX_HOSTS || !list.all(::isAddress)) return null
        return Code(key, port.toInt(), list)
    }

    /** @param port порт TCP, на котором телефон ждёт мониторы */
    fun packet(key: String, port: Int): ByteArray = "VSDQR1 $key $port".toByteArray(Charsets.US_ASCII)

    /** @return ключ и порт телефона; null — это не приглашение */
    fun parsePacket(data: ByteArray, length: Int): Pair<String, Int>? {
        val (key, port) = PACKET.matchEntire(String(data, 0, length, Charsets.ISO_8859_1))?.destructured ?: return null
        return if (port.toInt() in 1..65535) key to port.toInt() else null
    }

    private fun isAddress(s: String) = s.split('.').let { p -> p.size == 4 && p.all { it.length in 1..3 && it.toInt() <= 255 } }
}
