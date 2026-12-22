# Создаёт ярлык «Монитор камеры» на рабочем столе и в меню «Пуск».
# Повторный запуск просто обновляет ярлыки (например, если папку проекта перенесли).

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Launch = Join-Path $Root 'launch.ps1'
$Icon = Join-Path $Root 'public\icon.ico'
$Name = 'Монитор камеры.lnk'

$targets = @(
    (Join-Path ([Environment]::GetFolderPath('Desktop')) $Name),
    (Join-Path ([Environment]::GetFolderPath('Programs')) $Name)
)

$shell = New-Object -ComObject WScript.Shell
foreach ($path in $targets) {
    $lnk = $shell.CreateShortcut($path)
    $lnk.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
    $lnk.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Launch`""
    $lnk.WorkingDirectory = $Root
    $lnk.IconLocation = "$Icon,0"
    $lnk.WindowStyle = 7   # свёрнуто: служебное окно PowerShell почти не мелькает
    $lnk.Description = 'Живое изображение с камеры телефона'
    $lnk.Save()
    Write-Host "Ярлык создан: $path"
}
