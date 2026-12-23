'use strict';
// Запись изображения и звука с телефона в файл на компьютере с помощью FFmpeg.
//
// Два способа (выбирает телефон, о нём сообщает флаг FLAG_PC_VIDEO):
//  * 'video' — телефон сам сжимает видео аппаратным кодировщиком (H.264 или H.265, 720p или
//    Full HD) и присылает готовые кадры со временем съёмки. Они упаковываются в поток MPEG-TS
//    и записываются как есть, без пересжатия: качество — как у телефона, компьютер не нагружен.
//    Поворот кадра (вертикальная съёмка) записывается в файл пометкой — так же, как в видео,
//    снятых самим телефоном.
//  * 'jpeg' — старые версии приложения (до 0.6): кадры JPEG раскладываются по «слотам» ровно
//    30 кадров/с (пропуски заполняются повтором кадра) и сжимаются на компьютере в H.264.
// В обоих случаях звук (PCM) приходит с временем первого отсчёта по тем же часам телефона и
// ставится на общую шкалу времени: пропуски заполняются тишиной, перекрытия обрезаются.
// FFmpeg пишет во временный .mkv (такой файл не портится при сбое), после остановки он быстро
// перепаковывается в .mp4 без повторного сжатия. Если программа или компьютер выключились посреди
// записи, то же самое делает следующий запуск (recoverFile).

const { spawn, execFile, execFileSync } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { TsMuxer, splitAnnexB, NAL, TS_START } = require('./tsmux');

const FPS = 30;
const AUDIO_TOLERANCE_S = 0.03;   // меньше 30 мс расхождения не исправляем (дрожание сети)
const MAX_SILENCE_S = 120;        // защита от гигантских вставок тишины
const START_AUDIO_WAIT_MS = 1500; // столько ждём первый звук, прежде чем писать вместо него тишину…
const LATE_AUDIO_RATE = 48000;    // …с такой частотой: если микрофон и заработает позже, она у него почти наверняка такая
const MAX_EARLY_AUDIO = 1000;     // звук, пришедший раньше первого кадра, держим до его прихода (40 с — больше и телефон не хранит)
const AUDIO_LAG_S = 5;            // телефон шлёт звук раньше видео: отстал на столько — значит, его нет
const AUDIO_KEEP_S = 4;           // тишиной заполняем не до самого видео: опоздавший звук ещё встанет на место
const JUMP_MS = 1000;             // между соседними кадрами больше секунды — часть видео потеряна
const LOST_WARN_EVERY_MS = 30000;
const FFMPEG_STUCK_MS = 60000;    // FFmpeg дописывает файл, но столько времени ничего не движется — завис
const REMUX_STUCK_MS = 3 * 60000; // то же при сборке MP4…
const FASTSTART_STUCK_MS = 10 * 60000; // …и когда в конце переписывается весь файл (об этом FFmpeg не сообщает)
/** Оглавление в начало файла переносим только у небольших записей: на большой это долго, а пользы на компьютере нет. */
const FASTSTART_MAX_BYTES = 1e9;
const DISK_RESERVE_BYTES = 50e6;  // запас при сборке MP4
const NOTHING_BYTES = 64 * 1024;  // в прерванной записи меньше этого и видео не видно — сохранять нечего
const VIDEO_KEY = 1;
const VIDEO_CONFIG = 2;
const VIDEO_HEVC = 4;

const codecOf = (frameFlags) => ((frameFlags & VIDEO_HEVC) ? 'hevc' : 'h264');

/** Кодировщики видео (способ 'jpeg') в порядке предпочтения и их параметры. */
const VIDEO_ENCODERS = {
  libx264: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-g', '60'],
  h264_mf: ['-c:v', 'h264_mf', '-b:v', '8M', '-pix_fmt', 'nv12', '-g', '60'],
  mpeg4: ['-c:v', 'mpeg4', '-q:v', '3', '-pix_fmt', 'yuv420p'],
};

const FF_OPTS = { timeout: 10000, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 };
const FF_ENCODERS = ['-hide_banner', '-encoders'];
const FF_HELP = ['-hide_banner', '-h', 'long'];

/**
 * Параметры, с которыми запись лучше, но можно и без них. От версии к версии FFmpeg они меняются (в 9-й размер очереди
 * стал относиться только к выходному файлу), а из-за одного неподходящего он вообще не запускается. Поэтому спрашиваем
 * его самого: открываем с каждым параметром крошечное видео.
 */
const OPTIONAL = {
  rotation: ['-display_rotation:v:0', '90'],     // пометка поворота (появилась в версии 6)
  inputQueue: ['-thread_queue_size', '64'],      // очередь побольше для входящих данных
  longGaps: ['-dts_delta_threshold', '1000000'], // долгий пропуск в видео — не ошибка
};
const probeArgs = (option) => ['-hide_banner', '-loglevel', 'error', '-nostdin', ...option,
  '-f', 'lavfi', '-i', 'color=size=16x16:duration=0.04', '-f', 'null', '-'];

/** @param accepts какие из OPTIONAL подошли; null — проверить не удалось (в этом FFmpeg нет lavfi), судим по справке */
function describeFfmpeg(file, version, encoders, help, accepts) {
  const m = /ffmpeg version (\S+)/.exec(version);
  const has = (name) => new RegExp(`\\s${name}\\s`).test(encoders);
  const videoEncoder = ['libx264', 'h264_mf'].find(has) || 'mpeg4';
  return {
    ok: true, path: file, version: m ? m[1] : '?', videoEncoder, audioEncoder: has('aac') ? 'aac' : null,
    ...(accepts || { rotation: /^\s*-display_rotation\b/m.test(help), inputQueue: false, longGaps: /^\s*-dts_delta_threshold\b/m.test(help) }),
  };
}

