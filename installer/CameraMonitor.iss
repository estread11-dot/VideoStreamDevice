; Установщик «Монитор камеры» для Windows (Inno Setup 6).
; Собирается скриптом installer\build.ps1: он готовит файлы в build\installer и вызывает ISCC.
; Устанавливается без прав администратора (для текущего пользователя); можно выбрать «для всех».

#ifndef AppVersion
  #define AppVersion "1.3.0"
#endif
#ifndef Stage
  #define Stage "..\build\installer"
#endif

[Setup]
AppId={{6F1B2C3D-8E4A-4B5C-9D7E-2A1B3C4D5E6F}
AppName=Монитор камеры
AppVersion={#AppVersion}
AppVerName=Монитор камеры {#AppVersion}
AppPublisher=VideoStreamDevice
VersionInfoVersion={#AppVersion}
DefaultDirName={autopf}\Монитор камеры
DefaultGroupName=Монитор камеры
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir=..\dist
OutputBaseFilename=CameraMonitor-Setup-{#AppVersion}
SetupIconFile=..\desktop\public\icon.ico
UninstallDisplayIcon={app}\CameraMonitor.exe
UninstallDisplayName=Монитор камеры
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0

[Languages]
Name: "ru"; MessagesFile: "compiler:Languages\Russian.isl"

[Tasks]
Name: "desktopicon"; Description: "Ярлык на рабочем столе"; GroupDescription: "Ярлыки:"
Name: "ffmpeg"; Description: "Установить FFmpeg — он нужен для записи на компьютер и бегущей строки в готовое видео (скачивается через winget, около 100 МБ)"; GroupDescription: "Дополнительно:"; Check: NeedFfmpeg

[InstallDelete]
; Файлы прежней версии программы, которых нет в новой, не остаются.
Type: filesandordirs; Name: "{app}\app"

[Files]
Source: "{#Stage}\CameraMonitor.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\app\*"; DestDir: "{app}\app"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\node\*"; DestDir: "{app}\node"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Монитор камеры"; Filename: "{app}\CameraMonitor.exe"; Comment: "Живое изображение с камеры телефона"
Name: "{autodesktop}\Монитор камеры"; Filename: "{app}\CameraMonitor.exe"; Comment: "Живое изображение с камеры телефона"; Tasks: desktopicon

[Run]
Filename: "{code:WingetPath}"; Parameters: "install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements"; StatusMsg: "Устанавливается FFmpeg (может занять несколько минут)…"; Tasks: ffmpeg; Flags: waituntilterminated
Filename: "{app}\CameraMonitor.exe"; Description: "Запустить «Монитор камеры»"; Flags: postinstall nowait skipifsilent

[UninstallRun]
Filename: "{app}\CameraMonitor.exe"; Parameters: "--stop"; RunOnceId: "StopServer"; Flags: waituntilterminated runhidden

[Code]
function WingetPath(Param: String): String;
begin
  Result := ExpandConstant('{localappdata}\Microsoft\WindowsApps\winget.exe');
end;

{ FFmpeg уже есть: в PATH, установлен через winget или лежит в C:\ffmpeg (программа ищет там же). }
function FfmpegFound: Boolean;
var
  FindRec: TFindRec;
begin
  Result := FileSearch('ffmpeg.exe', GetEnv('PATH')) <> '';
  if not Result then
    Result := FileExists(ExpandConstant('{localappdata}\Microsoft\WinGet\Links\ffmpeg.exe'));
  if not Result then
    if FindFirst(ExpandConstant('{localappdata}\Microsoft\WinGet\Packages\*FFmpeg*'), FindRec) then
    begin
      Result := True;
      FindClose(FindRec);
    end;
  if not Result then
    Result := FileExists('C:\ffmpeg\bin\ffmpeg.exe');
end;

function NeedFfmpeg: Boolean;
begin
  Result := (not FfmpegFound) and FileExists(WingetPath(''));
end;

{ Обновление поверх работающей программы: сначала останавливаем её сервер. }
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Exe: String;
  Code: Integer;
begin
  Exe := ExpandConstant('{app}\CameraMonitor.exe');
  if FileExists(Exe) then
    Exec(Exe, '--stop', '', SW_HIDE, ewWaitUntilTerminated, Code);
  Result := '';
end;
