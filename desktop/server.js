'use strict';
// Монитор камеры для Windows.
// Сервер на этом компьютере подключается к телефону (режим «Телефон — камера»),
// передаёт изображение в окно приложения по WebSocket и по команде записывает
// видео со звуком прямо на компьютер (через FFmpeg).
// Сервер слушает только 127.0.0.1: из сети к нему подключиться нельзя.
//
// Запуск:  node server.js [--port 8770] [--exit-when-idle] [--no-discovery]

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile, execFileSync } = require('node:child_process');
const { acceptUpgrade } = require('./lib/ws');
const phone = require('./lib/phone');
const { Discovery } = require('./lib/mdns');
const { PcRecorder, findFfmpeg } = require('./lib/recorder');
const ticker = require('./lib/ticker');

const { PhoneLink, PORT: PHONE_PORT } = phone;
const VERSION = '1.3.0';

function argValue(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const HTTP_PORT = Number(argValue('--port', process.env.VSD_PORT || 8770));
const EXIT_WHEN_IDLE = process.argv.includes('--exit-when-idle');
const DISCOVERY = !process.argv.includes('--no-discovery');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.VSD_DATA_DIR ||
  path.join(process.env.LOCALAPPDATA || os.homedir(), 'VideoStreamMonitor');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
// Последние настройки надписей с телефона: по ним бегущую строку можно добавить в готовое видео без телефона.
const OVERLAY_CACHE = path.join(DATA_DIR, 'overlay.json');
const OVERLAY_FONT_CACHE = path.join(DATA_DIR, 'overlay-font.bin');
const TICKER_PNG = path.join(DATA_DIR, 'ticker-strip.png');
const LOG_FILE = path.join(DATA_DIR, 'server.log');
let defaultRecordDir = process.env.VSD_RECORD_DIR || null;

/** Папка «Видео» пользователя (может быть перенесена, например, в OneDrive) + «Камера-Монитор». */
function defaultVideosDir() {
  if (defaultRecordDir) return defaultRecordDir;
  let videos = path.join(os.homedir(), 'Videos');
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetFolderPath('MyVideos')"],
    { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim();
    if (out && path.isAbsolute(out)) videos = out;
  } catch { /* остаётся стандартная папка */ }
  defaultRecordDir = path.join(videos, 'Камера-Монитор');
  return defaultRecordDir;
}

// Когда окно закрыто: через 5 с отпускаем телефон (чтобы мог подключиться планшет),
// а при запуске с ярлыка через 20 с завершаем сервер.
const RELEASE_PHONE_MS = 5000;
const EXIT_IDLE_MS = 20000;
// Связь с телефоном пропала во время записи на компьютер: ждём столько, потом сохраняем файл.
const PC_LOST_STOP_MS = 15000;
const PC_START_TIMEOUT_MS = 5000;
// Телефон на связи, но перестал сообщать о записи на компьютер (приложение свернули) — сохраняем файл.
const PC_PHONE_GONE_MS = 6000;

fs.mkdirSync(DATA_DIR, { recursive: true });
try { if (fs.statSync(LOG_FILE).size > 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.old'); } catch { /* нет файла */ }

function log(...args) {
  const line = `${new Date().toISOString()} ${args.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch { /* ignore */ }
}

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
}
function saveConfig(cfg) {
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2)); } catch (e) { log('config save failed', e.message); }
}
const config = loadConfig();
const recordDir = () => config.recordDir || defaultVideosDir();

let ffInfo = null;
function ffmpegInfo(refresh) {
  if (!ffInfo || refresh) {
    ffInfo = findFfmpeg(config.ffmpegPath);
    log('ffmpeg', ffInfo.ok ? `${ffInfo.version} ${ffInfo.path} (${ffInfo.videoEncoder})` : ffInfo.error);
  }
  return ffInfo;
}

/** Может ли Windows сама показать видео H.265 (установлено расширение «Видео HEVC»): true/false/null. */
let hevcPlayback = null;
let hevcChecked = false;
function checkHevcPlayback() {
  if (hevcChecked) return;
  hevcChecked = true;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "(Get-AppxPackage -Name 'Microsoft.HEVCVideoExtension*' | Measure-Object).Count"],
  { timeout: 20000, windowsHide: true }, (err, out) => {
    hevcPlayback = err ? null : Number(String(out).trim()) > 0;
    broadcastPc();
  });
}

// ---------------- Телефон и поиск ----------------

const link = new PhoneLink();
const discovery = new Discovery();
let lastStatus = null;

const flagsNow = () => (lastStatus ? lastStatus.flags : 0);
const has = (flag) => (flagsNow() & flag) !== 0;

// Состояние телефона приходит с каждым кадром и куском звука; окну хватает изменений флагов
// и 4 обновлений в секунду. Последнее состояние всегда доходит до окна (с задержкой до 250 мс).
const STATUS_EVERY_MS = 250;
let statusSentAt = 0;
let statusSentFlags = -1;
let statusTimer = null;
function sendStatus() {
  clearTimeout(statusTimer);
  statusTimer = null;
  if (!lastStatus) return;
  statusSentAt = Date.now();
  statusSentFlags = lastStatus.flags;
  broadcast({ type: 'status', ...lastStatus });
}

link.on('state', (s) => {
  log('phone', s.state, s.detail);
  if (s.state !== 'connected') lastStatus = null;
  if (s.state !== 'connected') overlayReset();
  // Новое подключение: первое состояние телефона отправляем сразу.
  clearTimeout(statusTimer);
  statusTimer = null;
  statusSentFlags = -1;
  broadcast({ type: 'state', ...s });
  onLinkStateForPc(s.state);
});
link.on('warning', (text) => broadcast({ type: 'warning', text }));
link.on('status', (st) => {
  lastStatus = st;
  const now = Date.now();
  if (st.flags !== statusSentFlags || now - statusSentAt >= STATUS_EVERY_MS) sendStatus();
  else if (!statusTimer) statusTimer = setTimeout(sendStatus, STATUS_EVERY_MS - (now - statusSentAt));
  if (st.flags & phone.FLAG_PC_RECORDING) pc.phoneSeenAt = now;
  if (pc.state === 'starting' && (st.flags & phone.FLAG_PC_RECORDING)) beginPcRecorder(st.flags);
  if (!overlay.subscribed && (st.flags & phone.FLAG_OVERLAY)) overlaySubscribe();
});
link.on('overlay', (state) => {
  // Сообщение (например, об ошибке логотипа) окно показывает один раз (по messageId),
  // в сохранённое состояние оно не попадает.
  const message = state.message || '';
  const messageId = state.messageId || 0;
  delete state.message;
  delete state.messageId;
  overlay.state = state;
  saveOverlayCache();
  broadcast({ ...overlayInfo(), message, messageId });
});
link.on('overlayLogo', (buf) => {
  overlay.logo = buf.length ? buf : null;
  overlay.logoRev++;
  broadcast(overlayInfo());
});
link.on('overlayFont', (f) => {
  overlay.font = f.name ? { name: f.name, data: f.data.length ? f.data : null } : null;
  overlay.fontRev++;
  saveOverlayCache();
  broadcast(overlayInfo());
});
link.on('frame', (frame) => {
  if (pc.recorder) pc.recorder.addFrame(frame);
  const now = Date.now();
  let packet = null;
  for (const c of clients) {
    // Не больше одного непоказанного кадра на окно (плюс страховка 2 с),
    // иначе при медленном окне задержка начала бы накапливаться.
    if (c.waitingAck && now - c.sentAt < 2000) continue;
    if (c.ws.buffered > 4 * 1024 * 1024) continue;
    if (!packet) {
      packet = Buffer.allocUnsafe(4 + frame.jpeg.length);
      packet.writeInt32BE(frame.rotation, 0);
      frame.jpeg.copy(packet, 4);
    }
    c.ws.sendBinary(packet);
    c.waitingAck = true;
    c.sentAt = now;
  }
});
link.on('audio', (a) => { if (pc.recorder) pc.recorder.addAudio(a); });
link.on('video', (v) => {
  if (!pc.recorder) return;
  pc.recorder.addVideo(v);
  // Камера может не поддерживать выбранное качество (тогда телефон берёт ближайший меньший размер) — скажем об этом.
  if (!pc.sizeChecked && pc.request.height && v.width && v.height) {
    pc.sizeChecked = true;
    const short = Math.min(v.width, v.height);
    if (short < pc.request.height) {
      const asked = pc.request.height === 1080 ? 'Full HD 1080p' : `${pc.request.height}p`;
      warn(`Камера телефона не даёт ${asked} для записи на компьютер — записывается ${Math.max(v.width, v.height)}×${short}.`);
    }
  }
});
discovery.on('change', (list) => broadcast({ type: 'phones', list }));

// ---------------- Надписи на видео ----------------
// Телефон (приложение 0.7+) присылает настройки надписей, список шрифтов, логотип и свой шрифт;
// окно показывает их в панели «Надписи» и присылает изменения. Сама картинка с надписями приходит
// с телефона уже готовой — окно ничего не рисует поверх.

const overlay = {
  state: null,      // состояние с телефона (JSON), пока он на связи
  cache: loadOverlayCache(), // последнее сохранённое состояние: { state, font }
  logo: null,       // PNG логотипа
  logoRev: 0,       // номер картинки логотипа (для адреса в окне)
  font: null,       // { name, data } — свой шрифт с телефона (data: null, если он слишком большой)
  fontRev: 1,       // с 1: у сохранённого шрифта тоже есть номер (адрес и имя шрифта в окне)
  subscribed: false,
  requested: 0,     // что последним попросили у телефона: 1 — присылать, 3 — и показывать бегущую строку
};

function loadOverlayCache() {
  try {
    const state = JSON.parse(fs.readFileSync(OVERLAY_CACHE, 'utf8'));
    let font = null;
    if (state.customFont && state.customFont.name) {
      let data = null;
      try { data = fs.readFileSync(OVERLAY_FONT_CACHE); } catch { /* шрифта нет */ }
      font = { name: state.customFont.name, data };
    }
    return { state, font };
  } catch {
    return { state: null, font: null };
  }
}

let overlaySaveTimer = null;
function saveOverlayCache() {
  clearTimeout(overlaySaveTimer);
  const { state, font } = overlay; // телефон может отключиться раньше, чем сработает таймер
  if (!state) return;
  overlay.cache = { state, font };
  overlaySaveTimer = setTimeout(() => {
    try {
      fs.writeFileSync(OVERLAY_CACHE, JSON.stringify(state));
      if (font && font.data) fs.writeFileSync(OVERLAY_FONT_CACHE, font.data);
      else fs.rmSync(OVERLAY_FONT_CACHE, { force: true });
    } catch (e) {
      log('overlay cache', e.message);
    }
  }, 1000);
}

/** Свой шрифт: с телефона, а без связи — сохранённый. */
function overlayFont() {
  return overlay.state ? overlay.font : overlay.cache.font;
}

function overlayInfo() {
  const font = overlayFont();
  return {
    type: 'overlay',
    supported: has(phone.FLAG_OVERLAY),
    live: !!overlay.state,
    state: overlay.state || overlay.cache.state,
    logoRev: overlay.logo ? overlay.logoRev : 0,
    font: font ? { name: font.name, rev: font.data ? overlay.fontRev : 0 } : null,
  };
}

function overlayReset() {
  const had = overlay.state || overlay.subscribed;
  overlay.state = null;
  overlay.logo = null;
  overlay.font = null;
  overlay.subscribed = false;
  overlay.requested = 0;
  if (had) broadcast(overlayInfo());
}

/** Попросить у телефона надписи. Пока в каком-нибудь окне открыта панель — бегущая строка видна на картинке. */
function overlaySubscribe() {
  if (link.state !== 'connected' || !has(phone.FLAG_OVERLAY)) return;
  const want = [...clients].some((c) => c.overlayPanel) ? 3 : 1;
  if (overlay.subscribed && overlay.requested === want) return;
  if (link.sendCommand(phone.MSG_OVERLAY_GET, want)) {
    overlay.subscribed = true;
    overlay.requested = want;
  }
}

// ---------------- Бегущая строка в готовое видео ----------------

const tk = {
  info: null,       // выбранное видео (ticker.probe)
  recent: [],       // последние видео: новые записи и выбранные раньше файлы
  job: null,
  state: 'idle',    // idle | probing | running | done | error
  progress: 0,
  message: '',
  output: null,
  picking: false,
  sentAt: 0,
  choice: 0,        // номер последнего выбора видео: ответ о выбранном раньше уже не нужен
  refresh: '',      // список видео сейчас обновляется: '' | 'running' | 'again' (попросили ещё раз)
};

function tickerInfo() {
  return {
    type: 'ticker',
    file: tk.info,
    state: tk.state,
    progress: tk.progress,
    message: tk.message,
    output: tk.output ? path.basename(tk.output) : null,
    recent: tk.recent.map((f) => ({ file: f, name: path.basename(f) })),
  };
}

/**
 * Обновить список недавних видео. Диски опрашиваются в фоне: сетевой диск выключенного компьютера отвечает
 * через десятки секунд, и сервер (а с ним идущая запись) не должен в это время замирать. Пока новый список
 * не готов, окно видит прежний. retry — заглянуть ещё раз к диску, который проснулся с опозданием.
 */
async function tickerRefreshRecent(retry = true) {
  if (tk.refresh) { tk.refresh = 'again'; return; }
  try {
    do {
      tk.refresh = 'running';
      const onAwake = retry ? () => tickerRefreshRecent(false) : null;
      retry = false;
      const list = await ticker.recentVideos(recordDir(), config.tickerRecent || [], 6, onAwake);
      if (list.join('|') !== tk.recent.join('|')) {
        tk.recent = list;
        broadcast(tickerInfo());
      }
    } while (tk.refresh === 'again');
  } catch (e) {
    log('ticker recent', e.stack || e);
  } finally {
    tk.refresh = '';
  }
}

async function tickerChoose(file, remember) {
  if (tk.state === 'running') return warn('Дождитесь, пока закончится обработка видео.');
  const my = ++tk.choice;
  tk.info = null;
  tk.output = null;
  tk.progress = 0;
  tk.state = 'probing';
  tk.message = `Открываю «${path.basename(file)}»…`;
  broadcast(tickerInfo());
  const ff = await ffmpegInfo(!ffInfo || !ffInfo.ok); // не нашёлся раньше — вдруг его уже установили
  let info = null;
  let message = '';
  if (!ff.ok) {
    message = 'Не найден FFmpeg — он нужен, чтобы добавить бегущую строку. Укажите его в настройках записи на компьютер.';
  } else {
    try {
      info = await ticker.probe(ff.path, file);
    } catch (e) {
      message = `Не получилось открыть «${path.basename(file)}»: ${e.message}`;
    }
  }
  if (my !== tk.choice) return; // пока этот файл открывался, выбрали другой
  tk.info = info;
  tk.state = info ? 'idle' : 'error';
  tk.message = message;
  if (info && remember) {
    config.tickerRecent = [file, ...(config.tickerRecent || []).filter((x) => x !== file)].slice(0, 8);
    saveConfig(config);
  }
  tickerRefreshRecent();
  broadcast(tickerInfo());
}

/** POST /api/ticker/run: картинка текста (PNG) и раскладка от окна — запускаем FFmpeg. */
async function tickerRun(req, res) {
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  if (!fromOurWindow(req, true)) { res.writeHead(403).end(); return; }
  let j;
  try {
    j = JSON.parse((await readBody(req, 40 * 1024 * 1024)).toString('utf8'));
  } catch {
    sendJsonRes(res, 400, { error: 'Неверный запрос.' });
    return;
  }
  const fail = (text) => sendJsonRes(res, 409, { error: text });
  const ff = await ffmpegInfo(false);
  // Отсюда и до state = 'running' ничего не ждём — иначе два запроса подряд запустили бы две обработки.
  if (tk.state === 'running' || tk.job) return fail('Видео уже обрабатывается.');
  if (!tk.info || j.file !== tk.info.file) return fail('Сначала выберите видео.');
  if (pc.state !== 'idle') return fail('Сначала остановите запись на компьютер.');
  if (!ff.ok) return fail('Не найден FFmpeg.');
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(j.png || ''));
  const png = m ? Buffer.from(m[1], 'base64') : null;
  const size = png && ticker.pngSize(png);
  if (!size || size.width < 1 || size.height < 1) return fail('Не получилась картинка текста.');
  const L = j.layout || {};
  const n = (v, lo, hi) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : NaN);
  const H = tk.info.height;
  const layout = {
    textTop: n(L.textTop, -size.height, H),
    bandTop: n(L.bandTop, -H, H),
    bandH: n(L.bandH, 1, H),
    band: !!L.band,
    bandColor: /^#[0-9A-Fa-f]{6}$/.test(String(L.bandColor)) ? String(L.bandColor) : '#000000',
    bandAlpha: n(L.bandAlpha, 0, 1),
    speed: n(L.speed, 1, 100000),
    spacing: n(L.spacing, size.width, 1e6),
    stripW: size.width,
    frameW: tk.info.width,
  };
  if (Object.values(layout).some((v) => typeof v === 'number' && Number.isNaN(v))) return fail('Неверные параметры строки.');
  const passes = Math.round(n(j.passes, 1, 5)) || 1;
  const when = ['start', 'middle', 'end', 'at'].includes(j.when) ? j.when : 'middle';
  try {
    fs.writeFileSync(TICKER_PNG, png);
  } catch (e) {
    return fail(`Не удалось сохранить картинку: ${e.message}`);
  }
  const src = tk.info.file;
  const job = new ticker.TickerJob({ ff, info: tk.info, pngFile: TICKER_PNG, layout, passes, when, at: j.at, fallbackDir: recordDir(), log });
  const fits = job.timing.fits;
  const short = fits ? '' : ` Видео короче, чем нужно бегущей строке (${Math.ceil(job.timing.show)} с), — она пройдёт не целиком.`;
  tk.job = job;
  tk.state = 'running';
  tk.progress = 0;
  tk.output = null;
  tk.message = 'Добавляю бегущую строку…' + short;
  broadcast(tickerInfo()); // сразу, а не после запуска FFmpeg: кнопка «Отменить» нужна с первой секунды
  job.on('progress', (p) => {
    tk.progress = p;
    const now = Date.now();
    if (now - tk.sentAt > 400) { tk.sentAt = now; broadcast(tickerInfo()); }
  });
  job.on('done', (out) => {
    tk.job = null;
    tk.state = 'done';
    tk.progress = 1;
    tk.output = out;
    const dir = path.dirname(out);
    tk.message = `Готово: «${path.basename(out)}» — ` + (dir === path.dirname(src) ? 'рядом с исходным файлом.'
      : `в папке «${dir}» (в папку исходного видео записывать нельзя).`) + short;
    log('ticker done', out);
    tickerRefreshRecent();
    broadcast(tickerInfo());
  });
  job.on('error', (text) => {
    tk.job = null;
    tk.state = 'error';
    tk.message = text;
    broadcast(tickerInfo());
  });
  job.on('cancelled', () => {
    tk.job = null;
    tk.state = 'idle';
    tk.progress = 0;
    tk.message = 'Отменено.';
    broadcast(tickerInfo());
  });
  log('ticker start', src, when, `t0=${job.timing.t0.toFixed(2)} show=${job.timing.show.toFixed(2)}`);
  try {
    await job.start();
  } catch (e) {
    tk.job = null;
    tk.state = 'error';
    tk.message = e.message;
    log('ticker failed', e.message);
  }
  broadcast(tickerInfo());
  sendJsonRes(res, 200, { ok: true });
}

/** Показать готовое видео в папке, если его ещё не переместили. */
async function tickerShow(file) {
  if (file && await fs.promises.access(file).then(() => true, () => false)) openInExplorer([`/select,${file}`]);
}

/** Завершить сервер: дописать запись на компьютер, отменить обработку видео, отпустить телефон. */
async function quitServer() {
  log('quit requested');
  if (tk.job) {
    tk.job.cancel();
    for (let i = 0; i < 40 && tk.job; i++) await new Promise((r) => setTimeout(r, 50));
  }
  if (pc.state !== 'idle') await pcStop('quit');
  link.stop();
  setTimeout(() => process.exit(0), 100);
}

// ---------------- Запись на компьютер ----------------

const pc = {
  state: 'idle', // idle | starting | recording | saving
  recorder: null,
  startedAt: 0,
  stats: null,
  lastSaved: null,
  message: '',
  waitTimer: null,
  lostTimer: null,
  phoneSeenAt: 0,
  sizeChecked: false,
  // Что попросили у телефона: высота кадра (0 — старый телефон, запись из кадров JPEG) и сжатие (0 — H.264, 1 — H.265).
  request: { height: 0, codec: 0 },
};

/** Значение команды MSG_PC_RECORD: действие, высота кадра, сжатие (см. Protocol.kt). */
const pcValue = (action) => action + pc.request.height * 256 + pc.request.codec * 16777216;

function pcInfo() {
  const ff = ffInfo || { ok: null };
  return {
    type: 'pc',
    state: pc.state,
    startedAt: pc.startedAt,
    stats: pc.stats,
    lastSaved: pc.lastSaved,
    message: pc.message,
    dir: recordDir(),
    request: pc.request,
    hevcPlayback,
    ffmpeg: { ok: ff.ok, path: ff.path || '', version: ff.version || '', encoder: ff.videoEncoder || '', error: ff.error || '' },
  };
}
const broadcastPc = () => broadcast(pcInfo());

function warn(text) {
  log('warning', text);
  broadcast({ type: 'warning', text });
}

function pcStart(opts = {}) {
  if (pc.state !== 'idle') return;
  if (link.state !== 'connected' || !lastStatus) return warn('Телефон не подключён.');
  if (!has(phone.FLAG_REMOTE)) return warn('Обновите приложение на телефоне до версии 0.2 — старая версия не умеет записывать на компьютер.');
  if (has(phone.FLAG_RECORDING) || has(phone.FLAG_RECORDING_STARTING)) {
    return warn('Телефон уже записывает видео в свою память. Сначала остановите эту запись.');
  }
  const ff = ffInfo && ffInfo.ok ? ffInfo : ffmpegInfo(true);
  if (!ff.ok) {
    broadcastPc();
    return warn(`${ff.error} Установите FFmpeg (например: winget install Gyan.FFmpeg) или укажите путь к ffmpeg.exe в настройках записи.`);
  }
  try {
    fs.mkdirSync(recordDir(), { recursive: true });
    fs.accessSync(recordDir(), fs.constants.W_OK);
  } catch (e) {
    return warn(`Нельзя записывать в папку «${recordDir()}»: ${e.message}`);
  }
  // Телефон 0.6+ сам сжимает видео в 720p или Full HD (H.264 или H.265); старый присылает кадры JPEG.
  if (has(phone.FLAG_H264)) {
    const height = Number(opts.quality) === 720 ? 720 : 1080;
    const hevc = opts.codec === 'hevc';
    if (hevc && !has(phone.FLAG_HEVC)) warn('Телефон не умеет сжимать видео в H.265 — запись пойдёт в H.264.');
    pc.request = { height, codec: hevc && has(phone.FLAG_HEVC) ? 1 : 0 };
  } else {
    pc.request = { height: 0, codec: 0 };
  }
  pc.state = 'starting';
  pc.message = '';
  pc.stats = null;
  broadcastPc();
  // Телефон подаст сигнал, перестроит камеру и через ~0,7 с начнёт передавать видео и звук.
  link.sendCommand(phone.MSG_PC_RECORD, pcValue(1));
  pc.waitTimer = setTimeout(() => {
    if (pc.state !== 'starting') return;
    link.sendCommand(phone.MSG_PC_RECORD, 0);
    pc.state = 'idle';
    pc.message = 'Телефон не ответил на команду записи. Попробуйте ещё раз.';
    broadcastPc();
  }, PC_START_TIMEOUT_MS);
}

function beginPcRecorder(flags) {
  clearTimeout(pc.waitTimer);
  const mode = (flags & phone.FLAG_PC_VIDEO) ? 'video' : 'jpeg';
  const rec = new PcRecorder({ ff: ffInfo, dir: recordDir(), withAudio: (flags & phone.FLAG_AUDIO) !== 0, log, mode });
  rec.on('stats', (s) => { pc.stats = s; });
  rec.on('warning', (text) => warn(text));
  rec.on('failed', (text) => {
    log('recorder failed', text);
    pc.message = text;
    pcStop('failed');
  });
  pc.recorder = rec;
  pc.state = 'recording';
  pc.startedAt = Date.now();
  pc.phoneSeenAt = Date.now();
  pc.sizeChecked = false;
  log('pc recording ->', rec.finalPath, mode, JSON.stringify(pc.request));
  broadcastPc();
}

async function pcStop(reason) {
  if (pc.state === 'starting') {
    clearTimeout(pc.waitTimer);
    link.sendCommand(phone.MSG_PC_RECORD, 0);
    pc.state = 'idle';
    broadcastPc();
    return;
  }
  if (pc.state !== 'recording') return;
  pc.state = 'saving';
  clearTimeout(pc.lostTimer);
  pc.lostTimer = null;
  broadcastPc();
  link.sendCommand(phone.MSG_PC_RECORD, 0); // телефон перестанет передавать звук и подаст сигнал
  const rec = pc.recorder;
  pc.recorder = null;
  const res = await rec.stop();
  log('pc recording stopped:', reason, JSON.stringify(res));
  pc.state = 'idle';
  if (res.ok) {
    pc.lastSaved = { file: res.file, durationSec: res.durationSec, at: Date.now() };
    pc.message = res.warning || '';
  } else {
    pc.message = res.error || 'Не удалось сохранить запись.';
  }
  if (reason === 'lost') pc.message = `Связь с телефоном потеряна — запись остановлена. ${pc.message}`.trim();
  if (reason === 'phone') pc.message = `Телефон прекратил запись на компьютер (причина — на экране телефона); сохранено то, что успело записаться. ${pc.message}`.trim();
  if (reason === 'failed' && res.ok) pc.message = `Запись прервалась из-за ошибки FFmpeg; сохранена записанная часть. ${pc.message}`.trim();
  broadcastPc();
}

function onLinkStateForPc(state) {
  if (pc.state === 'starting' && state !== 'connected') {
    clearTimeout(pc.waitTimer);
    pc.state = 'idle';
    pc.message = 'Связь с телефоном прервалась — запись не началась.';
    broadcastPc();
    return;
  }
  if (pc.state !== 'recording') return;
  if (state === 'connected') {
    // Телефон снова на связи — продолжаем ту же запись (пропуск заполнится последним кадром и тишиной).
    clearTimeout(pc.lostTimer);
    pc.lostTimer = null;
    pc.phoneSeenAt = Date.now();
    link.sendCommand(phone.MSG_PC_RECORD, pcValue(2));
    warn('Связь с телефоном восстановлена — запись на компьютер продолжается.');
  } else if (state === 'reconnecting' && !pc.lostTimer) {
    // Видео продолжится с ближайшего ключевого кадра; пропуск заполнится последним кадром и тишиной.
    if (pc.recorder) pc.recorder.markGap();
    pc.lostTimer = setTimeout(() => pcStop('lost'), PC_LOST_STOP_MS);
  } else if (state === 'idle') {
    pcStop('disconnected');
  }
}

function openInExplorer(args) {
  try {
    spawn('explorer.exe', args, { detached: true, stdio: 'ignore', windowsHide: false }).unref();
  } catch (e) {
    warn(`Не удалось открыть проводник: ${e.message}`);
  }
}

// ---------------- Окна приложения ----------------

const clients = new Set();
let releaseTimer = null;
let exitTimer = null;

function broadcast(obj) {
  const text = JSON.stringify(obj);
  for (const c of clients) c.ws.sendText(text);
}

function parseHost(input) {
  const text = String(input || '').trim();
  const m = /^([A-Za-z0-9.-]{1,253})(?::(\d{1,5}))?$/.exec(text);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : PHONE_PORT;
  if (port < 1 || port > 65535) return null;
  return { host: m[1], port };
}

async function handleCommand(client, msg) {
  if (msg.cmd !== 'ack') log('command', JSON.stringify(msg));
  switch (msg.cmd) {
    case 'ack':
      client.waitingAck = false;
      break;
    case 'connect': {
      const target = parseHost(msg.host);
      if (!target) { client.ws.sendJson({ type: 'warning', text: 'Неверный адрес. Пример: 192.168.1.23' }); return; }
      if (pc.state !== 'idle') await pcStop('reconnect');
      config.lastHost = String(msg.host).trim();
      saveConfig(config);
      link.connect(target.host, target.port);
      break;
    }
    case 'disconnect':
      if (pc.state !== 'idle') await pcStop('user');
      link.stop();
      break;
    case 'torch':
      if (!has(phone.FLAG_REMOTE)) return warn('Обновите приложение на телефоне до версии 0.2, чтобы управлять подсветкой.');
      if (!has(phone.FLAG_HAS_FLASH)) return warn('У камеры телефона нет вспышки — подсветка недоступна.');
      link.sendCommand(phone.MSG_TORCH, msg.on ? 1 : 0);
      break;
    case 'phoneRecord':
      if (!has(phone.FLAG_REMOTE)) return warn('Обновите приложение на телефоне до версии 0.2, чтобы управлять записью отсюда.');
      if (msg.on && pc.state !== 'idle') return warn('Идёт запись на компьютер. Сначала остановите её.');
      link.sendCommand(phone.MSG_PHONE_RECORD, msg.on ? 1 : 0);
      break;
    case 'pcRecord':
      if (msg.on) pcStart({ quality: msg.quality, codec: msg.codec }); else await pcStop('user');
      break;
    case 'setRecordDir': {
      const dir = String(msg.dir || '').trim().replace(/^"(.*)"$/, '$1');
      if (!dir || !path.isAbsolute(dir)) return warn('Укажите полный путь к папке, например D:\\Видео');
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.accessSync(dir, fs.constants.W_OK);
      } catch (e) {
        return warn(`Нельзя использовать папку «${dir}»: ${e.message}`);
      }
      config.recordDir = dir;
      saveConfig(config);
      broadcastPc();
      break;
    }
    case 'setFfmpeg': {
      const p = String(msg.path || '').trim().replace(/^"(.*)"$/, '$1');
      config.ffmpegPath = p || undefined;
      saveConfig(config);
      ffmpegInfo(true);
      broadcastPc();
      if (!ffInfo.ok) warn(ffInfo.error);
      break;
    }
    case 'openRecordDir':
      try { fs.mkdirSync(recordDir(), { recursive: true }); } catch { /* покажем ошибку проводника */ }
      openInExplorer([recordDir()]);
      break;
    case 'overlaySet':
      if (!lastStatus) return warn('Телефон не подключён: надписи можно менять, когда он на связи.');
      if (!has(phone.FLAG_OVERLAY)) return warn('Обновите приложение на телефоне до версии 0.7, чтобы настраивать надписи с компьютера.');
      if (!msg.settings || typeof msg.settings !== 'object') return;
      link.sendData(phone.MSG_OVERLAY_SET, Buffer.from(JSON.stringify(msg.settings), 'utf8'));
      break;
    case 'overlayPanel':
      client.overlayPanel = !!msg.open;
      overlaySubscribe();
      break;
    case 'tickerRecent':
      tickerRefreshRecent();
      client.ws.sendJson(tickerInfo());
      break;
    case 'tickerPick': {
      if (tk.picking) return;
      tk.picking = true;
      let f = null;
      try {
        f = await ticker.pickFile(tk.info ? path.dirname(tk.info.file) : recordDir());
      } finally {
        tk.picking = false; // окно выбора закрыто: пока файл открывается, можно выбрать и другой
      }
      if (f) await tickerChoose(f, true);
      break;
    }
    case 'tickerUse': {
      // Окно может выбрать только видео из списка, который составил сервер.
      const f = String(msg.file || '');
      if (tk.recent.includes(f)) await tickerChoose(f, false);
      break;
    }
    case 'tickerCancel':
      if (tk.job) tk.job.cancel();
      break;
    case 'tickerShow':
      await tickerShow(tk.output);
      break;
    case 'showSaved':
      // Показываем только последний сохранённый файл — произвольные пути окно открывать не может.
      if (pc.lastSaved && fs.existsSync(pc.lastSaved.file)) openInExplorer([`/select,${pc.lastSaved.file}`]);
      break;
  }
}

function onClientOpen(ws) {
  const client = { ws, waitingAck: false, sentAt: 0 };
  clients.add(client);
  clearTimeout(releaseTimer);
  clearTimeout(exitTimer);
  if (DISCOVERY) discovery.start();
  log('window connected, total', clients.size);
  if (!ffInfo) setTimeout(() => { ffmpegInfo(false); broadcastPc(); }, 10);
  checkHevcPlayback();
  // Папку для записей создаём сразу, чтобы её можно было найти и открыть ещё до первой записи.
  try { fs.mkdirSync(recordDir(), { recursive: true }); } catch (e) { log('record dir', e.message); }

  ws.sendJson({
    type: 'hello',
    version: VERSION,
    lastHost: config.lastHost || '',
    state: link.state,
    detail: link.detail,
    host: link.host,
    phones: discovery.list,
    status: lastStatus,
    computer: os.hostname(),
  });
  ws.sendJson(pcInfo());
  ws.sendJson(overlayInfo());

  ws.on('text', (text) => {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    handleCommand(client, msg).catch((e) => log('command error', e.stack || e));
  });

  ws.on('close', () => {
    clients.delete(client);
    log('window closed, total', clients.size);
    if (client.overlayPanel) overlaySubscribe();
    if (clients.size > 0) return;
    releaseTimer = setTimeout(async () => {
      if (clients.size) return;
      // Окно закрыли во время записи на компьютер — сохраняем файл.
      if (pc.state !== 'idle') await pcStop('window closed');
      link.stop();
      discovery.stop();
    }, RELEASE_PHONE_MS);
    if (EXIT_WHEN_IDLE) scheduleExit(EXIT_IDLE_MS);
  });
}

function scheduleExit(ms) {
  clearTimeout(exitTimer);
  exitTimer = setTimeout(() => {
    if (clients.size) return;
    if (pc.state !== 'idle') { scheduleExit(2000); return; } // сначала дописываем файл
    if (tk.job) { scheduleExit(2000); return; } // и дожидаемся бегущей строки в готовом видео
    log('no windows, exiting');
    process.exit(0);
  }, ms);
}

// Раз в секунду — время и состояние записи на компьютер.
setInterval(() => {
  if (pc.state !== 'recording') return;
  if (link.state === 'connected' && Date.now() - pc.phoneSeenAt > PC_PHONE_GONE_MS) {
    log('phone stopped pc recording by itself');
    pcStop('phone');
    return;
  }
  if (clients.size) broadcastPc();
}, 1000).unref();

// ---------------- HTTP ----------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.wav': 'audio/wav',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

const allowedOrigins = new Set([
  `http://127.0.0.1:${HTTP_PORT}`,
  `http://localhost:${HTTP_PORT}`,
]);

/**
 * Запрос пришёл из нашего окна, а не с чужого сайта, открытого в браузере: браузер помечает
 * такие запросы (Sec-Fetch-Site, Origin), а свой заголовок X-VSD-Window чужой сайт без
 * разрешения сервера (которого нет) отправить не может.
 */
function fromOurWindow(req, needHeader) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  if (req.headers.origin && !allowedOrigins.has(req.headers.origin)) return false;
  return !needHeader || req.headers['x-vsd-window'] === '1';
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > max) { reject(new Error('too large')); req.destroy(); return; }
      parts.push(d);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

function sendJsonRes(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

/** /api/overlay/logo и /api/overlay/font: показать (GET) или отправить на телефон (POST, пусто — убрать). */
async function overlayHttp(req, res, url) {
  const what = url.pathname.slice('/api/overlay/'.length);
  if (what !== 'logo' && what !== 'font') { res.writeHead(404).end(); return; }
  if (req.method === 'GET') {
    if (!fromOurWindow(req, false)) { res.writeHead(403).end(); return; }
    const font = overlayFont();
    const data = what === 'logo' ? overlay.logo : font && font.data;
    if (!data) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': what === 'logo' ? 'image/png' : 'font/ttf', 'Cache-Control': 'no-store' });
    res.end(data);
    return;
  }
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  if (!fromOurWindow(req, true)) { res.writeHead(403).end(); return; }
  let body;
  try {
    body = await readBody(req, phone.MAX_UPLOAD);
  } catch {
    sendJsonRes(res, 413, { error: 'Файл слишком большой (больше 25 МБ).' });
    return;
  }
  if (!has(phone.FLAG_OVERLAY)) {
    sendJsonRes(res, 409, { error: 'Телефон не подключён или на нём старая версия приложения (нужна 0.7).' });
    return;
  }
  let ok;
  if (what === 'logo') {
    ok = link.sendData(phone.MSG_OVERLAY_LOGO_SET, body);
  } else {
    let payload = Buffer.alloc(0);
    if (body.length) {
      const name = Buffer.from(String(url.searchParams.get('name') || 'шрифт').slice(0, 60), 'utf8');
      payload = Buffer.alloc(4 + name.length);
      payload.writeInt32BE(name.length, 0);
      name.copy(payload, 4);
      payload = Buffer.concat([payload, body]);
    }
    ok = link.sendData(phone.MSG_OVERLAY_FONT_SET, payload);
  }
  log('overlay upload', what, body.length, ok ? 'sent' : 'failed');
  sendJsonRes(res, ok ? 200 : 409, ok ? { ok: true } : { error: 'Нет связи с телефоном.' });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/quit') {
    // Программа запуска останавливает сервер перед обновлением или удалением программы.
    if (req.method !== 'POST' || !fromOurWindow(req, true)) { res.writeHead(403).end(); return; }
    sendJsonRes(res, 200, { ok: true });
    quitServer().catch((e) => { log('quit', e.stack || e); process.exit(0); });
    return;
  }
  if (url.pathname === '/api/ticker/run') {
    tickerRun(req, res).catch((e) => { log('ticker http', e.stack || e); try { res.writeHead(500).end(); } catch { /* */ } });
    return;
  }
  if (url.pathname.startsWith('/api/overlay/')) {
    overlayHttp(req, res, url).catch((e) => { log('overlay http', e.stack || e); try { res.writeHead(500).end(); } catch { /* */ } });
    return;
  }
  if (url.pathname === '/api/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ app: 'vsd-monitor', version: VERSION, windows: clients.size, recording: pc.state }));
    return;
  }
  let rel;
  try { rel = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname); } catch { res.writeHead(400).end(); return; }
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Не найдено'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  });
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  // Защита: подключаться к серверу может только наше окно, а не чужие сайты в браузере.
  if (url.pathname !== '/ws' || !allowedOrigins.has(req.headers.origin)) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  const ws = acceptUpgrade(req, socket);
  if (ws) onClientOpen(ws);
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    log(`port ${HTTP_PORT} is busy (server already running?)`);
    process.exit(EXIT_WHEN_IDLE ? 0 : 1);
  }
  log('http error', e.message);
});

server.listen(HTTP_PORT, '127.0.0.1', () => {
  log(`Монитор камеры ${VERSION}: http://127.0.0.1:${HTTP_PORT}/  (данные: ${DATA_DIR})`);
  if (EXIT_WHEN_IDLE) {
    // Если окно так и не открылось — не висим в фоне вечно.
    exitTimer = setTimeout(() => { if (!clients.size) { log('no window opened, exiting'); process.exit(0); } }, 60000);
  }
});

async function shutdown() {
  if (pc.state !== 'idle') await pcStop('shutdown');
  link.stop();
  process.exit(0);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { shutdown(); });
