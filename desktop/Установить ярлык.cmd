@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-shortcut.ps1"
echo.
echo Готово. Запускайте «Монитор камеры» с рабочего стола.
pause