function tryFfmpeg(file) {
  const ask = (args) => execFileSync(file, args, { ...FF_OPTS, stdio: ['ignore', 'pipe', 'ignore'] });
  const orEmpty = (args) => { try { return ask(args); } catch { return ''; } }; // старые сборки
  const works = (option) => { try { ask(probeArgs(option)); return true; } catch { return false; } };
  const version = ask(['-hide_banner', '-version']);
  const accepts = works([]) ? Object.fromEntries(Object.entries(OPTIONAL).map(([name, option]) => [name, works(option)])) : null;
  return describeFfmpeg(file, version, orEmpty(FF_ENCODERS), orEmpty(FF_HELP), accepts);
}

async function tryFfmpegAsync(file) {
  const ask = (args) => new Promise((resolve, reject) => {
    execFile(file, args, FF_OPTS, (err, out) => (err ? reject(err) : resolve(out)));
  });
  const works = (option) => ask(probeArgs(option)).then(() => true, () => false);
  const version = await ask(['-hide_banner', '-version']);
  const names = Object.keys(OPTIONAL);
  const [encoders, help, any, ...fits] = await Promise.all([
    ...[FF_ENCODERS, FF_HELP].map((args) => ask(args).catch(() => '')), works([]), ...names.map((name) => works(OPTIONAL[name])),
  ]);
  return describeFfmpeg(file, version, encoders, help, any ? Object.fromEntries(names.map((name, i) => [name, fits[i]])) : null);
}

