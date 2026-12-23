'use strict';
// То, о чём программа просит Windows: папка «Видео», выбор папки в обычном окне, свободное место
// на диске и «не засыпай, идёт запись». Сервер при этом никогда не останавливается в ожидании ответа:
// телефон, не слыша его 4 секунды, решил бы, что компьютер пропал.

const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DISK_TIMEOUT_MS = 3000;
const FOLDER_TIMEOUT_MS = 10000;

/** Скрытый PowerShell. @return вывод или null, если не получилось. */
function powershell(script, { timeout, env, sta } = {}) {
  const args = ['-NoProfile', '-NonInteractive', ...(sta ? ['-STA'] : []), '-Command',
    `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}`];
  return new Promise((resolve) => {
    try {
      execFile('powershell.exe', args, { encoding: 'utf8', windowsHide: true, timeout, env: { ...process.env, ...env } },
        (err, out) => resolve(err ? null : String(out || '').trim()));
    } catch {
      resolve(null);
    }
  });
}

/** Папка «Видео» пользователя (её могли перенести, например, в OneDrive); null — узнать не удалось. */
async function videosFolder() {
  const given = process.env.VSD_VIDEOS_DIR; // программа запуска сообщает её сразу
  if (given && path.isAbsolute(given)) return given;
  const out = await powershell("[Environment]::GetFolderPath('MyVideos')", { timeout: 20000 });
  return out && path.isAbsolute(out) ? out : null;
}

const FOLDER_DIALOG = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
  "$d.Description = 'Папка для записей с камеры телефона'",
  '$d.ShowNewFolderButton = $true',
  'if ($env:VSD_PICK_DIR -and (Test-Path -LiteralPath $env:VSD_PICK_DIR)) { $d.SelectedPath = $env:VSD_PICK_DIR }',
  // Невидимое окно «поверх всех» как владелец — иначе выбор папки может открыться за окном монитора.
  '$o = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0 }',
  '$o.Show(); $o.Activate()',
  'if ($d.ShowDialog($o) -eq [System.Windows.Forms.DialogResult]::OK) { $d.SelectedPath }',
  '$o.Close()',
].join('; ');

/** Обычное окно Windows «Выберите папку». @return путь или null, если передумали. */
async function pickFolder(initialDir) {
  if (process.env.VSD_TEST_PICK) return process.env.VSD_TEST_PICK;
  const out = await powershell(FOLDER_DIALOG, { sta: true, timeout: 30 * 60 * 1000, env: { VSD_PICK_DIR: initialDir || '' } });
  const dir = String(out || '').split(/\r?\n/).pop();
  return path.isAbsolute(dir) ? dir : null;
}

/** Ответ или значение other, если ждать дольше ms. */
function within(promise, ms, other) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => { timer = setTimeout(() => resolve(other), ms); }),
  ]).finally(() => clearTimeout(timer));
}

const FOLDER_ERRORS = {
  EPERM: 'Windows не разрешает в неё записывать',
  EACCES: 'Windows не разрешает в неё записывать',
  EROFS: 'этот диск доступен только для чтения',
  ENOENT: 'такого диска или папки нет',
  ENOTDIR: 'по этому адресу не папка, а файл',
  EEXIST: 'по этому адресу не папка, а файл',
  ENOSPC: 'на диске нет места',
};

/**
 * Можно ли записывать в папку: создаём её (если нужно) и пробный файл — права доступа в Windows
 * иначе не узнать. @return '' — можно, иначе причина.
 */
function folderProblem(dir) {
  const attempt = async () => {
    const probe = path.join(dir, `.vsd-${process.pid}-${Date.now()}.tmp`);
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(probe, 'проверка');
      await fs.promises.rm(probe, { force: true });
      return '';
    } catch (e) {
      return FOLDER_ERRORS[e.code] || e.message;
    }
  };
  return within(attempt(), FOLDER_TIMEOUT_MS, 'диск не отвечает');
}

const asked = new Map(); // папка -> ещё не полученный ответ

/** Сколько байт свободно на диске с этой папкой; null — неизвестно (старый Node.js, диск не отвечает). */
async function freeBytes(dir) {
  if (process.env.VSD_TEST_FREE) { // тесты задают число сами — в файле
    try { return Number(fs.readFileSync(process.env.VSD_TEST_FREE, 'utf8')); } catch { return null; }
  }
  if (!fs.promises.statfs) return null;
  // Пропавший сетевой диск может молчать очень долго: новых вопросов к нему, пока он молчит, не задаём.
  let answer = asked.get(dir);
  if (!answer) {
    answer = fs.promises.statfs(dir).then((s) => s.bavail * s.bsize, () => null).finally(() => asked.delete(dir));
    asked.set(dir, answer);
  }
  return within(answer, DISK_TIMEOUT_MS, null);
}

// ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED: не засыпать и не гасить экран, пока процесс жив.
const STAY_AWAKE = [
  "Add-Type -Namespace VSD -Name Power -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);'",
  '[void][VSD.Power]::SetThreadExecutionState([uint32]2147483651)',
  '[void][Console]::In.ReadLine()',
].join('; ');

/**
 * Просьба к Windows не засыпать. Её держит отдельный маленький процесс: он завершается, когда закрывается
 * его ввод. Если ввод закрылся без прощания — сервер аварийно завершился, — программа запуска поднимет его снова.
 * Не запустился сам помощник — запись от этого не страдает.
 */
class KeepAwake {
  constructor(log, port) {
    this.log = log;
    this.port = port;
    this.proc = null;
  }

  set(on) {
    if (on === !!this.proc) return;
    if (!on) {
      const p = this.proc;
      this.proc = null;
      try { p.stdin.end('ok\n'); } catch { /* уже завершился */ }
      return;
    }
    if (process.env.VSD_KEEP_AWAKE === '0' || process.platform !== 'win32') return;
    // Программа запуска умеет это сама; без неё (запуск из папки проекта) просим через PowerShell.
    const exe = process.env.VSD_LAUNCHER;
    const own = !!exe && fs.existsSync(exe);
    const args = own ? ['--keep-awake'] : ['-NoProfile', '-NonInteractive', '-Command', STAY_AWAKE];
    let p;
    try {
      p = spawn(own ? exe : 'powershell.exe', args, {
        windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, VSD_PORT: String(this.port) },
        detached: own, // остальные помощники Windows закрывает вместе с сервером, а этот должен его пережить
      });
    } catch (e) {
      this.log('keep awake', e.message);
      return;
    }
    this.proc = p;
    p.stdin.on('error', () => { /* процесс уже завершился */ });
    p.on('error', (e) => this.log('keep awake', e.message));
    p.on('exit', (code) => {
      if (this.proc !== p) return; // закончился по нашей просьбе
      this.proc = null;
      this.log('keep awake helper ended by itself, code', code);
    });
  }
}

module.exports = { videosFolder, pickFolder, folderProblem, freeBytes, KeepAwake, FOLDER_DIALOG };
