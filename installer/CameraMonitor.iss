; Установщик «Монитор камеры» для Windows (Inno Setup 6).
; Собирается скриптом installer\build.ps1: он готовит файлы в build\installer и вызывает ISCC.
; Устанавливается без прав администратора (для текущего пользователя); можно выбрать «для всех».

#ifndef AppVersion
  #define AppVersion "1.5.0"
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
; Сразу после установки проводник перечитывает значки: иначе на рабочем столе ещё долго виден значок прежней версии.
ChangesAssociations=yes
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
; Первой: она нужна ещё до установки — закрыть работающую программу (см. PrepareToInstall).
Source: "{#Stage}\CameraMonitor.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\app\*"; DestDir: "{app}\app"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\node\*"; DestDir: "{app}\node"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Монитор камеры"; Filename: "{app}\CameraMonitor.exe"; IconFilename: "{app}\app\public\icon.ico"; Comment: "Живое изображение с камеры телефона"
Name: "{autodesktop}\Монитор камеры"; Filename: "{app}\CameraMonitor.exe"; IconFilename: "{app}\app\public\icon.ico"; Comment: "Живое изображение с камеры телефона"; Tasks: desktopicon

[Run]
Filename: "{code:WingetPath}"; Parameters: "install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements"; StatusMsg: "Устанавливается FFmpeg (может занять несколько минут)…"; Tasks: ffmpeg; Flags: waituntilterminated
Filename: "{app}\CameraMonitor.exe"; Description: "Запустить «Монитор камеры»"; Flags: postinstall nowait skipifsilent

[UninstallRun]
; Обычно программа уже закрыта (см. CurUninstallStepChanged), это — на всякий случай.
Filename: "{app}\CameraMonitor.exe"; Parameters: "--stop --quiet"; RunOnceId: "StopServer"; Flags: waituntilterminated runhidden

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

{ Закрыть работающую программу. Если идёт запись на компьютер, Exe сам спросит, остановить ли её, а пока файл
  сохраняется, покажет это в своём окне. Code: 0 — закрыта, 1 — не закрылась, 2 — пользователь передумал.
  False — Exe не запустился. }
function StopMonitor(Exe: String; Quiet: Boolean; var Code: Integer): Boolean;
var
  Params: String;
begin
  Params := '--stop';
  if Quiet then
    Params := Params + ' --quiet';
  Result := Exec(Exe, Params, '', SW_SHOWNORMAL, ewWaitUntilTerminated, Code);
end;

{ Почему нельзя продолжать, если программа не закрыта; пустая строка — можно. }
function StillRunning(Code: Integer; Stopped, Again: String): String;
begin
  Result := '';
  if Code = 1 then
    Result := Stopped + ': «Монитор камеры» не закрылся — он ещё сохраняет запись или не отвечает.' + #13#10#13#10 +
      'Подождите немного, закройте его окно, затем ' + Again + '. Если не поможет — перезагрузите компьютер.';
  if Code = 2 then
    Result := Stopped + ': «Монитор камеры» продолжает работать.' + #13#10#13#10 +
      'Когда запись закончится и сохранится, ' + Again + '.';
end;

{ Обновление поверх работающей программы: сначала закрываем её. Непустой ответ останавливает установку раньше,
  чем изменится хоть один файл. }
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
  Started: Boolean;
begin
  Result := '';
  if not FileExists(ExpandConstant('{app}\CameraMonitor.exe')) then
    Exit;
  { Закрывает программа запуска из этого установщика: установленная может быть старой, а версия 1.3 ждала
    сохранения записи только полминуты и продолжала установку, даже если файл ещё не готов. }
  Started := False;
  try
    ExtractTemporaryFile('CameraMonitor.exe');
    Started := StopMonitor(ExpandConstant('{tmp}\CameraMonitor.exe'), WizardSilent, Code);
  except
    Log(GetExceptionMessage);
  end;
  if not Started then
    Started := StopMonitor(ExpandConstant('{app}\CameraMonitor.exe'), WizardSilent, Code);
  if Started then
    Result := StillRunning(Code, 'Установка остановлена', 'нажмите «Назад» и снова «Установить»');
end;

{ Удаление работающей программы: закрываем её после вопроса «удалить?», но раньше, чем удалится хоть один файл. }
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Code: Integer;
  Reason: String;
begin
  if CurUninstallStep <> usAppMutexCheck then
    Exit;
  Reason := '';
  if StopMonitor(ExpandConstant('{app}\CameraMonitor.exe'), UninstallSilent, Code) then
    Reason := StillRunning(Code, 'Удаление остановлено', 'запустите удаление снова');
  if Reason <> '' then
  begin
    Log(Reason);
    if not UninstallSilent then
      MsgBox(Reason, mbError, MB_OK);
    Abort;
  end;
end;
