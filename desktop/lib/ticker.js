'use strict';
// Бегущая строка в готовое видео.
// Окно рисует картинку текста тем же шрифтом и оформлением, что и телефон, а FFmpeg везёт её
// справа налево поверх видео (и, если нужно, кладёт под неё полупрозрачную полосу).
// Видео перекодируется (H.264, а если исходник в H.265 и есть libx265 — H.265), звук копируется.
// Результат — новый файл рядом с исходным; исходный не меняется.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');

const fsp = fs.promises;
const VIDEO_EXT = ['.mp4', '.mov', '.m4v', '.mkv', '.ts', '.mts', '.webm', '.avi', '.3gp'];
/** Звук, который можно положить в MP4 без перекодирования. */
const MP4_AUDIO = new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac', 'opus', 'flac']);
const SUFFIX = 'бегущая строка';

function runCapture(file, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ err, stdout: stdout || '', stderr: stderr || '' }));
  });
}

function ffprobePath(ffmpegPath) {
  if (!ffmpegPath || ffmpegPath === 'ffmpeg') return 'ffprobe';
  const dir = path.dirname(ffmpegPath);
  const exe = path.join(dir, path.basename(ffmpegPath).replace(/ffmpeg/i, 'ffprobe'));
  return fs.existsSync(exe) ? exe : null;
}

/**
 * Сведения о видео: длительность, размер кадра так, как его видно при просмотре (с учётом поворота),
 * кодеки видео и звука.
 */
async function probe(ffmpegPath, file) {
  const info = { file, name: path.basename(file), duration: 0, width: 0, height: 0, codec: '', audio: null, rotation: 0 };
  const fp = ffprobePath(ffmpegPath);
  if (fp) {
    const r = await runCapture(fp, ['-v', 'error', '-show_entries',
      'format=duration:stream=codec_type,codec_name,width,height:stream_tags=rotate:stream_side_data=rotation',
      '-of', 'json', file], 30000);
    try {
      const j = JSON.parse(r.stdout);
      const v = (j.streams || []).find((s) => s.codec_type === 'video');
      const a = (j.streams || []).find((s) => s.codec_type === 'audio');
      if (v) {
        info.codec = v.codec_name || '';
        info.width = v.width || 0;
        info.height = v.height || 0;
        const sd = (v.side_data_list || []).find((d) => d.rotation != null);
        info.rotation = sd ? Number(sd.rotation) : Number((v.tags && v.tags.rotate) || 0);
      }
      if (a) info.audio = a.codec_name || 'unknown';
      info.duration = Number(j.format && j.format.duration) || 0;
    } catch { /* разберём вывод ffmpeg ниже */ }
  }
  if (!info.width || !info.duration) {
    // Запасной путь: сведения, которые ffmpeg печатает о входном файле.
    const r = await runCapture(ffmpegPath, ['-hide_banner', '-i', file], 30000);
    const t = r.stderr;
    const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(t);
    if (d) info.duration = Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]);
    const v = /Stream #\d+:\d+[^\n]*?: Video: (\w+)[^\n]*?, (\d{2,5})x(\d{2,5})/.exec(t);
    if (v) { info.codec = v[1]; info.width = Number(v[2]); info.height = Number(v[3]); }
    const a = /Stream #\d+:\d+[^\n]*?: Audio: (\w+)/.exec(t);
    if (a) info.audio = a[1];
    const rot = /displaymatrix: rotation of (-?[\d.]+) degrees/.exec(t);
    if (rot) info.rotation = Number(rot[1]);
  }
  if (!info.width || !info.height) throw new Error('В файле не найдено видео (или FFmpeg не может его прочитать).');
  if (!(info.duration > 0)) throw new Error('Не удалось узнать длительность видео.');
  // Повёрнутое на 90° видео при обработке FFmpeg сам поворачивает — размеры меняются местами.
  if (Math.abs(Math.round(info.rotation)) % 180 === 90) [info.width, info.height] = [info.height, info.width];
  return info;
}

let encodersCache = null;
async function encoders(ffmpegPath) {
  if (encodersCache && encodersCache.path === ffmpegPath) return encodersCache.list;
  const r = await runCapture(ffmpegPath, ['-hide_banner', '-encoders'], 15000);
  // Неудачный ответ не запоминаем: иначе до перезапуска все видео сжимались бы старым кодеком MPEG-4.
  if (r.err || !r.stdout.includes('Encoders:')) throw new Error('FFmpeg не ответил. Попробуйте ещё раз.');
  encodersCache = { path: ffmpegPath, list: r.stdout };
  return r.stdout;
}

