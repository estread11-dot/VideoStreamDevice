package com.example.videostreamdevice

import android.content.Context
import android.os.Build
import android.provider.Settings

/** Название, по которому владелец узнаёт своё устройство: из настроек Android («Galaxy Tab A9»), а если его там нет — марка и модель. */
fun deviceName(context: Context): String {
    val own = try { Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME) } catch (_: Exception) { null }
    return own?.trim().orEmpty().ifEmpty { "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}" }
}
