plugins {
    alias(libs.plugins.android.application)
}

android {
    namespace = "com.example.videostreamdevice"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.example.videostreamdevice"
        // Android 10 и новее (телефон-камера и планшет-монитор).
        minSdk = 29
        targetSdk = 36
        versionCode = 10
        versionName = "1.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // Подпись debug-ключом, чтобы release-APK можно было сразу установить на свои устройства.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        viewBinding = true
        buildConfig = true
    }

    // Сетевой сервер телефона проверяется обычными тестами на компьютере: Log и SystemClock там — заглушки.
    testOptions { unitTests.isReturnDefaultValues = true }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.activity.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.material)
    implementation(libs.camera.core)
    implementation(libs.camera.camera2)
    implementation(libs.camera.lifecycle)
    implementation(libs.camera.video)
    implementation(libs.camera.view)
    implementation(libs.camera.effects)
    // QR-коды (подключение монитора). Файл — тот же, что com.google.zxing:core:3.5.0 в Maven Central.
    implementation(files("libs/zxing-core-3.5.0.jar"))

    testImplementation(libs.junit)
}

// После сборки release-версии готовый APK копируется в папку dist в корне проекта
// под понятным именем, например dist/camera-monitor-0.2.apk.
val exportReleaseApk by tasks.registering(Copy::class) {
    from(layout.buildDirectory.file("outputs/apk/release/app-release.apk"))
    into(rootProject.layout.projectDirectory.dir("dist"))
    rename { "camera-monitor-${android.defaultConfig.versionName}.apk" }
}
tasks.matching { it.name == "assembleRelease" }.configureEach { finalizedBy(exportReleaseApk) }
