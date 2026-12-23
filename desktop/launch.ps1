# Запуск «Монитора камеры»: поднимает локальный сервер (если ещё не запущен)
# и открывает окно приложения в Edge/Chrome без адресной строки.
# Сервер сам завершится примерно через 20 секунд после закрытия окна.

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Port = 8770
$Url = "http://127.0.0.1:$Port/"

function Show-Error([string]$text) {
    Add-Type -AssemblyName PresentationFramework
    [System.Windows.MessageBox]::Show($text, 'Монитор камеры', 'OK', 'Error') | Out-Null
}

function Test-Server {
    try {
        $r = Invoke-RestMethod -Uri "${Url}api/ping" -TimeoutSec 1
        return $r.app -eq 'vsd-monitor'
    } catch {
        return $false
    }
}

if (-not (Test-Server)) {
    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) {
        Show-Error "Не найден Node.js.`nУстановите его с nodejs.org (версия 18 или новее) и запустите ярлык снова."
        exit 1
    }
    # Где папка «Видео» (её могли перенести), сервер сам узнавал бы долго.
    $env:VSD_VIDEOS_DIR = [Environment]::GetFolderPath('MyVideos')
    Start-Process -FilePath $node.Source `
        -ArgumentList @("`"$Root\server.js`"", '--exit-when-idle') `
        -WorkingDirectory $Root -WindowStyle Hidden
    for ($i = 0; $i -lt 40 -and -not (Test-Server); $i++) { Start-Sleep -Milliseconds 250 }
    if (-not (Test-Server)) {
        Show-Error "Сервер монитора не запустился.`nЖурнал: $env:LOCALAPPDATA\VideoStreamMonitor\server.log`nВозможно, порт $Port занят другой программой."
        exit 1
    }
}

$candidates = @(
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)
$browser = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

if ($browser) {
    # --autoplay-policy: сигналы начала/конца записи звучат без предварительного щелчка в окне
    # (действует, если браузер ещё не был запущен).
    Start-Process -FilePath $browser -ArgumentList @("--app=$Url", '--window-size=1280,800', '--autoplay-policy=no-user-gesture-required')
} else {
    # Нет Edge/Chrome — открываем в браузере по умолчанию (будет обычная вкладка).
    Start-Process $Url
}
