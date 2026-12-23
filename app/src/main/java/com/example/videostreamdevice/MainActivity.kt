package com.example.videostreamdevice

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.widget.LinearLayout
import android.widget.Toast
import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.appcompat.app.AppCompatActivity
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import androidx.core.view.updateLayoutParams
import com.example.videostreamdevice.databinding.ActivityMainBinding
import com.example.videostreamdevice.databinding.ItemModeBinding
import com.example.videostreamdevice.databinding.ItemRowBinding

/** Выбор режима. */
class MainActivity : AppCompatActivity() {

    @SuppressLint("SetTextI18n")
    override fun onCreate(savedInstanceState: Bundle?) {
        AppTheme.apply(this)
        super.onCreate(savedInstanceState)
        val binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        ViewCompat.setOnApplyWindowInsetsListener(binding.root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        binding.btnCamera.fill(R.drawable.ic_camera, R.string.mode_camera, R.string.mode_camera_hint) {
            startActivity(Intent(this, CameraActivity::class.java))
        }
        binding.btnMonitor.fill(R.drawable.ic_monitor, R.string.mode_monitor, R.string.mode_monitor_hint) {
            startActivity(Intent(this, MonitorActivity::class.java))
        }
        binding.btnOverlay.fill(R.drawable.ic_text, R.string.overlay_title) { startActivity(Intent(this, OverlaySettingsActivity::class.java)) }
        binding.btnMonitors.fill(R.drawable.ic_shield, R.string.monitors) { MonitorsDialog.show(this) }
        binding.btnTheme.fill(R.drawable.ic_theme, R.string.theme, AppTheme.current(this).title) { AppTheme.showDialog(this) }
        // Приложение само в интернет не ходит: страница открывается в браузере, только по нажатию.
        binding.btnUpdates.fill(R.drawable.ic_download, R.string.updates) {
            try {
                startActivity(Intent(Intent.ACTION_VIEW, RELEASES_URL.toUri()))
            } catch (e: ActivityNotFoundException) {
                Toast.makeText(this, "Нет браузера. Адрес страницы: $RELEASES_URL", Toast.LENGTH_LONG).show()
            }
        }

        // Планшет и телефон на боку: два режима рядом.
        if (resources.configuration.screenWidthDp >= 600) {
            binding.modes.orientation = LinearLayout.HORIZONTAL
            for (card in listOf(binding.btnCamera.root, binding.btnMonitor.root)) card.updateLayoutParams<LinearLayout.LayoutParams> {
                width = 0
                height = LinearLayout.LayoutParams.MATCH_PARENT
                weight = 1f
                if (card === binding.btnMonitor.root) { marginStart = topMargin; topMargin = 0 }
            }
        }

        val hasCamera = packageManager.hasSystemFeature("android.hardware.camera.any")
        binding.btnCamera.root.isEnabled = hasCamera
        if (!hasCamera) binding.btnCamera.root.alpha = 0.5f
        binding.txtDeviceInfo.text =
            "${Build.MANUFACTURER} ${Build.MODEL}, Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})" +
                "\nВерсия приложения ${BuildConfig.VERSION_NAME}"
    }

    private fun ItemModeBinding.fill(@DrawableRes picture: Int, @StringRes name: Int, @StringRes about: Int, onClick: () -> Unit) {
        icon.setImageResource(picture)
        title.setText(name)
        hint.setText(about)
        root.setOnClickListener { onClick() }
    }

    private fun ItemRowBinding.fill(@DrawableRes picture: Int, @StringRes name: Int, now: String = "", onClick: () -> Unit) {
        icon.setImageResource(picture)
        title.setText(name)
        value.text = now
        value.isVisible = now.isNotEmpty()
        root.setOnClickListener { onClick() }
    }

    companion object {
        private const val RELEASES_URL = "https://github.com/estread11-dot/VideoStreamDevice/releases"
    }
}
