package com.example.videostreamdevice

import android.os.Bundle
import android.widget.LinearLayout
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.widget.NestedScrollView
import com.google.android.material.appbar.MaterialToolbar

/** Отдельный экран «Надписи на видео» (из главного меню): та же панель, что и шторка на экране камеры. */
class OverlaySettingsActivity : AppCompatActivity() {
    private val picker = OverlayPicker(this)
    private var panel: OverlaySettingsPanel? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        AppTheme.apply(this)
        super.onCreate(savedInstanceState)
        val p = OverlaySettingsPanel(this, picker)
        panel = p
        val bar = MaterialToolbar(this).apply {
            title = getString(R.string.overlay_title)
            setNavigationIcon(R.drawable.ic_back)
            setNavigationIconTint(themeColor(R.attr.vsdText))
            setNavigationOnClickListener { finish() }
        }
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(bar)
            addView(p.header)
            addView(NestedScrollView(this@OverlaySettingsActivity).apply { addView(p.root) },
                LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        }
        setContentView(col)
        // Android 15+ рисует приложение под системными панелями и клавиатурой — отодвигаем содержимое.
        ViewCompat.setOnApplyWindowInsetsListener(col) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
    }

    override fun onPause() {
        panel?.flush()
        super.onPause()
    }

    override fun onDestroy() {
        panel?.close()
        super.onDestroy()
    }
}
