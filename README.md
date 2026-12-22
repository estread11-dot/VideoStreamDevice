# VideoStreamDevice — «Монитор камеры»

Телефон на Android снимает видео, а планшет или компьютер с Windows показывает изображение с его камеры
по домашней сети Wi-Fi, управляет подсветкой и записью.

* `app/` — приложение для Android (один APK для телефона и планшета): Kotlin, CameraX.
* `desktop/` — «Монитор камеры» для Windows: Node.js без сторонних библиотек, окно в Edge или Chrome.
* `installer/` — установщик для Windows (Inno Setup 6).

Сборка: `gradlew assembleRelease` (Android), `npm test` в папке `desktop`, `installer\build.ps1` (установщик).