/**
 * Можно ли создавать файлы в папке. Права папки Windows показывает только настоящая попытка
 * (fs.access их не проверяет), поэтому создаём и сразу удаляем пустой файл.
 */
async function canWrite(dir) {
  const probe = path.join(dir, `vsd-${process.pid}-${Date.now()}.tmp`);
  try {
    await (await fsp.open(probe, 'wx')).close();
  } catch {
    return false;
  }
  for (let i = 0; i < 3; i++) {
    try { await fsp.unlink(probe); return true; } catch { /* новый файл мог на миг открыть антивирус */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false; // создать файл можно, а удалить нельзя — готовое видео там не переименовать
}

/**
 * Действие с файлом, который ненадолго могли занять антивирус или синхронизация с облаком: повторяем его около 5 с,
 * пока оно ещё нужно. @return null — получилось, иначе ошибка
 */
async function patiently(action, needed = () => true) {
  for (let i = 0; ; i++) {
    let error;
    try { await action(); return null; } catch (e) { error = e; }
    await new Promise((r) => setTimeout(r, 250));
    if (i === 20 || !needed()) return error;
  }
}

/**
 * Свободное имя «<имя> (бегущая строка).mp4», «… (бегущая строка 2).mp4» и т. д. — рядом с исходным файлом,
 * а если туда записывать нельзя — в папке fallbackDir.
 */
async function outputPath(src, ext, fallbackDir) {
  let dir = path.dirname(src);
  if (!await canWrite(dir)) {
    dir = fallbackDir;
    await fsp.mkdir(dir, { recursive: true }).catch(() => {});
    if (!await canWrite(dir)) throw new Error(`Некуда сохранить результат: нельзя записывать ни в папку видео, ни в папку «${dir}».`);
  }
  const taken = (p) => fsp.access(p).then(() => true, () => false);
  const base = path.basename(src, path.extname(src));
  for (let i = 1; i < 1000; i++) {
    const p = path.join(dir, `${base} (${SUFFIX}${i > 1 ? ' ' + i : ''})${ext}`);
    if (!await taken(p) && !await taken(p + '.part')) return p;
  }
  return path.join(dir, `${base} (${SUFFIX} ${Date.now()})${ext}`);
}

const num = (v) => (Math.round(v * 1000) / 1000).toFixed(3);

/**
 * Когда строка начинает въезжать (T0), сколько идёт показ и когда видна каждая копия.
 * layout: speed (пикс/с), spacing (шаг копий), stripW, frameW. when: start | middle | end | at.
 */
function timing(layout, passes, duration, when, at) {
  const { speed, spacing, stripW, frameW } = layout;
  const show = (frameW + (passes - 1) * spacing + stripW) / speed;
  let t0;
  switch (when) {
    case 'start': t0 = 0; break;
    case 'end': t0 = Math.max(0, duration - show - 0.3); break;
    case 'at': t0 = Math.min(Math.max(0, Number(at) || 0), Math.max(0, duration - 0.5)); break;
    default: t0 = Math.max(0, (duration - show) / 2);
  }
  const copies = [];
  for (let k = 0; k < passes; k++) {
    copies.push({ shift: k * spacing, from: t0 + (k * spacing) / speed, to: t0 + (frameW + k * spacing + stripW) / speed });
  }
  return { t0, show, end: t0 + show, copies, fits: t0 + show <= duration + 0.05 };
}

/** Граф фильтров: полоса (drawbox) и копии текста (overlay), каждая включается только пока видна. */
function filterGraph(layout, tm) {
  const parts = [];
  let cur = '0:v';
  if (layout.band) {
    const a = Math.min(1, Math.max(0, layout.bandAlpha));
    parts.push(`[${cur}]drawbox=x=0:y=${Math.round(layout.bandTop)}:w=iw:h=${Math.round(layout.bandH)}` +
      `:color=0x${layout.bandColor.replace('#', '')}@${num(a)}:t=fill:enable='between(t,${num(tm.t0)},${num(tm.end)})'[band]`);
    cur = 'band';
  }
  const n = tm.copies.length;
  const labels = tm.copies.map((_, k) => `s${k}`);
  parts.push(`[1:v]format=rgba${n > 1 ? `,split=${n}` : ''}${labels.map((l) => `[${l}]`).join('')}`);
  tm.copies.forEach((c, k) => {
    const out = k === n - 1 ? 'mv' : `o${k}`;
    parts.push(`[${cur}][${labels[k]}]overlay=x='W-(t-${num(tm.t0)})*${num(layout.speed)}+${num(c.shift)}'` +
      `:y=${Math.round(layout.textTop)}:enable='between(t,${num(c.from)},${num(c.to)})'[${out}]`);
    cur = out;
  });
  // Кодировщики принимают только чётный размер: у кадра 641×361 отрезаем лишний столбец и строку.
  parts.push(`[${cur}]crop=trunc(iw/2)*2:trunc(ih/2)*2:0:0,format=yuv420p[vout]`);
  return parts.join(';');
}

/** Почему FFmpeg не обработал видео (errTail — его последние сообщения, dir — папка результата). */
function failureText(errTail, code, dir) {
  if (/no space left/i.test(errTail)) return `Не хватает места на диске для нового видео (папка «${dir}»). Освободите место и попробуйте ещё раз.`;
  const last = errTail.trim().split(/\r?\n/).filter(Boolean).pop() || `код ${code}`;
  return `FFmpeg не смог обработать видео: ${last}`;
}

/**
 * Задание: добавить бегущую строку в файл. События: 'progress' (0…1), 'done' (путь результата),
 * 'error' (сообщение), 'cancelled'.
 */
class TickerJob extends EventEmitter {
  constructor({ ff, info, pngFile, layout, passes, when, at, fallbackDir, log }) {
    super();
    this.ff = ff;
    this.info = info;
    this.pngFile = pngFile;
    this.layout = layout;
    this.passes = passes;
    this.when = when;
    this.at = at;
    this.fallbackDir = fallbackDir;
    this.log = log || (() => {});
    this.proc = null;
    this.cancelled = false;
    this.timing = timing(layout, passes, info.duration, when, at);
  }

  /** Запустить обработку. Ошибка — готовое сообщение для пользователя. */
  async start() {
    const { info, ff } = this;
    const srcExt = path.extname(info.file).toLowerCase();
    const mkv = srcExt === '.mkv' || srcExt === '.webm';
    const ext = mkv ? '.mkv' : '.mp4';
    this.output = await outputPath(info.file, ext, this.fallbackDir);
    this.part = this.output + '.part';

    const enc = await encoders(ff.path);
    if (this.cancelled) { this.emit('cancelled'); return; } // отменили раньше, чем запустился FFmpeg
    const has = (name) => new RegExp(`\\s${name}\\s`).test(enc);
    const w = this.info.width, h = this.info.height;
    let video;
    if (info.codec === 'hevc' && has('libx265')) {
      video = ['-c:v', 'libx265', '-preset', 'fast', '-crf', '24', '-tag:v', 'hvc1', '-x265-params', 'log-level=error'];
    } else if (has('libx264')) {
      video = ['-c:v', 'libx264', '-preset', 'fast', '-crf', '20'];
    } else if (has('h264_mf')) {
      video = ['-c:v', 'h264_mf', '-b:v', `${Math.max(2, Math.round((w * h * 30 * 0.12) / 1e6))}M`];
    } else {
      video = ['-c:v', 'mpeg4', '-q:v', '3'];
    }
    let audio = [];
    if (info.audio) {
      audio = mkv || MP4_AUDIO.has(info.audio) ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'];
    }
    const args = ['-hide_banner', '-y', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1',
      '-i', info.file, '-i', this.pngFile,
      '-filter_complex', filterGraph(this.layout, this.timing),
      '-map', '[vout]', '-map', '0:a?', '-map_metadata', '0',
      ...video, ...audio,
      ...(mkv ? ['-f', 'matroska'] : ['-movflags', '+faststart', '-f', 'mp4']),
      this.part];
    this.log('ticker ffmpeg', JSON.stringify(args.slice(0, -1)));
    let p;
    try {
      p = spawn(ff.path, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      throw new Error(`Не удалось запустить FFmpeg: ${e.message}`);
    }
    this.proc = p;
    try { os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* не важно */ }
    let errTail = '';
    let buf = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (m) this.emit('progress', Math.min(1, Number(m[1]) / 1e6 / info.duration));
      }
    });
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (d) => { errTail = (errTail + d).slice(-4000); });
    p.on('error', (e) => { errTail += e.message; });
    p.on('close', (code) => {
      this.proc = null;
      this.finish(code, errTail);
    });
  }

  /** FFmpeg завершился: готовый файл назвать своим именем, недописанный или ненужный — убрать. */
  async finish(code, errTail) {
    let fault = '';
    if (!this.cancelled && code === 0) {
      const e = await patiently(() => fsp.rename(this.part, this.output), () => !this.cancelled);
      if (!e) { this.emit('done', this.output); return; }
      this.log('ticker rename failed', e.message);
      fault = `Видео обработано, но сохранить его не удалось (${e.code}). Возможно, файл занят другой программой, например антивирусом. Попробуйте ещё раз.`;
    } else if (!this.cancelled) {
      this.log('ticker ffmpeg failed', code, errTail);
      fault = failureText(errTail, code, path.dirname(this.output));
    }
    patiently(() => fsp.rm(this.part, { force: true }));
    if (this.cancelled) this.emit('cancelled'); else this.emit('error', fault);
  }

  cancel() {
    this.cancelled = true;
    if (this.proc) this.proc.kill();
  }
}