/** Где искать FFmpeg: путь из настроек, PATH, типичные места установки (winget, choco, scoop, C:\ffmpeg). */
function ffmpegCandidates(configured) {
  const candidates = [];
  if (configured) candidates.push(configured);
  candidates.push('ffmpeg');
  const la = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  candidates.push(path.join(la, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'));
  try {
    const pkgs = path.join(la, 'Microsoft', 'WinGet', 'Packages');
    for (const d of fs.readdirSync(pkgs)) {
      if (!/ffmpeg/i.test(d)) continue;
      const base = path.join(pkgs, d);
      for (const sub of fs.readdirSync(base)) candidates.push(path.join(base, sub, 'bin', 'ffmpeg.exe'));
    }
  } catch { /* winget не используется */ }
  candidates.push(
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin', 'ffmpeg.exe'),
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin', 'ffmpeg.exe'),
    path.join(os.homedir(), 'scoop', 'shims', 'ffmpeg.exe'),
  );
  return candidates;
}

const noFfmpeg = (configured) => ({
  ok: false, path: '', version: '', videoEncoder: '', audioEncoder: null, rotation: false, inputQueue: false, longGaps: false,
  error: configured ? `FFmpeg не запускается по пути «${configured}».` : 'FFmpeg не найден.',
});

function findFfmpeg(configured) {
  for (const c of ffmpegCandidates(configured)) {
    try { return tryFfmpeg(c); } catch { /* следующий вариант */ }
  }
  return noFfmpeg(configured);
}

/** То же, не останавливая программу, пока FFmpeg отвечает (первый запуск бывает долгим — его проверяет антивирус). */
async function findFfmpegAsync(configured) {
  for (const c of ffmpegCandidates(configured)) {
    try { return await tryFfmpegAsync(c); } catch { /* следующий вариант */ }
  }
  return noFfmpeg(configured);
}

function rotationFilter(deg) {
  switch (((deg % 360) + 360) % 360) {
    case 90: return 'transpose=clock';
    case 180: return 'hflip,vflip';
    case 270: return 'transpose=cclock';
    default: return null;
  }
}

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

/** «45 с», «2 мин 5 с». */
function inWords(ms) {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 60 ? `${s} с` : `${Math.floor(s / 60)} мин${s % 60 ? ` ${s % 60} с` : ''}`;
}

/** Последние строки сообщений FFmpeg — в них обычно причина ошибки. */
const lastLines = (text) => text.trim().split('\n').slice(-2).join(' ').trim();

/**
 * Запускает FFmpeg с параметром -progress и ждёт конца. Общего срока нет (большой файл на медленном диске
 * пишется долго): завершаем, только если stuckMs ничего не меняется.
 * @return {code, stderr, bytes, seconds} bytes и seconds — сколько готово
 */
function run(file, args, { stuckMs = REMUX_STUCK_MS, onProgress } = {}) {
  return new Promise((resolve) => {
    const res = { code: -1, stderr: '', bytes: 0, seconds: 0 };
    let p;
    try {
      p = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { // испорченный или запрещённый файл программы: Node сообщает об этом исключением
      res.stderr = e.message;
      resolve(res);
      return;
    }
    let timer = null;
    const moving = () => { clearTimeout(timer); timer = setTimeout(() => { try { p.kill(); } catch { /* уже завершился */ } }, stuckMs); };
    moving();
    let tail = '';
    p.stdout.on('data', (d) => {
      const lines = (tail + d).split('\n');
      tail = lines.pop();
      let changed = false;
      for (const line of lines) {
        const m = /^(total_size|out_time_(?:us|ms))=(\d+)/.exec(line); // в старых версиях «ms» — тоже микросекунды
        if (!m) continue;
        const [key, v] = m[1] === 'total_size' ? ['bytes', Number(m[2])] : ['seconds', Number(m[2]) / 1e6];
        if (v > res[key]) { res[key] = v; changed = true; }
      }
      if (!changed) return;
      moving();
      if (onProgress) onProgress(res);
    });
    p.stderr.on('data', (d) => { res.stderr = (res.stderr + d).slice(-4000); });
    p.on('error', (e) => { clearTimeout(timer); res.stderr += e.message; resolve(res); });
    p.on('close', (code) => { clearTimeout(timer); res.code = code; resolve(res); });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fileSize(file) {
  try { return (await fs.promises.stat(file)).size; } catch { return 0; }
}

/** Действие с файлом, который ненадолго могли занять антивирус или синхронизация с облаком. @return получилось ли. */
async function patiently(action) {
  for (let i = 0; i < 20; i++) {
    try { await action(); return true; } catch (e) { if (e.code === 'ENOENT') return false; }
    await sleep(250);
  }
  return false;
}

/** Файл открыт другой программой (в него ещё пишут): Windows не даёт его переименовать, даже в то же имя. */
async function inUse(file) {
  try { await fs.promises.rename(file, file); return false; } catch { return true; }
}

/** Поворот для FFmpeg: он считает против часовой стрелки, телефон — по часовой. */
const counterClockwise = (deg) => (360 - (((deg % 360) + 360) % 360)) % 360;

/**
 * Камера Android отдаёт яркость в полном диапазоне и цвета BT.601, но в видео телефон этого не помечает.
 * Проигрыватели считают диапазон «телевизионным»: тёмное становится чёрным, светлое — белым. Ставим пометку.
 */
const COLOURS = 'video_full_range_flag=1:colour_primaries=5:transfer_characteristics=6:matrix_coefficients=5';

/**
 * Аргументы перепаковки .mkv -> .mp4 (без повторного сжатия).
 * variant: 'clean' — параметры кодека только в заголовке, 'keep' — оставить их и в потоке,
 * 'plain' — ничего не трогать (запасной вариант), 'bare' — и без всяких пометок (если не вышло и так).
 * job: { mkv, mp4, mode, codec, rotation, rotated, keepParams } — см. PcRecorder.job().
 */
function remuxArgs(ff, job, variant, out, faststart) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y'];
  const video = job.mode === 'video' && variant !== 'bare';
  // Поворот — пометкой в файле, как у видео с самого телефона. Обычно она уже есть в .mkv.
  const ccw = video && !job.rotated ? counterClockwise(job.rotation || 0) : 0;
  if (ccw && ff.rotation) args.push('-display_rotation:v:0', String(ccw));
  args.push('-i', job.mkv, '-map', '0', '-c', 'copy');
  if (ccw && !ff.rotation) args.push('-metadata:s:v:0', `rotate=${360 - ccw}`); // так понимают старые FFmpeg
  if (video) {
    const hevc = job.codec === 'hevc';
    const colours = `${hevc ? 'hevc' : 'h264'}_metadata=${COLOURS}`;
    if (variant === 'clean') {
      // Параметры кодека не менялись — они хранятся в заголовке файла, а разделители кадров
      // и повторы параметров внутри потока не нужны: так файл открывают самые строгие проигрыватели.
      args.push('-bsf:v', `filter_units=remove_types=${hevc ? '32|33|34|35' : '7|8|9'},${colours}`);
      if (hevc) args.push('-tag:v', 'hvc1');
    } else if (variant === 'keep') {
      args.push('-bsf:v', `filter_units=remove_types=${hevc ? '35' : '9'},${colours}`);
      if (hevc) args.push('-tag:v', 'hev1');
    } else if (hevc) {
      args.push('-tag:v', 'hev1');
    }
  }
  if (faststart && variant !== 'bare') args.push('-movflags', '+faststart');
  args.push('-f', 'mp4', out);
  return args;
}

/**
 * Собирает из записанного .mkv готовый .mp4. Пишем под именем «….mp4.part» и переименовываем в самом конце:
 * недописанный файл никогда не выглядит готовым. Не вышло или не хватает места — остаётся .mkv.
 * @return {file, seconds, note} note — что сказать человеку, если вместо MP4 получился MKV
 */
async function finishFile(ff, job, { log = () => {}, onProgress, freeBytes } = {}) {
  const part = `${job.mp4}.part`;
  const size = await fileSize(job.mkv);
  const free = freeBytes ? await freeBytes(path.dirname(job.mkv)) : null;
  let noRoom = free !== null && free < size + DISK_RESERVE_BYTES;
  const faststart = size < FASTSTART_MAX_BYTES;
  const variants = job.mode === 'video' ? [job.keepParams ? 'keep' : 'clean', 'plain', 'bare'] : ['plain', 'bare'];
  for (const variant of noRoom ? [] : variants) {
    const res = await run(ff.path, remuxArgs(ff, job, variant, part, faststart), {
      stuckMs: faststart ? FASTSTART_STUCK_MS : REMUX_STUCK_MS,
      onProgress: (r) => { if (onProgress && size) onProgress(Math.min(1, r.bytes / size)); },
    });
    if (res.code === 0 && await fileSize(part)) {
      if (!await patiently(() => fs.promises.rename(part, job.mp4))) break;
      await patiently(() => fs.promises.unlink(job.mkv)); // не удалился — это сделает следующий запуск
      return { file: job.mp4, seconds: res.seconds, note: '' };
    }
    log(`remux (${variant}) failed, code ${res.code}:`, res.stderr.trim());
    noRoom = /no space left/i.test(res.stderr);
    if (noRoom) break;
  }
  await patiently(() => fs.promises.unlink(part));
  const mkv = job.mp4.replace(/\.mp4$/, '.mkv');
  const renamed = await patiently(() => fs.promises.rename(job.mkv, mkv));
  return {
    file: renamed ? mkv : job.mkv,
    seconds: 0,
    note: noRoom
      ? 'На диске не хватает места, чтобы собрать MP4, — видео сохранено в формате MKV.'
      : 'Не удалось собрать MP4 — видео сохранено в формате MKV.',
  };
}

/** Сведения о файле, которые FFmpeg печатает при открытии; seconds: 0 — файл не открылся или пуст. */
async function describeFile(ff, file) {
  const { stderr } = await run(ff.path, ['-hide_banner', '-i', file]);
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const v = /Stream #\d+:\d+[^\n]*?: Video: (\w+)/.exec(stderr);
  return {
    codec: v ? v[1] : '',
    seconds: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
    encodedHere: /Lavc\S* (libx264|h264_mf|mpeg4)/.test(stderr), // сжато на этом компьютере из картинок
  };
}

/**
 * Запись, прерванная выключением программы или компьютера: собираем MP4 из того, что успело записаться.
 * @param job то же, что PcRecorder.job(); если сведений о записи не сохранилось — только { mkv }
 * @return {file, seconds, note} или null — восстанавливать нечего (файл занят, пуст или уже собран)
 */
async function recoverFile(ff, job, opts = {}) {
  const log = opts.log || (() => {});
  if (namesInUse.has(job.mkv.replace(/\.recording\.mkv$/, ''))) return null; // это уже новая запись, она идёт
  const size = await fileSize(job.mkv);
  if (!size) { await fs.promises.rm(job.mkv, { force: true }).catch(() => {}); return null; }
  if (await inUse(job.mkv)) { log('recovery: still in use', job.mkv); return null; }
  if (size < NOTHING_BYTES && !(await describeFile(ff, job.mkv)).codec) { // записалось только начало заголовка
    await patiently(() => fs.promises.unlink(job.mkv));
    return null;
  }
  let mp4 = job.mkv.replace(/\.recording\.mkv$/, '.mp4');
  if (await fileSize(mp4)) {
    // MP4 с этим именем уже есть. Целый и такой же по размеру — собран, просто не удалился .mkv;
    // не открывается — его не успели дописать, заменим; что-то другое — не трогаем, назовём свой иначе.
    const have = await describeFile(ff, mp4);
    if (have.seconds > 0 && await fileSize(mp4) > size * 0.9) {
      await patiently(() => fs.promises.unlink(job.mkv));
      return null;
    }
    if (have.seconds > 0) mp4 = `${freeName(path.dirname(mp4), path.basename(mp4, '.mp4'))}.mp4`;
  }
  let what = { ...job, mp4 };
  if (!job.mode) {
    const have = await describeFile(ff, job.mkv);
    what = { ...what, mode: have.encodedHere ? 'jpeg' : 'video', codec: have.codec, rotated: true, keepParams: true };
  }
  const res = await finishFile(ff, what, opts);
  if (res.file === mp4 && res.seconds < 0.2 && (await describeFile(ff, mp4)).seconds < 0.2) { // оборвалась, не успев начаться
    await fs.promises.rm(mp4, { force: true }).catch(() => {});
    return null;
  }
  return res;
}

const RECORDING_FILE = /^VSD_.*\.recording\.mkv$/;

/** Незаконченные записи в папке. */
async function unfinishedFiles(dir) {
  try {
    return (await fs.promises.readdir(dir)).filter((f) => RECORDING_FILE.test(f)).map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

const namesInUse = new Set(); // записи, которые ещё идут: их файла на диске пока может не быть

/** Путь без расширения, с которым ни одного файла записи ещё нет. */
function freeName(dir, base) {
  for (let n = 0; ; n++) {
    const file = path.join(dir, n ? `${base}_${n}` : base);
    if (namesInUse.has(file)) continue;
    if (!['.mp4', '.mkv', '.recording.mkv', '.mp4.part'].some((ext) => fs.existsSync(file + ext))) return file;
  }
}

/**
 * Одна запись. События: 'stats' ({seconds, fps, frames, ...}), 'warning' (text),
 * 'file' (job) — начат файл (или изменились сведения о нём, нужные для восстановления после сбоя),
 * 'progress' (0..1) — сборка MP4 после остановки, 'failed' (text) — FFmpeg неожиданно завершился.
 */
class PcRecorder extends EventEmitter {
  /**
   * @param mode 'video' — готовое сжатое видео с телефона, 'jpeg' — кадры JPEG (старые версии).
   * @param freeBytes функция (папка) -> сколько на диске свободно (null — неизвестно)
   */
  constructor({ ff, dir, withAudio, log, mode, freeBytes }) {
    super();
    this.ff = ff;
    this.dir = dir;
    this.mode = mode === 'video' ? 'video' : 'jpeg';
    this.withAudio = !!withAudio && !!ff.audioEncoder;
    this.log = log || (() => {});
    this.freeBytes = freeBytes;
    this.name = freeName(dir, `VSD_${stamp(new Date())}`);
    namesInUse.add(this.name);
    this.tmpPath = `${this.name}.recording.mkv`;
    this.finalPath = `${this.name}.mp4`;
    this.fileBytes = 0;

    this.state = 'waiting'; // waiting -> spawning -> running -> stopping -> done
    this.t0 = null;          // время съёмки первого кадра, мс (часы телефона)
    this.rotation = 0;
    this.rotationWarned = false;
    this.frames = 0;
    this.dropped = 0;
    this.recentCaptures = []; // время съёмки кадров за последние ~2 с — для подсчёта частоты
    this.lastFrameAt = 0;    // когда записан последний кадр (performance.now())
    // Пропуски видео, мс: сеть не успевала (телефон выбрасывал старое) и не было связи.
    this.lostMs = 0;
    this.gapMs = 0;
    this.afterBreak = false; // связь только что восстановилась: пропуск, если он будет, — из-за обрыва
    this.lostWarnedAt = -Infinity;
    // Способ 'jpeg'.
    this.lastSlot = -1;
    this.lastJpeg = null;
    this.duplicated = 0;
    // Способ 'video'.
    this.codec = '';         // h264 | hevc
    this.width = 0;
    this.height = 0;
    this.t0Us = 0;
    this.lastMs = -1;        // время последнего записанного кадра от начала, мс
    this.lastRxUs = -1;      // время последнего полученного кадра, мкс: с этого места телефон продолжит после обрыва
    this.haveUntilUs = -1;   // после обрыва телефон может прислать и то, что уже есть, — до этого времени пропускаем
    this.paramSet = new Map(); // параметры кодека (VPS/SPS/PPS) по типу NAL-блока
    this.paramsCodec = '';
    this.paramsChanged = false;
    this.needKey = true;     // начинать (и продолжать после обрыва связи) можно только с ключевого кадра
    this.ts = null;
    // Звук.
    this.audioRate = 0;
    this.samplesWritten = 0;
    this.heardUntil = 0;     // до какого места записи есть настоящий звук, с (дальше — тишина, которой мы его заменили)
    this.silentVideoMs = 0;  // сколько видео пришло после последнего куска звука
    this.audioLost = false;  // звук перестал приходить
    this.muteMs = 0;         // сколько всего записано без звука
    this.earlyAudio = [];
    this.pendingVideo = [];
    this.pendingAudio = [];
    this.proc = null;
    this.audioServer = null;
    this.audioSock = null;
    this.stderr = '';
    this.startTimer = null;
    this.statsTimer = setInterval(async () => {
      this.fileBytes = await fileSize(this.tmpPath);
      this.emit('stats', this.stats());
    }, 1000);
  }

  /** Всё, что нужно, чтобы собрать MP4, в том числе после аварийного завершения программы. */
  job() {
    return {
      mkv: this.tmpPath, mp4: this.finalPath, mode: this.mode, codec: this.codec,
      rotation: this.rotation, rotated: this.ff.rotation, keepParams: this.paramsChanged,
    };
  }

  _seconds() {
    return this.mode === 'video' ? Math.max(0, this.lastMs / 1000) : Math.max(0, (this.lastSlot + 1) / FPS);
  }

  stats() {
    const rc = this.recentCaptures;
    const span = rc.length > 1 ? rc[rc.length - 1] - rc[0] : 0;
    return {
      seconds: this._seconds(),
      fps: span > 500 ? Math.round((rc.length - 1) * 1000 / span) : null,
      frames: this.frames,
      duplicated: this.duplicated,
      dropped: this.dropped,
      audio: this.withAudio && this.audioRate > 0 && !this.audioLost,
      backlogMb: Math.round(this._backlog() / 1e6),
      mode: this.mode,
      codec: this.codec,
      width: this.width,
      height: this.height,
      megabytes: Math.round(this.fileBytes / 1e6),
      lostSeconds: Math.round((this.lostMs + this.gapMs) / 1000),
    };
  }

  /** Сколько байт FFmpeg ещё не забрал. */
  _backlog() {
    const queue = (s) => (s ? s.writableLength : 0);
    return queue(this.proc && this.proc.stdin) + queue(this.audioSock);
  }

  /** Полный набор параметров кодека, по порядку (VPS, SPS, PPS), или null. */
  _params(codec) {
    if (this.paramsCodec !== codec) return null;
    const need = codec === 'hevc' ? [32, 33, 34] : [7, 8];
    return need.every((t) => this.paramSet.has(t)) ? need.map((t) => this.paramSet.get(t)) : null;
  }

  _live() {
    return this.state === 'waiting' || this.state === 'spawning' || this.state === 'running';
  }

  /** Первый кадр: от него отсчитывается время; запускаем FFmpeg (или ждём первый звук). */
  _begin(t0Ms, rotation) {
    this.t0 = t0Ms;
    this.rotation = rotation;
    if (!this.withAudio) this._startSpawn();
    else this.startTimer = setTimeout(() => this._startSpawn(), START_AUDIO_WAIT_MS);
    const early = this.earlyAudio;
    this.earlyAudio = [];
    for (const a of early) this.addAudio(a);
  }

  _checkRotation(rotation) {
    if (rotation !== this.rotation && !this.rotationWarned) {
      this.rotationWarned = true;
      this.emit('warning', 'Ориентация телефона изменилась во время записи на компьютер — эта часть видео будет повёрнута. Для новой ориентации остановите запись и начните заново.');
    }
  }

  /** Между соседними кадрами большой пропуск: запоминаем, сколько видео потеряно, и предупреждаем. */
  _noteJump(ms) {
    this.recentCaptures = []; // частоту кадров считаем заново
    if (this.afterBreak) { this.gapMs += ms; return; }
    this.lostMs += ms;
    const now = performance.now();
    if (now - this.lostWarnedAt < LOST_WARN_EVERY_MS) return;
    this.lostWarnedAt = now;
    this.emit('warning', `В видео с телефона пропуск: ${inWords(this.lostMs)}. Обычно это слабый Wi‑Fi — поднесите телефон ближе к роутеру или выберите 720p.`);
  }

  _noteCapture(ms) {
    this.lastFrameAt = performance.now();
    this.recentCaptures.push(ms);
    while (this.recentCaptures.length > 2 && ms - this.recentCaptures[0] > 2000) this.recentCaptures.shift();
  }

  /** Способ 'jpeg': кадр JPEG со временем съёмки. */
  addFrame({ jpeg, rotation, captureMs }) {
    if (this.mode !== 'jpeg' || !this._live()) return;
    if (this.t0 === null) this._begin(captureMs, rotation);
    this._checkRotation(rotation);
    const slot = Math.round((captureMs - this.t0) * FPS / 1000);
    if (slot <= this.lastSlot) { this.dropped++; return; }
    const step = (slot - this.lastSlot) * 1000 / FPS;
    if (this.lastJpeg && step > JUMP_MS) this._noteJump(step);
    this.afterBreak = false;
    if (this.lastJpeg) {
      for (let s = this.lastSlot + 1; s < slot; s++) { this._videoOut(this.lastJpeg); this.duplicated++; }
    }
    this._videoOut(jpeg);
    this.frames++;
    this._noteCapture(captureMs);
    this.lastSlot = slot;
    this.lastJpeg = jpeg;
    this._fillSilence(step);
  }

  /** Этот кадр в текущий файл не вклеить: другое сжатие, размер или поворот (приложение на телефоне перезапустили). */
  startsNewFile({ rotation, frameFlags, width, height }) {
    if (this.mode !== 'video' || !this.codec) return false;
    if (codecOf(frameFlags) !== this.codec) return true;
    if (!(frameFlags & (VIDEO_KEY | VIDEO_CONFIG)) || !width || !height) return false;
    return width !== this.width || height !== this.height || rotation !== this.rotation;
  }

  /** Способ 'video': сжатый кадр или параметры кодека (Annex-B) со временем съёмки. */
  addVideo({ rotation, ptsUs, frameFlags, width, height, data }) {
    if (this.mode !== 'video' || !this._live()) return;
    const codec = codecOf(frameFlags);
    if (this.codec && codec !== this.codec) return; // для него нужен новый файл (startsNewFile)
    const nal = NAL[codec];
    if (this.paramsCodec !== codec) { this.paramSet.clear(); this.paramsCodec = codec; }
    const frame = [];
    let key = (frameFlags & VIDEO_KEY) !== 0;
    for (const n of splitAnnexB(data)) {
      const t = nal.type(n[0]);
      if (nal.isParam(t)) {
        const old = this.paramSet.get(t);
        // Параметры поменялись уже во время записи — их придётся оставить внутри потока.
        if (old && !old.equals(n) && this.t0 !== null && !this.paramsChanged) {
          this.paramsChanged = true;
          if (this.proc) this.emit('file', this.job());
        }
        this.paramSet.set(t, Buffer.from(n));
      } else if (!nal.isAud(t)) {
        if (nal.isKey(t)) key = true;
        frame.push(n);
      }
    }
    if (!frame.length || ptsUs <= this.haveUntilUs) return;
    const params = this._params(codec);
    if (this.needKey) {
      // Кадры до первого ключевого (или после обрыва связи) не раскодировать — пропускаем.
      if (!key || !params) { this.dropped++; return; }
      this.needKey = false;
    }
    if (this.t0 === null) {
      this.codec = codec;
      this.t0Us = ptsUs;
      this.width = width;
      this.height = height;
      this.ts = new TsMuxer(codec);
      this._begin(ptsUs / 1000, rotation);
    }
    this.lastRxUs = ptsUs;
    let ms = (ptsUs - this.t0Us) / 1000;
    if (ms <= this.lastMs) ms = this.lastMs + 1; // время кадров только растёт
    const step = this.lastMs < 0 ? 0 : ms - this.lastMs;
    if (step > JUMP_MS) this._noteJump(step);
    this.afterBreak = false;
    this.lastMs = ms;
    // Параметры кодека — перед каждым ключевым кадром: так файл раскодируется с любого места.
    const au = key && params ? [...params, ...frame] : frame;
    const packet = this.ts.frame(TS_START + Math.round(ms * 90), key, au);
    this._videoOut(packet);
    this.frames++;
    this._noteCapture(ms);
    this._fillSilence(step);
  }

  /** Связь с телефоном прервалась: продолжать видео можно только с ключевого кадра. */
  markGap() {
    if (this.mode === 'video') this.needKey = true;
    this.afterBreak = true;
  }

  /**
   * Связь прервалась, но телефон продолжал снимать и дошлёт пропущенное.
   * @return время последнего кадра, который уже есть, мкс (-1 — ни одного)
   */
  resumePoint() {
    this.haveUntilUs = this.lastRxUs;
    this.afterBreak = true;
    return this.lastRxUs;
  }

  addAudio(a) {
    const { rate, captureUs, pcm } = a;
    if (!this.withAudio || !this._live()) return;
    if (this.t0 === null) {
      // Звук пришёл раньше первого кадра (по сети его отправляют в первую очередь) — придержим.
      this.earlyAudio.push(a);
      if (this.earlyAudio.length > MAX_EARLY_AUDIO) this.earlyAudio.shift();
      return;
    }
    if (!this.audioRate) {
      this.audioRate = rate;
      if (this.state === 'waiting') { clearTimeout(this.startTimer); this._startSpawn(); }
    }
    if (rate !== this.audioRate || pcm.length < 2) return;
    const pos = Math.round((captureUs - this.t0 * 1000) * rate / 1e6);
    let data = pcm.subarray(0, pcm.length & ~1);
    const n = data.length >> 1;
    const tol = Math.round(rate * AUDIO_TOLERANCE_S);
    if (pos + n <= this.samplesWritten) return; // целиком уже в прошлом
    this.silentVideoMs = 0;
    if (this.audioLost) { // звук вернулся
      this.audioLost = false;
      this.muteMs += (Math.max(pos, this.samplesWritten) / rate - this.heardUntil) * 1000;
    }
    this.heardUntil = (pos + n) / rate;
    if (pos < this.samplesWritten - tol) {
      data = data.subarray((this.samplesWritten - pos) * 2); // перекрытие — обрезаем начало
    } else if (pos > this.samplesWritten + tol) {
      this._silence(pos - this.samplesWritten);
    }
    this._audioOut(data);
    this.samplesWritten += data.length >> 1;
  }

  /** Тишина на n отсчётов, кусками по секунде. */
  _silence(n) {
    let left = Math.min(Math.round(n), this.audioRate * MAX_SILENCE_S);
    while (left > 0) {
      const part = Math.min(left, this.audioRate);
      this._audioOut(Buffer.alloc(part * 2));
      this.samplesWritten += part;
      left -= part;
    }
  }

  /**
   * Звук кончился (микрофон на телефоне занят или отключился), а видео идёт. FFmpeg ждал бы звук и перестал
   * записывать файл — вместо звука даём ему тишину. step — сколько видео прибавил последний кадр, мс.
   */
  _fillSilence(step) {
    if (!this.withAudio || !this.audioRate) return;
    if (step < JUMP_MS) this.silentVideoMs += step;
    // Смотрим и на время: после обрыва связи телефон сначала досылает весь звук и только потом видео.
    if (!this.audioLost && this.silentVideoMs > AUDIO_LAG_S * 1000 && this._seconds() - this.heardUntil > AUDIO_LAG_S) {
      this.audioLost = true;
      this.emit('warning', 'Звук с телефона перестал приходить — запись идёт без звука. Возможно, микрофон занят другим приложением на телефоне.');
    }
    const lag = this._seconds() - this.samplesWritten / this.audioRate;
    if (lag > AUDIO_LAG_S) this._silence((lag - AUDIO_KEEP_S) * this.audioRate);
  }

  _videoOut(buf) {
    if (this.state === 'running' && this.proc) this.proc.stdin.write(buf);
    else this.pendingVideo.push(buf);
  }

  _audioOut(buf) {
    if (this.audioSock && !this.audioSock.destroyed) this.audioSock.write(buf);
    else this.pendingAudio.push(buf);
  }

  _startSpawn() {
    if (this.spawnPromise) return;
    this.spawnPromise = this._spawn().catch((e) => {
      this.state = 'failed';
      this.stderr += String(e && e.message);
      this.emit('failed', `Не удалось запустить FFmpeg: ${e && e.message}`);
    });
  }

  async _spawn() {
    if (this.state !== 'waiting') return;
    this.state = 'spawning';
    if (this.withAudio && !this.audioRate) {
      // Микрофон на телефоне занят или ещё не включился. Он может заработать и посреди записи, а добавить
      // звуковую дорожку потом нельзя — заводим её сразу, пока с тишиной.
      this.audioRate = LATE_AUDIO_RATE;
      this.audioLost = true;
      this.emit('warning', 'Звук с телефона не пришёл — запись на компьютер пока идёт без звука.');
    }

    let audioPort = 0;
    if (this.withAudio) {
      this.audioServer = net.createServer((sock) => {
        if (this.audioSock) { sock.destroy(); return; }
        this.audioSock = sock;
        sock.on('error', () => {});
        for (const b of this.pendingAudio) sock.write(b);
        this.pendingAudio = [];
        if (this.state === 'stopping') sock.end();
      });
      await new Promise((resolve, reject) => {
        this.audioServer.once('error', reject);
        this.audioServer.listen(0, '127.0.0.1', resolve);
      });
      audioPort = this.audioServer.address().port;
    }

    const queue = (n) => (this.ff.inputQueue ? ['-thread_queue_size', String(n)] : []);
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...queue(1024)];
    if (this.mode === 'video') {
      // Поворот отмечаем сразу в записываемом файле: он пригодится, если до сборки MP4 дело не дойдёт.
      const ccw = counterClockwise(this.rotation);
      if (ccw && this.ff.rotation) args.push('-display_rotation:v:0', String(ccw));
      // Время кадров всегда верное, даже если был долгий пропуск. Обычно FFmpeg считает скачок больше 10 с
      // ошибкой и «исправляет» его — и дальше видео до конца записи расходилось бы со звуком.
      if (this.ff.longGaps) args.push(...OPTIONAL.longGaps);
      args.push('-probesize', '2M', '-analyzeduration', '1M', '-f', 'mpegts', '-i', 'pipe:0');
    } else {
      args.push('-probesize', '10M', '-analyzeduration', '1M', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', 'pipe:0');
    }
    if (this.withAudio) {
      args.push(...queue(4096), '-f', 's16le', '-ar', String(this.audioRate), '-ac', '1',
        '-i', `tcp://127.0.0.1:${audioPort}`);
    }
    args.push('-map', '0:v:0');
    if (this.withAudio) args.push('-map', '1:a:0');
    if (this.mode === 'video') {
      args.push('-c:v', 'copy'); // без пересжатия: видео уже сжато телефоном
    } else {
      const vf = rotationFilter(this.rotation);
      if (vf) args.push('-vf', vf);
      args.push(...(VIDEO_ENCODERS[this.ff.videoEncoder] || VIDEO_ENCODERS.mpeg4));
    }
    if (this.withAudio) args.push('-c:a', this.ff.audioEncoder, '-b:a', '160k');
    // На диск видео попадает порциями; обычная — 5 с, а с секундной при внезапном выключении теряется меньше.
    args.push('-f', 'matroska', '-cluster_time_limit', '1000', this.tmpPath);

    this.log('ffmpeg', args.join(' '));
    const p = spawn(this.ff.path, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    this.proc = p;
    p.stdin.on('error', () => { /* FFmpeg завершился — обработаем в 'exit' */ });
    p.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    this.exited = new Promise((resolve) => {
      p.on('error', (e) => { this.stderr += e.message; resolve(-1); });
      p.on('exit', (code) => resolve(code));
    });
    this.exited.then((code) => {
      if (this.state === 'running' || this.state === 'spawning') {
        this.state = 'failed';
        this.log(`ffmpeg ended by itself, code ${code}:`, this.stderr.trim());
        this.emit('failed', /no space left/i.test(this.stderr)
          ? 'На диске закончилось место.'
          : 'Неожиданно завершился FFmpeg — программа, которая записывает файл.');
      }
    });
    this.state = 'running';
    this.emit('file', this.job());
    for (const j of this.pendingVideo) p.stdin.write(j);
    this.pendingVideo = [];
  }

  /** Ждёт, пока FFmpeg допишет файл. На медленном диске это может быть долго — прерываем, только если он завис. */
  async _drained(p) {
    let seen = '';
    let movedAt = performance.now();
    const timer = setInterval(async () => {
      const now = `${this._backlog()} ${await fileSize(this.tmpPath)}`;
      if (now !== seen) { seen = now; movedAt = performance.now(); return; }
      if (performance.now() - movedAt < FFMPEG_STUCK_MS) return;
      this.log('ffmpeg does not finish, killing it');
      try { p.kill(); } catch { /* уже завершился */ }
    }, 1000);
    const code = await this.exited;
    clearInterval(timer);
    return code;
  }

  /** Чего не хватает в записи — для итогового сообщения. */
  _losses() {
    const list = [];
    if (this.lostMs) list.push(`Часть видео с телефона не пришла: пропущено ${inWords(this.lostMs)}. Обычно это слабый Wi‑Fi.`);
    if (this.gapMs) list.push(`Из-за обрыва связи пропущено ${inWords(this.gapMs)}.`);
    if (this.muteMs) {
      list.push(this.heardUntil ? `Звук с телефона пропадал: без звука ${inWords(this.muteMs)}.`
        : 'Звук с телефона так и не пришёл — видео сохранено без звука.');
    }
    return list;
  }

  /** Останавливает запись и сохраняет файл. @return {ok, file, durationSec, warning?, error?} */
  async stop() {
    if (this.state === 'stopping' || this.state === 'done') return { ok: false, error: 'Запись уже остановлена.' };
    try {
      return await this._stop();
    } finally {
      clearInterval(this.statsTimer);
      namesInUse.delete(this.name);
    }
  }

  async _stop() {
    clearTimeout(this.startTimer);
    if (this.state === 'waiting') {
      if (this.t0 === null) {
        this.state = 'done';
        return { ok: false, error: 'С телефона не пришло ни одного кадра — файл не создан.' };
      }
      this._startSpawn(); // кадры есть, FFmpeg ждал звук — запускаем сейчас, чтобы не потерять их
    }
    if (this.spawnPromise) await this.spawnPromise; // ещё запускается
    clearInterval(this.statsTimer);
    const prev = this.state; // running или failed
    if (this.audioLost) {
      this.muteMs += (this._seconds() - this.heardUntil) * 1000;
      this._silence((this._seconds() - this.samplesWritten / this.audioRate) * this.audioRate);
    }
    this.state = 'stopping';
    const durationSec = Math.round(this._seconds());
    const p = this.proc;
    if (!p) {
      this.state = 'done';
      if (this.audioServer) this.audioServer.close();
      return { ok: false, error: `FFmpeg не запустился. ${this.stderr.trim()}`.trim() };
    }
    try { p.stdin.end(); } catch { /* уже закрыт */ }
    if (this.audioSock) this.audioSock.end();
    const code = await this._drained(p);
    if (this.audioServer) this.audioServer.close();
    this.state = 'done';

    if (!await fileSize(this.tmpPath)) {
      const there = await fs.promises.access(this.dir).then(() => true, () => false);
      const error = there ? `Файл не записан. ${prev === 'failed' || code ? lastLines(this.stderr) : ''}`.trim()
        : `Папка «${this.dir}» больше недоступна — возможно, диск отключили. Подключите его и запустите программу снова: она соберёт видео из того, что успело записаться.`;
      return { ok: false, error };
    }
    const res = await finishFile(this.ff, this.job(), {
      log: this.log, freeBytes: this.freeBytes, onProgress: (part) => this.emit('progress', part),
    });
    const notes = [prev === 'failed' ? 'Сохранено то, что успело записаться.' : '', res.note, ...this._losses()];
    return { ok: true, file: res.file, durationSec, warning: notes.filter(Boolean).join(' ') };
  }
}

module.exports = {
  PcRecorder, findFfmpeg, findFfmpegAsync, recoverFile, unfinishedFiles, remuxArgs, rotationFilter, inWords, FPS,
};
