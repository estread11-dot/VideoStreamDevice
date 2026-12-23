package com.example.videostreamdevice

import android.content.res.ColorStateList
import android.graphics.Color
import android.view.View
import android.widget.TextView
import com.google.android.material.button.MaterialButton

// Как выглядит запись — одинаково на экране камеры и на мониторе.

/** Кнопка записи: «Начать» — красная с кружком, «Остановить» — с красной рамкой и квадратом. */
fun MaterialButton.showStop(stop: Boolean) {
    if (isActivated == stop) return
    isActivated = stop
    setIconResource(if (stop) R.drawable.ic_stop else R.drawable.ic_record)
}

/** Отметка и рамка записи: красные, а если пропала связь — жёлтые. */
fun markLost(badge: TextView, frame: View, lost: Boolean) {
    if (badge.isSelected == lost) return
    badge.isSelected = lost
    val tint = if (lost) ColorStateList.valueOf(badge.context.themeColor(R.attr.vsdWarn)) else null
    badge.backgroundTintList = tint
    frame.backgroundTintList = tint
    badge.setTextColor(if (lost) badge.context.themeColor(R.attr.vsdBg) else Color.WHITE)
}
