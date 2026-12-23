# Сборка установщика «Монитор камеры»: dist\CameraMonitor-Setup-<версия>.exe
# Нужно: установленный Node.js (node.exe кладётся в установщик), файл installer\node-LICENSE.txt
# (лицензия Node.js той же версии, https://github.com/nodejs/node/blob/<версия>/LICENSE) и Inno Setup 6.
#   powershell -ExecutionPolicy Bypass -File installer\build.ps1              — всё
#   powershell -ExecutionPolicy Bypass -File installer\build.ps1 -SkipSetup   — только подготовить файлы и программу запуска
param([switch]$SkipSetup, [string]$Iscc = '')

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Desktop = Join-Path $Root 'desktop'
$Stage = Join-Path $Root 'build\installer'
$Version = (Get-Content (Join-Path $Desktop 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
Write-Host "Версия программы: $Version"
$shown = [regex]::Match((Get-Content (Join-Path $Desktop 'server.js') -Raw -Encoding UTF8), "const VERSION = '([^']+)'").Groups[1].Value
if ($shown -and $shown -ne $Version) { throw "Версии расходятся: в package.json — $Version, в server.js — $shown." }

if (Test-Path $Stage) { Remove-Item $Stage -Recurse -Force }
New-Item -ItemType Directory -Force (Join-Path $Stage 'app'), (Join-Path $Stage 'node') | Out-Null

# Файлы программы — без тестов и старых скриптов ярлыка.
Copy-Item (Join-Path $Desktop 'server.js'), (Join-Path $Desktop 'package.json') (Join-Path $Stage 'app')
Copy-Item (Join-Path $Desktop 'lib') (Join-Path $Stage 'app') -Recurse
Copy-Item (Join-Path $Desktop 'public') (Join-Path $Stage 'app') -Recurse

# Node.js — тот, что установлен на этом компьютере.
$node = (Get-Command node -ErrorAction Stop).Source
Copy-Item $node (Join-Path $Stage 'node\node.exe')
Write-Host "Node.js: $(& $node -v)"
$lic = Join-Path $PSScriptRoot 'node-LICENSE.txt'
if (Test-Path $lic) {
    Copy-Item $lic (Join-Path $Stage 'node\LICENSE.txt')
} elseif (-not $SkipSetup) {
    throw "Нет файла $lic — лицензии Node.js (её нужно положить рядом с node.exe)."
}

# Программа запуска — встроенным в Windows компилятором C#. Версия у неё та же, что у всей программы.
$verFile = Join-Path $Root 'build\LauncherVersion.cs'
'AssemblyVersion', 'AssemblyFileVersion' | ForEach-Object { "[assembly: System.Reflection.$_(`"$Version.0`")]" } |
    Set-Content $verFile -Encoding UTF8
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo /target:winexe /optimize+ /codepage:65001 /r:System.Windows.Forms.dll /r:System.Drawing.dll `
    "/win32icon:$(Join-Path $Desktop 'public\icon.ico')" "/out:$(Join-Path $Stage 'CameraMonitor.exe')" `
    (Join-Path $PSScriptRoot 'Launcher.cs') $verFile
if ($LASTEXITCODE) { throw 'Не собралась программа запуска (Launcher.cs).' }
Write-Host "Файлы подготовлены: $Stage"
if ($SkipSetup) { return }

if (-not $Iscc) {
    $Iscc = @("${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe", "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
        "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $Iscc) { throw 'Не найден Inno Setup 6 (ISCC.exe). Установить: winget install JRSoftware.InnoSetup' }
& $Iscc /Q "/DAppVersion=$Version" "/DStage=$Stage" (Join-Path $PSScriptRoot 'CameraMonitor.iss')
if ($LASTEXITCODE) { throw 'Inno Setup завершился с ошибкой.' }
Get-Item (Join-Path $Root "dist\CameraMonitor-Setup-$Version.exe")
