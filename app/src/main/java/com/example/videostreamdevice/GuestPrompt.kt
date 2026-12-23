package com.example.videostreamdevice

import android.app.Activity
import android.content.DialogInterface
import androidx.appcompat.app.AlertDialog
import com.google.android.material.dialog.MaterialAlertDialogBuilder

/** Вопрос «Подключить новый монитор?» на экране камеры. Если устройств несколько — по очереди. */
class GuestPrompt(
    private val activity: Activity,
    /** Вопрос сейчас появится: экран должен быть виден. */
    private val onShow: () -> Unit,
    private val onAnswer: (guest: StreamServer.Guest, allow: Boolean) -> Unit,
) {
    private val queue = LinkedHashMap<Int, StreamServer.Guest>()
    private var shown: StreamServer.Guest? = null
    private var dialog: AlertDialog? = null

    fun ask(guest: StreamServer.Guest) {
        queue[guest.id] = guest
        next()
    }

    /** Гость ушёл сам — вопрос больше не нужен. */
    fun gone(id: Int) {
        queue.remove(id)
        if (shown?.id == id) {
            close()
            next()
        }
    }

    fun clear() {
        queue.clear()
        close()
    }

    private fun close() {
        dialog?.dismiss()
        dialog = null
        shown = null
    }

    private fun next() {
        if (shown != null || activity.isFinishing) return
        val g = queue.values.firstOrNull() ?: return
        shown = g
        onShow()
        val who = if (g.name.isEmpty()) "Устройство с адресом ${g.address}" else "«${g.name}» (адрес ${g.address})"
        val old = if (g.name.isEmpty()) " Программа на нём старой версии и не сообщает своего названия." else ""
        val later = if (g.name.isEmpty()) "Телефон запомнит его адрес и спросит снова, только если адрес сменится."
            else "Телефон запомнит его и больше не спросит."
        val d = MaterialAlertDialogBuilder(activity)
            .setTitle("Подключить новый монитор?")
            .setMessage("$who хочет видеть изображение с этой камеры и управлять съёмкой.$old\n\n" +
                "Разрешайте, только если узнаёте это устройство. $later")
            .setCancelable(false)
            .setPositiveButton("Разрешить") { _, _ -> done(g, true) }
            .setNegativeButton("Отклонить") { _, _ -> done(g, false) }
            .show()
        dialog = d
        // Вопрос появляется сам: касание, предназначенное кнопке под ним, не должно стать ответом.
        for (which in listOf(DialogInterface.BUTTON_POSITIVE, DialogInterface.BUTTON_NEGATIVE)) d.getButton(which).run {
            isEnabled = false
            postDelayed({ isEnabled = true }, GUARD_MS)
        }
    }

    private fun done(g: StreamServer.Guest, allow: Boolean) {
        queue.remove(g.id)
        close()
        onAnswer(g, allow)
        next()
    }

    private companion object { const val GUARD_MS = 800L }
}
