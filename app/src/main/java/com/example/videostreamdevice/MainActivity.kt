package com.example.videostreamdevice

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.example.videostreamdevice.databinding.ActivityMainBinding

/** Выбор режима. */
class MainActivity : AppCompatActivity() {

    @SuppressLint("SetTextI18n")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        ViewCompat.setOnApplyWindowInsetsListener(binding.root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        binding.btnCamera.setOnClickListener { startActivity(Intent(this, CameraActivity::class.java)) }
        binding.btnMonitor.setOnClickListener { startActivity(Intent(this, MonitorActivity::class.java)) }
        binding.btnOverlay.setOnClickListener { startActivity(Intent(this, OverlaySettingsActivity::class.java)) }
        binding.btnMonitors.setOnClickListener { MonitorsDialog.show(this) }
        // Приложение само в интернет не ходит: страница открывается в браузере, только по нажатию.
        binding.btnUpdates.setOnClickListener {
            try {
                startActivity(Intent(Intent.ACTION_VIEW, RELEASES_URL.toUri()))
            } catch (e: ActivityNotFoundException) {
                Toast.makeText(this, "Нет браузера. Адрес страницы: $RELEASES_URL", Toast.LENGTH_LONG).show()
            }
        }

        val hasCamera = packageManager.hasSystemFeature("android.hardware.camera.any")
        binding.btnCamera.isEnabled = hasCamera
        binding.txtDeviceInfo.text =
            "${Build.MANUFACTURER} ${Build.MODEL}, Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})" +
                "\nВерсия приложения ${BuildConfig.VERSION_NAME}"
    }

    companion object {
        private const val RELEASES_URL = "https://github.com/estread11-dot/VideoStreamDevice/releases"
    }
}