/** Размер картинки PNG (из заголовка); null — это не PNG. */
function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Выбор видео в стандартном окне Windows. @return путь или null (окно закрыли). */
function pickFile(initialDir) {
  if (process.env.VSD_TEST_PICK) return Promise.resolve(process.env.VSD_TEST_PICK);
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "$d = New-Object System.Windows.Forms.OpenFileDialog",
    "$d.Title = 'Видео, в которое добавить бегущую строку'",
    `$d.Filter = 'Видео|${VIDEO_EXT.map((e) => '*' + e).join(';')}|Все файлы|*.*'`,
    "if ($env:VSD_PICK_DIR -and (Test-Path -LiteralPath $env:VSD_PICK_DIR)) { $d.InitialDirectory = $env:VSD_PICK_DIR }",
    // Невидимое окно «поверх всех» как владелец — иначе выбор файла может открыться за окном монитора.
    "$o = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0 }",
    "$o.Show(); $o.Activate()",
    "if ($d.ShowDialog($o) -eq [System.Windows.Forms.DialogResult]::OK) { $d.FileName }",
    "$o.Close()",
  ].join('; ');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 30 * 60 * 1000, env: { ...process.env, VSD_PICK_DIR: initialDir || '' } },
      (err, out) => {
        const f = String(out || '').trim().split(/\r?\n/).pop();
        resolve(!err && f && path.isAbsolute(f) ? f : null);
      });
  });
}

