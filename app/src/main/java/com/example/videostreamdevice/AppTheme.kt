package com.example.videostreamdevice

import android.app.Activity
import android.content.Context
import android.os.Build
import android.view.ContextThemeWrapper
import android.view.LayoutInflater
import android.widget.LinearLayout
import android.widget.ScrollView
import androidx.annotation.AttrRes
import androidx.annotation.StyleRes
import androidx.appcompat.app.AlertDialog
import androidx.core.content.edit
import com.example.videostreamdevice.databinding.ItemThemeBinding
import com.google.android.material.color.MaterialColors
import com.google.android.material.dialog.MaterialAlertDialogBuilder

/** Тема оформления: те же пять, что в окне на компьютере (desktop/public/theme.js). Цвета — в res/values/themes.xml. */
enum class AppTheme(val title: String, val kind: String, @param:StyleRes private val style: Int) {
    COFFEE("Кофе и терракота", "тёмная", R.style.Theme_Vsd_Coffee),
    SPRUCE("Ель и янтарь", "тёмная", R.style.Theme_Vsd_Spruce),
    MIDNIGHT("Полночь и лаванда", "тёмная", R.style.Theme_Vsd_Midnight),
    CLAUDE("Крем и терракота", "светлая", R.style.Theme_Vsd_Claude),
    PAPER("Бумага и чернила", "светлая", R.style.Theme_Vsd_Paper);

    companion object {
        private const val KEY = "theme"
        private fun prefs(context: Context) = context.getSharedPreferences("look", Context.MODE_PRIVATE)

        fun current(context: Context): AppTheme {
            val saved = prefs(context).getString(KEY, null)
            return entries.firstOrNull { it.name == saved } ?: COFFEE
        }

        /** Вызывать в onCreate экрана до super: тогда в выбранной теме и сам экран, и все его окошки. */
        fun apply(activity: Activity) = activity.setTheme(current(activity).style)

        /** Список тем; каждая строка нарисована цветами своей темы. */
        fun showDialog(activity: Activity) {
            val dp = activity.resources.displayMetrics.density
            val now = current(activity)
            val list = LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                setPadding((20 * dp).toInt(), (8 * dp).toInt(), (20 * dp).toInt(), 0)
            }
            var dialog: AlertDialog? = null
            for (t in entries) {
                val row = ItemThemeBinding.inflate(LayoutInflater.from(ContextThemeWrapper(activity, t.style)), list, true)
                row.title.text = t.title
                row.kind.text = t.kind
                row.root.isSelected = t == now
                row.root.setOnClickListener {
                    dialog?.dismiss()
                    if (t == now) return@setOnClickListener
                    prefs(activity).edit { putString(KEY, t.name) }
                    // Заставка при запуске — тоже в цветах выбранной темы.
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) activity.splashScreen.setSplashScreenTheme(t.style)
                    activity.recreate()
                }
            }
            // Прокрутка: на телефоне, лежащем на боку, все пять строк по высоте не помещаются.
            dialog = MaterialAlertDialogBuilder(activity).setTitle(R.string.theme).setView(ScrollView(activity).apply { addView(list) })
                .setNegativeButton(R.string.close, null).show()
        }
    }
}

/** Цвет нынешней темы, например R.attr.vsdAccent. */
fun Context.themeColor(@AttrRes attr: Int): Int = MaterialColors.getColor(this, attr, "AppTheme")
