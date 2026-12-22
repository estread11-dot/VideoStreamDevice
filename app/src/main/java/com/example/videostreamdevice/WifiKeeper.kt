package com.example.videostreamdevice

import android.annotation.SuppressLint
import android.content.Context
import android.net.wifi.WifiManager
import android.util.Log

/**
 * Не даёт Wi-Fi «засыпать» между кадрами, пока открыт экран камеры или монитора: меньше рывков
 * изображения и обрывов связи. Действует, только пока экран включён, батарею заметно не тратит.
 */
class WifiKeeper(context: Context) {
    private val lock: WifiManager.WifiLock? = try {
        (context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager)
            .createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "vsd:stream").also { it.setReferenceCounted(false) }
    } catch (e: Exception) {
        Log.w(TAG, "create", e)
        null
    }

    @SuppressLint("WakelockTimeout") // отпускаем, когда экран скрыт
    fun acquire() {
        try { lock?.acquire() } catch (e: Exception) { Log.w(TAG, "acquire", e) }
    }

    fun release() {
        try { if (lock?.isHeld == true) lock.release() } catch (e: Exception) { Log.w(TAG, "release", e) }
    }

    companion object { private const val TAG = "WifiKeeper" }
}
