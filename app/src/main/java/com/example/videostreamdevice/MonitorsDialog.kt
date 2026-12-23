package com.example.videostreamdevice

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Typeface
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.materialswitch.MaterialSwitch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Список мониторов, которым разрешено подключаться к камере этого телефона. */
object MonitorsDialog {

    @SuppressLint("SetTextI18n")
    fun show(activity: Activity) {
        val access = ViewerAccess.of(activity)
        val dp = activity.resources.displayMetrics.density
        fun px(v: Int) = (v * dp).toInt()
        fun text(size: Float, color: Int = R.attr.vsdText) = TextView(activity).apply { textSize = size; setTextColor(activity.themeColor(color)) }

        val hint = text(14f)
        fun showHint() {
            hint.text = if (access.askNew) "Новое устройство не увидит картинку и не сможет управлять съёмкой, пока вы не разрешите это на экране камеры."
                else "Сейчас подключиться к камере и управлять съёмкой может любой в той же сети Wi‑Fi."
            hint.setTextColor(activity.themeColor(if (access.askNew) R.attr.vsdDim else R.attr.vsdWarn))
        }
        showHint()
        val ask = MaterialSwitch(activity).apply {
            text = "Спрашивать о новых мониторах"
            textSize = 16f
            isChecked = access.askNew
            setOnCheckedChangeListener { _, on -> access.askNew = on; showHint() }
        }

        val rows = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        val day = SimpleDateFormat("d MMMM yyyy", Locale.forLanguageTag("ru"))
        fun render() {
            rows.removeAllViews()
            val monitors = access.monitors
            if (monitors.isEmpty()) rows.addView(text(14f, R.attr.vsdDim).apply { text = "Пока ни одного. Устройство появится здесь, когда вы разрешите ему подключиться." })
            for (m in monitors) rows.addView(LinearLayout(activity).apply {
                gravity = Gravity.CENTER_VERTICAL
                setBackgroundResource(R.drawable.input)
                setPadding(px(14), px(8), px(2), px(8))
                val about = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
                about.addView(text(16f).apply { text = m.name.ifEmpty { "Устройство ${m.address}" }; setTypeface(typeface, Typeface.BOLD) })
                about.addView(text(12.5f, R.attr.vsdDim).apply { text = "Разрешён ${day.format(Date(m.allowedAt))}\nАдрес был ${m.address}" })
                addView(about, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                addView(MaterialButton(activity, null, com.google.android.material.R.attr.borderlessButtonStyle).apply {
                    text = "Забыть"
                    setOnClickListener { access.forget(m); render() }
                })
            }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = px(8) })
        }
        render()

        val box = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(px(24), px(8), px(24), 0)
            addView(ask, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(hint, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = px(16) })
            addView(rows)
        }
        MaterialAlertDialogBuilder(activity)
            .setTitle(R.string.monitors)
            .setView(ScrollView(activity).apply { addView(box) })
            .setPositiveButton("Готово", null)
            .show()
    }
}