const ANSWER_MS = 1000;
const SILENCE = Symbol('диск не ответил');
/** Диски и сетевые папки (корни путей), которые сейчас не отвечают. */
const silentDrives = new Set();

/**
 * Обратиться к диску, но ждать не дольше секунды: сетевой диск выключенного компьютера отвечает через десятки
 * секунд. Каждое такое обращение всё это время занимает один из четырёх потоков Node.js для файлов, поэтому,
 * пока диск молчит, новых к нему не делаем. onAwake вызывается, если диск всё-таки ответил позже (например,
 * внешний диск раскручивался после простоя). @return ответ или null (файла нет, диск не отвечает).
 */
async function askDisk(file, request, onAwake) {
  const root = path.parse(file).root.toLowerCase();
  if (silentDrives.has(root)) return null;
  let timer;
  const silence = new Promise((resolve) => { timer = setTimeout(resolve, ANSWER_MS, SILENCE); });
  const answer = request().catch(() => null);
  const res = await Promise.race([answer, silence]);
  clearTimeout(timer);
  if (res !== SILENCE) return res;
  silentDrives.add(root);
  answer.then((late) => { silentDrives.delete(root); if (late && onAwake) onAwake(); });
  return null;
}

/**
 * Видео для быстрого выбора, самые новые первыми: из папки записей и выбранные раньше (chosen).
 * Файлы, до которых сейчас не добраться, пропускаются. disk — чем читать диск (в тестах — подделка).
 */
async function recentVideos(dir, chosen, limit, onAwake, disk = fsp) {
  const files = new Map(); // путь без учёта регистра -> путь
  const add = (f) => { if (!files.has(f.toLowerCase())) files.set(f.toLowerCase(), f); };
  chosen.filter((f) => typeof f === 'string').forEach(add);
  for (const e of await askDisk(dir, () => disk.readdir(dir, { withFileTypes: true }), onAwake) || []) {
    // «….recording.mkv» — запись, которая ещё идёт или прервалась: такой файл не дописан.
    if (e.isFile() && VIDEO_EXT.includes(path.extname(e.name).toLowerCase()) && !/\.recording\.mkv$/i.test(e.name)) add(path.join(dir, e.name));
  }
  const found = [];
  for (const file of files.values()) {
    const st = await askDisk(file, () => disk.stat(file), onAwake);
    if (st) found.push({ file, mtime: st.mtimeMs });
  }
  return found.sort((a, b) => b.mtime - a.mtime).slice(0, limit).map((x) => x.file);
}

module.exports = { probe, timing, filterGraph, TickerJob, failureText, pngSize, pickFile, recentVideos, outputPath, VIDEO_EXT };
