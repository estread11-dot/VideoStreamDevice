package com.example.videostreamdevice

import org.json.JSONObject

/**
 * Сведения о телефоне-камере для зрителя (сообщение MSG_INFO): по ним на планшете и компьютере видно,
 * хватит ли заряда и места до конца съёмки, и работает увеличение.
 */
data class PhoneInfo(
    /** Версия приложения на телефоне. */
    val app: String = "",
    /** Заряд, %; -1 — неизвестно. */
    val battery: Int = -1,
    val charging: Boolean = false,
    /** Телефон сильно нагрелся: Android начинает замедлять его, запись может прерваться. */
    val hot: Boolean = false,
    /** Свободно в памяти телефона, МБ; -1 — неизвестно. */
    val freeMb: Long = -1,
    /** На сколько минут записи в телефон хватит места; -1 — неизвестно. */
    val recordMinutes: Int = -1,
    /** Увеличение × 100: текущее, наименьшее и наибольшее (0 — камера ещё не открыта). */
    val zoom: Int = 0,
    val zoomMin: Int = 0,
    val zoomMax: Int = 0,
) {
    /** Камера умеет увеличивать, и зритель может этим управлять. */
    val canZoom: Boolean get() = zoom > 0 && zoomMax > zoomMin

    /** Заряда или места осталось мало — на экране это выделяется. */
    val lowBattery: Boolean get() = battery in 0..15 && !charging
    val lowSpace: Boolean get() = recordMinutes in 0..9
    val needsAttention: Boolean get() = lowBattery || lowSpace || hot

    fun toJson(): ByteArray = JSONObject()
        .put("app", app)
        .put("battery", battery).put("charging", charging).put("hot", hot)
        .put("freeMb", freeMb).put("recordMinutes", recordMinutes)
        .put("zoom", zoom).put("zoomMin", zoomMin).put("zoomMax", zoomMax)
        .toString().toByteArray(Charsets.UTF_8)

    /** Коротко для строки состояния: «заряд 57 %, места на ≈ 95 мин». */
    fun describe(): String {
        val parts = ArrayList<String>()
        if (battery >= 0) parts += "заряд $battery %" + if (charging) " (заряжается)" else ""
        if (recordMinutes >= 0) parts += "места на ≈ ${formatMinutes(recordMinutes)}"
        if (hot) parts += "телефон перегревается"
        return parts.joinToString(", ")
    }

    companion object {
        /** Запись в телефон в Full HD занимает около 20 Мбит/с вместе со звуком. */
        const val DEFAULT_BYTES_PER_SEC = 2_500_000L
        /** Столько места не занимаем: телефону нужен запас, а CameraX останавливает запись заранее. */
        private const val RESERVE_BYTES = 200L * 1024 * 1024

        fun minutesLeft(freeBytes: Long, bytesPerSec: Long = DEFAULT_BYTES_PER_SEC): Int =
            ((freeBytes - RESERVE_BYTES).coerceAtLeast(0) / bytesPerSec.coerceAtLeast(1) / 60).coerceAtMost(100_000).toInt()

        fun formatMinutes(min: Int): String =
            if (min < 120) "$min мин" else "${min / 60} ч"

        /** «2,5×» */
        fun formatZoom(zoom100: Int): String {
            val tenths = (zoom100 + 5) / 10
            return if (tenths % 10 == 0) "${tenths / 10}×" else "${tenths / 10},${tenths % 10}×"
        }

        fun fromJson(data: ByteArray): PhoneInfo? = try {
            val o = JSONObject(String(data, Charsets.UTF_8))
            PhoneInfo(
                app = o.optString("app"),
                battery = o.optInt("battery", -1), charging = o.optBoolean("charging"), hot = o.optBoolean("hot"),
                freeMb = o.optLong("freeMb", -1), recordMinutes = o.optInt("recordMinutes", -1),
                zoom = o.optInt("zoom"), zoomMin = o.optInt("zoomMin"), zoomMax = o.optInt("zoomMax"),
            )
        } catch (e: Exception) {
            null
        }
    }
}
