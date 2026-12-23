package com.example.videostreamdevice

import android.content.Context
import androidx.core.content.edit

/**
 * Каким мониторам можно показывать камеру.
 *
 * О новом мониторе телефон один раз спрашивает человека и запоминает «разрешить». Монитор узнаём по номеру, который он сам
 * себе придумал (Protocol.MSG_HELLO). Программы старых версий номера не сообщают — их узнаём по адресу в сети.
 * Отказ не запоминается: он действует, пока открыт экран камеры.
 */
class ViewerAccess(saved: String, askNew: Boolean, private val store: (monitors: String, askNew: Boolean) -> Unit) {

    /** Как монитор представился; [key] — ключ из QR-кода, который телефон считал с его экрана (или пусто). */
    data class Hello(val id: String, val name: String, val key: String)

    /** @param id пусто — старая версия программы, узнаём по адресу */
    data class Monitor(val id: String, val address: String, val name: String, val allowedAt: Long)

    private var list = parse(saved)
    private val denied = HashSet<String>()

    /** Спрашивать о новых мониторах; иначе подключиться может любой в той же сети. */
    @get:Synchronized @set:Synchronized var askNew = askNew
        set(value) { field = value; save() }

    /** Разрешённые мониторы, от новых к старым. */
    @get:Synchronized val monitors: List<Monitor> get() = list

    @Synchronized fun knows(id: String) = id.isNotEmpty() && list.any { it.id == id }

    /** Старой программе с этим адресом подключаться уже разрешали. */
    @Synchronized fun knowsAddress(address: String) = list.any { it.id.isEmpty() && it.address == address }

    @Synchronized fun allow(id: String, address: String, name: String, now: Long) {
        denied.remove(id); denied.remove(address)
        list = (listOf(Monitor(id, address, name, now)) + list.filterNot { same(it, id, address) }).take(MAX)
        save()
    }

    /** Программа, которую раньше узнавали по адресу, обновилась и сообщила свой номер: дальше узнаём по нему. */
    @Synchronized fun introduce(id: String, address: String, name: String) {
        if (knows(id)) return // знакомый пришёл с адреса, который запомнили за другим устройством
        val old = list.firstOrNull { it.id.isEmpty() && it.address == address } ?: return
        list = list.map { if (it === old) old.copy(id = id, name = name) else it }
        save()
    }

    @Synchronized fun forget(monitor: Monitor) {
        list = list - monitor
        save()
    }

    /** Отказ — и номеру, и адресу: иначе тот же гость спрашивал бы снова и снова, называясь по-новому. */
    @Synchronized fun deny(id: String, address: String) {
        if (id.isNotEmpty()) denied += id
        denied += address
    }

    @Synchronized fun isDenied(id: String, address: String) = id in denied || address in denied

    @Synchronized fun forgetDenials() = denied.clear()

    private fun save() = store(list.joinToString("\n") { "${it.id}\t${it.address}\t${it.allowedAt}\t${it.name}" }, askNew)

    companion object {
        private const val MAX = 30
        private val ID = Regex("[A-Za-z0-9-]{8,64}")
        private const val KEY_MONITORS = "monitors"
        private const val KEY_ASK = "ask"
        private var shared: ViewerAccess? = null

        /** Список один на всё приложение. */
        @Synchronized fun of(context: Context): ViewerAccess = shared ?: run {
            val prefs = context.applicationContext.getSharedPreferences("access", Context.MODE_PRIVATE)
            ViewerAccess(prefs.getString(KEY_MONITORS, "") ?: "", prefs.getBoolean(KEY_ASK, true)) { monitors, ask ->
                prefs.edit { putString(KEY_MONITORS, monitors); putBoolean(KEY_ASK, ask) }
            }.also { shared = it }
        }

        /** Разобрать MSG_HELLO; null — непонятно (или номер не похож на номер). */
        fun parseHello(text: String): Hello? {
            val lines = text.split('\n')
            val id = lines[0].trim()
            if (!ID.matches(id)) return null
            return Hello(id, cleanName(lines.getOrElse(1) { "" }), lines.getOrElse(2) { "" })
        }

        /** Название приходит из сети: одна строка разумной длины, без невидимых знаков и без кавычек — в них оно показывается. */
        private fun cleanName(s: String) =
            s.filterNot { it in "«»" || it.isISOControl() || Character.getType(it).toByte() in HIDDEN }.trim().take(60)
        private val HIDDEN = setOf(Character.FORMAT, Character.LINE_SEPARATOR, Character.PARAGRAPH_SEPARATOR)

        private fun same(m: Monitor, id: String, address: String) = if (id.isEmpty()) m.id.isEmpty() && m.address == address else m.id == id

        private fun parse(saved: String): List<Monitor> = saved.split('\n').mapNotNull { line ->
            val f = line.split('\t', limit = 4)
            if (f.size < 4 || (f[0].isEmpty() && f[1].isEmpty())) null else Monitor(f[0], f[1], f[3], f[2].toLongOrNull() ?: 0L)
        }
    }
}
