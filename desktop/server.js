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
const { randomUUID } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { acceptUpgrade } = require('./lib/ws');
const phone = require('./lib/phone');
const { Discovery } = require('./lib/mdns');
const { PcRecorder, findFfmpegAsync, recoverFile, unfinishedFiles, inWords } = require('./lib/recorder');
const pairing = require('./lib/pair');
const ticker = require('./lib/ticker');
const system = require('./lib/system');

const { PhoneLink, PORT: PHONE_PORT } = phone;
const VERSION = '1.5.0';
const RELEASES_URL = 'https://github.com/estread11-dot/VideoStreamDevice/releases';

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
// Записи, которые сейчас пишутся: если программу или компьютер выключат, следующий запуск соберёт из них видео.
const ACTIVE_FILE = path.join(DATA_DIR, 'recording.json');
// Сообщения о записях, которые остановил не человек: ждут, пока их прочитают и закроют.
const REPORTS_FILE = path.join(DATA_DIR, 'reports.json');

// Сроки, мс (тесты задают свои, чтобы не ждать по-настоящему).
const TIMES = {
  release: 5000,      // окно закрыто: через столько отпускаем телефон…
  exitIdle: 20000,    // …и завершаем сервер, если его запустили с ярлыка
  firstWindow: 60000, // окно должно открыться за это время
  pcStart: 5000,      // телефон не ответил на команду записи
  // Связь пропала во время записи на компьютер: ждём столько, потом сохраняем файл (телефон ждёт 30 с).
  pcLost: 25000,
  // После записи, которую оборвала связь, телефон ещё снимает: если вернётся за это время — скажем остановиться.
  pcStopOwed: 40000,
  // Телефон на связи, но перестал сообщать о записи на компьютер (приложение свернули) — сохраняем файл.
  pcPhoneGone: 6000,
  pcSlept: 40000,     // компьютер спал дольше, чем телефон его ждёт: продолжать запись уже нечем
  pcNoVideo: 5000,    // запись идёт, а видео не приходит: предупреждаем…
  pcNeverVideo: 8000, // …а если не пришло ни одного кадра — останавливаем
  pcOtherMode: 3000,  // телефон перешёл с видео на картинки
  // Остаток записи после остановки: сколько ждать, если ничего не приходит (телефон 0.8+ сам отмечает конец), и всего.
  tailQuiet: 2000,
  tailQuietMarked: 5000,
  tailTotal: 60000,
  disk: 10000,        // как часто смотрим свободное место во время записи
  revive: 60000,      // после ошибки запускаемся снова, только если проработали не меньше этого
  silence: undefined, // телефон молчит — связь потеряна (обычный срок — в lib/phone.js)
  ...JSON.parse(process.env.VSD_TEST_TIMES || '{}'),
};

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

function readList(file) {
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(list) ? list.filter((x) => x && typeof x === 'object') : [];
  } catch { return []; }
}
function writeList(file, list) {
  try { fs.writeFileSync(file, JSON.stringify(list)); } catch (e) { log(path.basename(file), 'save failed', e.message); }
}

/** Время для сроков записи, мс. Не Date.now(): часы компьютера могут перевести посреди записи. */
const clock = () => performance.now();

/** Есть ли такой файл или папка. Без ожидания на месте: пропавший сетевой диск отвечает через десятки секунд. */
const exists = (file) => fs.promises.access(file).then(() => true, () => false);

// Работа, которую нельзя бросить на середине: сохранение записей и восстановление прерванных.
const unfinished = new Set();
function track(promise) {
  const p = promise.catch((e) => log('background work', e.stack || e)).finally(() => unfinished.delete(p));
  unfinished.add(p);
  return p;
}
async function allFinished() {
  while (unfinished.size) await Promise.all([...unfinished]);
}

/**
 * Папка «Видео» может быть перенесена (например, в OneDrive). Сразу её сообщает программа запуска; без неё
 * спрашиваем Windows — ответ приходит через секунду-другую, до него действует папка с прошлого раза.
 */
async function findVideosDir() {
  if (process.env.VSD_RECORD_DIR) return;
  const dir = await system.videosFolder();
  if (dir && dir !== config.videosDir) { config.videosDir = dir; saveConfig(config); }
}
const videosKnown = findVideosDir();
const defaultRecordDir = () => process.env.VSD_RECORD_DIR ||
  path.join(config.videosDir || path.join(os.homedir(), 'Videos'), 'Камера-Монитор');
const recordDir = () => config.recordDir || defaultRecordDir();

let ffInfo = null;
let ffmpegKnown = null; // обещание: FFmpeg найден (или точно известно, что его нет)
/** Ищет FFmpeg. Первый его запуск бывает долгим (проверка антивирусом), поэтому сервер в это время не стоит. */
function detectFfmpeg() {
  ffmpegKnown = findFfmpegAsync(config.ffmpegPath).then((ff) => {
    ffInfo = ff;
    log('ffmpeg', ff.ok ? `${ff.version} ${ff.path} (${ff.videoEncoder})` : ff.error);
    broadcastPc();
    if (ff.ok) recoverInterrupted();
    return ff;
  });
  return ffmpegKnown;
}
/** Что известно о FFmpeg сейчас (сначала дождитесь ffmpegKnown). refresh — поискать ещё раз, тогда ответ — обещание. */
function ffmpegInfo(refresh) {
  if (refresh) return ffInfo ? detectFfmpeg() : ffmpegKnown;
  return ffInfo || { ok: false, path: '', error: 'FFmpeg ещё не проверен.' };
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

// По этому номеру телефон узнаёт компьютер, которому уже разрешили подключаться. Придумываем его один раз.
if (!/^[\w-]{8,64}$/.test(config.monitorId || '')) {
  config.monitorId = randomUUID();
  saveConfig(config);
}
const HELLO = `${config.monitorId}\nКомпьютер ${os.hostname()}`;
const link = new PhoneLink({ silenceMs: TIMES.silence, hello: HELLO });
const discovery = new Discovery();
let lastStatus = null;
let phoneInfo = null; // последние сведения о телефоне: заряд, место, увеличение (приложение 0.8+)

/** Сведения о телефоне для окна; без полей — неизвестны (нет связи или старое приложение). */
const phoneInfoMessage = () => ({ ...phoneInfo, type: 'phoneInfo' });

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
  if (s.state !== 'connected' && phoneInfo) { phoneInfo = null; broadcast(phoneInfoMessage()); }
  // Новое подключение: первое состояние телефона отправляем сразу.
  clearTimeout(statusTimer);
  statusTimer = null;
  statusSentFlags = -1;
  broadcast({ type: 'state', ...s, address: config.lastHost || '' });
  pcLinkState(s.state);
});
link.on('warning', (text) => broadcast({ type: 'warning', text }));
link.on('status', ({ msg, ...st }) => {
  const first = !lastStatus;
  lastStatus = st;
  const now = Date.now();
  if (st.flags !== statusSentFlags || now - statusSentAt >= STATUS_EVERY_MS) sendStatus();
  else if (!statusTimer) statusTimer = setTimeout(sendStatus, STATUS_EVERY_MS - (now - statusSentAt));
  if (first) pcLinkBack(st.flags);
  pcPhoneStatus(msg, st.flags);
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
link.on('info', (info) => {
  phoneInfo = info;
  broadcast(phoneInfoMessage());
});
link.on('notice', ({ text, flags }) => {
  log('phone notice', text);
  pc.notice = { text, at: clock() };
  // Телефон отказался записывать — ждать до конца срока незачем; причина станет сообщением о записи.
  if (pc.state === 'starting' && !(flags & (phone.FLAG_PC_STARTING | phone.FLAG_PC_RECORDING))) pcCancelStart(text);
  else broadcast({ type: 'notice', text });
});
link.on('frame', (frame) => {
  // После «стоп» берём картинки, только пока сам телефон считает, что записывает: он узнаёт об остановке не сразу.
  if (pc.recorder && (!pc.tail || has(phone.FLAG_PC_RECORDING))) pc.recorder.addFrame(frame);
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
link.on('partial', () => { // один большой кадр по медленной сети может идти несколько секунд
  pc.phoneSeenAt = clock();
  if (pc.tail) pc.tail.mediaAt = pc.phoneSeenAt;
});
link.on('audio', (a) => {
  pc.phoneSeenAt = clock();
  if (pc.tail) pc.tail.mediaAt = pc.phoneSeenAt;
  if (pc.recorder) pc.recorder.addAudio(a);
  else if (pc.early) pc.early.audio.push(a);
});
link.on('video', (v) => {
  if (v.end) { pcVideoEnd(); return; }
  // Телефон мог уже остановить запись (его флаг снят), но ещё досылает снятое: пока видео идёт, он на месте.
  pc.phoneSeenAt = clock();
  if (pc.tail) pc.tail.mediaAt = pc.phoneSeenAt;
  if (pc.early) { pcKeepEarly(v); return; }
  if (!pc.recorder) return;
  // Приложение на телефоне перезапустили посреди записи, и видео стало другим: в один файл его не склеить.
  if (pc.recorder.mode === 'jpeg' || pc.recorder.startsNewFile(v)) pcNextPart('video');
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

// ---------------- Подключение по QR-коду ----------------

let pairKey = pairing.newKey(); // одноразовый: после подключения меняется
/** Что нарисовать в окне; пустой текст — компьютер не в сети. */
const pairInfo = () => ({ type: 'pair', text: pairing.codeText(pairKey, discovery.pairPort, discovery.addresses) });
let pairShown = '';
/** Код меняется сам: подключились к другой сети, ключ использован. */
function pairRefresh() {
  const info = pairInfo();
  if (info.text === pairShown) return;
  pairShown = info.text;
  broadcast(info);
}
setInterval(() => { if (clients.size) pairRefresh(); }, 1000).unref();

let pairAt = 0;
discovery.on('pair', ({ key, host, port }) => {
  if (key !== pairKey || link.state === 'connected') return; // чужой или уже использованный код
  // Телефон повторяет приглашение, пока мы не подключимся, а если он сразу в двух сетях (Wi‑Fi и кабель) — с двух адресов:
  // каждому даём полторы секунды, чтобы попытки не перебивали друг друга.
  const trying = link.state !== 'idle' && link.hello.endsWith(`\n${key}`);
  if (trying && ((link.host === host && link.port === port) || performance.now() - pairAt < 1500)) return;
  pairAt = performance.now();
  log('paired by QR code', host, port);
  connectTo(port === PHONE_PORT ? host : `${host}:${port}`, { host, port, key });
});
link.on('state', ({ state }) => {
  if (state !== 'connected') return;
  pairKey = pairing.newKey();
  pairRefresh();
});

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
  quitting = true;
  if (tk.job) {
    tk.job.cancel();
    for (let i = 0; i < 40 && tk.job; i++) await new Promise((r) => setTimeout(r, 50));
  }
  await pcStop('quit');
  await allFinished(); // MP4 ещё собирается из записанного: завершиться раньше — испортить файл
  link.stop();
  setTimeout(() => process.exit(0), 100);
}

// ---------------- Запись на компьютер ----------------
// idle → starting (телефон готовится) → recording → saving → idle. Пока saving, сначала receiving — телефон
// досылает уже снятое, затем muxing — собираем MP4. Для muxing телефон не нужен: можно подключиться к другому.

const pc = {
  state: 'idle',     // idle | starting | recording | saving
  phase: '',         // пока saving: receiving | muxing
  progress: 0,       // сколько MP4 собрано, 0..1
  preparing: null,   // запись попросили, проверяем папку, место на диске и FFmpeg
  recorder: null,
  parts: [],         // уже законченные файлы этой же записи (обещания), см. pcNextPart
  askedAt: 0,        // когда попросили телефон начать
  startedAt: 0,
  stats: null,
  lastSaved: null,
  message: '',
  waitTimer: null,
  lostTimer: null,   // связь пропала, ждём телефон
  phoneSeenAt: 0,    // когда телефон последний раз сообщил, что запись идёт
  watchFrom: 0,      // с этого времени ждём видео (начало записи или возвращение телефона)
  backAt: 0,         // когда телефон вернулся после обрыва
  quietWarned: false,
  otherModeSince: 0,
  sizeChecked: false,
  sound: false,      // телефону разрешён микрофон: звук может быть, даже если сейчас микрофон занят
  early: null,       // пришло раньше, чем телефон сообщил о записи: { config, frames, audio }
  tail: null,        // ждём остаток записи с телефона
  tailCut: false,    // …но получили его не весь
  released: Promise.resolve(), // обещание: телефон этой записи больше не нужен
  stopOwed: null,    // телефон не получил «стоп»: { address, until }
  phoneBuffers: false, // при обрыве связи телефон продолжает снимать и потом досылает (приложение 0.8+)
  notice: null,      // последнее пояснение с телефона: { text, at }
  disk: null,        // { freeBytes, minutes } — на сколько минут записи хватит места
  diskCheckedAt: -Infinity,
  diskWarned: false,
  // Что попросили у телефона: высота кадра (0 — старый телефон, запись из кадров JPEG) и сжатие (0 — H.264, 1 — H.265).
  request: { height: 0, codec: 0 },
};
let reports = readList(REPORTS_FILE);
let quitting = false;
const keepAwake = new system.KeepAwake(log, HTTP_PORT);

/** Значение команды MSG_PC_RECORD: действие, высота кадра, сжатие (см. Protocol.kt). */
const pcValue = (action) => action + pc.request.height * 256 + pc.request.codec * 16777216;

function pcInfo() {
  const ff = ffInfo || { ok: null };
  return {
    type: 'pc',
    state: pc.state,
    preparing: !!pc.preparing,
    phase: pc.phase,
    progress: Math.round(pc.progress * 100) / 100,
    startedAt: pc.startedAt,
    stats: pc.stats,
    lastSaved: pc.lastSaved,
    message: pc.message,
    reports,
    linkLost: !!pc.lostTimer,
    phoneBuffers: pc.phoneBuffers && !link.cameraClosed,
    disk: pc.disk,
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

function pcSetState(state) {
  pc.state = state;
  keepAwake.set(state !== 'idle');
  broadcastPc();
}

/** Сообщение, которое не пропадёт само: его увидят и в окне, открытом позже, пока не закроют. */
function report(reason, text, saved) {
  const id = reports.reduce((max, r) => Math.max(max, r.id || 0), 0) + 1;
  const file = (saved && saved.file) || '';
  reports = [...reports, {
    id, at: Date.now(), reason, text, file, name: path.basename(file), durationSec: (saved && saved.durationSec) || 0,
  }].slice(-10);
  writeList(REPORTS_FILE, reports);
}

// Список идущих записей на диске — на случай внезапного выключения.
let active = readList(ACTIVE_FILE).filter((j) => typeof j.mkv === 'string' && path.isAbsolute(j.mkv));
function rememberActive(job) {
  active = [...active.filter((j) => j.mkv !== job.mkv), job].slice(-20);
  writeList(ACTIVE_FILE, active);
}
async function forgetActive(mkv) {
  // Не удалось ни собрать, ни переименовать, или диск отключили — попробуем при следующем запуске.
  if (await exists(mkv) || !await exists(path.dirname(mkv))) return;
  active = active.filter((j) => j.mkv !== mkv);
  writeList(ACTIVE_FILE, active);
}

/** Сколько занимает минута записи вместе со звуком, МБ. */
const MB_PER_MIN = { h264: { 720: 39, 1080: 76 }, hevc: { 720: 24, 1080: 46 } };
/** Столько не занимаем: без свободного места плохо работает и сама Windows. */
const DISK_RESERVE_BYTES = 300e6;
const DISK_LOW_MIN = 10;

/** На сколько минут записи хватит места. @return минуты (дробные) или null, если узнать не удалось. */
async function checkDisk() {
  const rec = pc.recorder;
  const free = await system.freeBytes(rec ? rec.dir : recordDir());
  if (free === null || !Number.isFinite(free)) { pc.disk = null; return null; }
  const used = rec ? rec.fileBytes : 0;
  // Через полминуты записи уже видно, как быстро растёт файл на самом деле.
  const seconds = rec ? rec.stats().seconds : 0;
  const perSec = seconds > 30 && used ? used / seconds
    : MB_PER_MIN[pc.request.codec ? 'hevc' : 'h264'][pc.request.height === 720 ? 720 : 1080] * 1e6 / 60;
  // После остановки из записанного собирается MP4, и на него нужно ещё столько же места.
  const minutes = Math.max(0, (free - used - DISK_RESERVE_BYTES) / 2 / perSec / 60);
  pc.disk = { freeBytes: free, minutes: Math.floor(minutes) };
  return minutes;
}

/** «120 МБ», «1,5 ГБ». */
const sizeText = (bytes) => (bytes < 1e9 ? `${Math.round(bytes / 1e6)} МБ` : `${(bytes / 1e9).toFixed(1).replace('.', ',')} ГБ`);

/** Почему сейчас нельзя начать запись на компьютер (пусто — можно). */
function pcRefusal() {
  if (quitting) return 'Программа закрывается.';
  if (link.state !== 'connected' || !lastStatus) return 'Телефон не подключён.';
  if (!has(phone.FLAG_REMOTE)) return 'Обновите приложение на телефоне до версии 0.2 — старая версия не умеет записывать на компьютер.';
  if (has(phone.FLAG_SAVING)) return 'Телефон ещё сохраняет своё видео. Подождите несколько секунд и попробуйте снова.';
  if (has(phone.FLAG_RECORDING) || has(phone.FLAG_RECORDING_STARTING)) {
    return 'Телефон уже записывает видео в свою память. Сначала остановите эту запись.';
  }
  if (has(phone.FLAG_PC_RECORDING) || has(phone.FLAG_PC_STARTING)) {
    return 'Телефон уже передаёт запись на другой компьютер. Сначала остановите её там.';
  }
  return '';
}

async function pcStart(opts = {}) {
  if (pc.state !== 'idle' || pc.preparing) return;
  let refusal = pcRefusal();
  if (refusal) { warn(refusal); return; }
  const attempt = {};
  pc.preparing = attempt;
  broadcastPc();
  let problem = '';
  try {
    problem = await pcPrepare();
  } finally {
    if (pc.preparing === attempt) pc.preparing = null;
    else problem = null; // пока проверяли, запись отменили
  }
  if (problem === null) return;
  refusal = problem || pcRefusal();
  if (refusal) { broadcastPc(); warn(refusal); return; }

  // Телефон 0.6+ сам сжимает видео в 720p или Full HD (H.264 или H.265); старый присылает кадры JPEG.
  if (has(phone.FLAG_H264)) {
    const height = Number(opts.quality) === 720 ? 720 : 1080;
    const hevc = opts.codec === 'hevc';
    if (hevc && !has(phone.FLAG_HEVC)) warn('Телефон не умеет сжимать видео в H.265 — запись пойдёт в H.264.');
    pc.request = { height, codec: hevc && has(phone.FLAG_HEVC) ? 1 : 0 };
  } else {
    pc.request = { height: 0, codec: 0 };
  }
  pc.message = '';
  pc.stats = null;
  pc.stopOwed = null;
  pc.sound = has(phone.FLAG_AUDIO);
  pc.early = { config: [], frames: [], audio: [] };
  pc.askedAt = clock();
  pcSetState('starting');
  // Телефон подаст сигнал, перестроит камеру и через ~0,7 с начнёт передавать видео и звук.
  link.sendCommand(phone.MSG_PC_RECORD, pcValue(1));
  pc.waitTimer = setTimeout(() => {
    if (pc.state === 'starting') pcCancelStart('Телефон не ответил на команду записи. Попробуйте ещё раз.');
  }, TIMES.pcStart);
}

/** Проверки, которые требуют времени: есть ли FFmpeg, можно ли писать в папку, хватит ли места. @return текст или ''. */
async function pcPrepare() {
  let ff = await ffmpegKnown;
  if (!ff.ok) ff = await ffmpegInfo(true); // могли установить, пока программа работала
  if (!ff.ok) return `${ff.error} Установите FFmpeg (например: winget install Gyan.FFmpeg) или укажите путь к ffmpeg.exe в настройках записи.`;
  if (!config.recordDir && !config.videosDir) await videosKnown;
  const dir = recordDir();
  const problem = await system.folderProblem(dir);
  if (problem) return `Нельзя записывать в папку «${dir}»: ${problem}. Выберите другую папку в настройках записи.`;
  pc.diskWarned = false;
  const minutes = await checkDisk();
  if (minutes !== null && minutes < 1) {
    return `На диске с папкой «${dir}» свободно только ${sizeText(pc.disk.freeBytes)} — записывать некуда. Освободите место или выберите другую папку.`;
  }
  return '';
}

function pcCancelStart(message) {
  clearTimeout(pc.waitTimer);
  pc.early = null;
  pcTellPhoneToStop();
  pc.message = message || '';
  pcSetState('idle');
}

/** «Стоп» до телефона не дошёл — скажем, когда он вернётся: иначе он ещё полминуты снимал бы ни для кого. */
function pcOweStop() {
  pc.stopOwed = { address: `${link.host}:${link.port}`, until: clock() + TIMES.pcStopOwed };
}

/** «Стоп» телефону. @return false — связи нет */
function pcTellPhoneToStop() {
  if (link.sendCommand(phone.MSG_PC_RECORD, 0)) return true;
  pcOweStop();
  return false;
}

/**
 * Телефон мог начать передачу чуть раньше, чем сообщил о записи. Параметры кодека приходят один раз,
 * и без них не раскодировать всё остальное, — поэтому храним их и кадры, начиная с последнего ключевого.
 */
function pcKeepEarly(v) {
  if (v.frameFlags & phone.VIDEO_CONFIG) { pc.early.config.push(v); pc.early.frames = []; } // с них начинается новое видео
  else if (v.frameFlags & phone.VIDEO_KEY) pc.early.frames = [v];
  else if (pc.early.frames.length) pc.early.frames.push(v);
}

function pcNewRecorder(mode) {
  const rec = new PcRecorder({ ff: ffInfo, dir: recordDir(), withAudio: pc.sound, log, mode, freeBytes: system.freeBytes });
  rec.on('stats', (s) => { if (pc.recorder === rec) pc.stats = s; });
  rec.on('warning', (text) => warn(text));
  rec.on('file', rememberActive);
  rec.on('failed', (text) => {
    log('recorder failed', text);
    if (pc.recorder !== rec) return;
    pc.message = text;
    if (pc.tail) pc.tail.done('ffmpeg failed');
    else pcStop('failed');
  });
  log('pc recording ->', rec.finalPath, mode, JSON.stringify(pc.request));
  return rec;
}

/** Телефон сообщил, что запись идёт. */
function pcBegin(flags) {
  clearTimeout(pc.waitTimer);
  const mode = (flags & phone.FLAG_PC_VIDEO) ? 'video' : 'jpeg';
  const now = clock();
  pc.startedAt = Date.now();
  pc.phoneSeenAt = now;
  pc.watchFrom = now;
  pc.backAt = 0;
  pc.quietWarned = false;
  pc.otherModeSince = 0;
  pc.sizeChecked = false;
  pc.diskCheckedAt = -Infinity;
  pc.parts = [];
  pc.phoneBuffers = (flags & phone.FLAG_PC_RESUME) !== 0;
  pc.recorder = pcNewRecorder(mode);
  const early = pc.early;
  pc.early = null;
  for (const v of [...early.config, ...early.frames]) pc.recorder.addVideo(v);
  for (const a of early.audio) pc.recorder.addAudio(a);
  pcSetState('recording');
}

/** Телефон начал передавать видео в другом виде: продолжаем в новом файле, прежний дописываем в фоне. */
function pcNextPart(mode) {
  const old = pc.recorder;
  pc.recorder = pcNewRecorder(mode);
  pc.watchFrom = clock();
  pc.otherModeSince = 0;
  pc.parts.push(track(pcFinishFile(old)));
  warn(mode === 'jpeg'
    ? 'Телефон перешёл на упрощённую запись (картинками). Она продолжается в новом файле, качество ниже. Для обычной остановите запись и начните заново.'
    : 'Телефон начал передавать видео в другом виде — запись продолжается в новом файле.');
}

/** Дописывает файл. Что бы ни случилось, возвращает результат: { ok, file, durationSec, warning, error }. */
async function pcFinishFile(rec) {
  let res;
  try {
    res = await rec.stop();
  } catch (e) {
    log('recorder stop', e.stack || e);
    res = { ok: false, error: `Не удалось сохранить запись: ${e.message}` };
  }
  await forgetActive(rec.tmpPath);
  log('pc recording saved:', JSON.stringify(res));
  return res;
}

/** Состояние телефона, пока мы записываем. */
function pcPhoneStatus(msg, flags) {
  const now = clock();
  // Пока телефон готовится, этот флаг значит «микрофон разрешён», а во время записи — «микрофон работает».
  if (flags & phone.FLAG_AUDIO) pc.sound = true;
  if (flags & phone.FLAG_PC_RECORDING) {
    pc.phoneSeenAt = now;
    if (pc.state === 'starting') pcBegin(flags);
    // Приложение перезапустили, а камера не успела открыться: телефон 0.6–0.7 тогда присылает не видео, а картинки.
    const other = pc.recorder && pc.recorder.mode === 'video' && !(flags & phone.FLAG_PC_VIDEO);
    if (!other) pc.otherModeSince = 0;
    else if (!pc.otherModeSince) pc.otherModeSince = now;
  } else if (pc.tail && !pc.tail.marked && (msg === phone.MSG_FRAME || msg === phone.MSG_STATUS)) {
    // Картинку и состояние телефон 0.6–0.7 отправляет, только когда вся запись уже передана.
    if (!pc.tail.clearAt) pc.tail.clearAt = now;
  }
}

/** Отметка телефона 0.8+: запись передана целиком. */
function pcVideoEnd() {
  // Телефон записывает, а у нас ещё ни одного кадра — это конец прошлой записи, задержавшийся в пути.
  if (has(phone.FLAG_PC_RECORDING) && !(pc.recorder && pc.recorder.frames)) return;
  if (pc.tail) pc.tail.done('end mark', true);
  else if (pc.state === 'recording') pcStop('phone', true);
}

/**
 * Остановленный телефон ещё досылает то, что не успел передать по медленной сети: принимаем.
 * Обещание выполняется, когда остаток получен или ждать больше нечего.
 */
function pcReceiveTail() {
  if (link.state !== 'connected') return Promise.resolve();
  return new Promise((resolve) => {
    const from = clock();
    const tail = { marked: has(phone.FLAG_PC_RESUME), mediaAt: from, clearAt: 0, done: null };
    const quiet = tail.marked ? TIMES.tailQuietMarked : TIMES.tailQuiet;
    let tickAt = from;
    const timer = setInterval(() => {
      const now = clock();
      if (now - tickAt > 1000) tail.mediaAt = now; // «замирал» компьютер: пришедшее ещё не прочитано
      tickAt = now;
      // После отметки «запись остановлена» ещё чуть-чуть ждём последние кадры из кодировщика.
      if (tail.clearAt && now - Math.max(tail.clearAt, tail.mediaAt) > 300) tail.done('queue empty', true);
      else if (now - tail.mediaAt > quiet) tail.done('silence');
      else if (now - from > TIMES.tailTotal) tail.done('time limit');
    }, 100);
    tail.done = (why, whole = false) => {
      if (pc.tail !== tail) return;
      pc.tail = null;
      clearInterval(timer);
      log(`tail received in ${Math.round(clock() - from)} ms:`, why);
      if (!whole) { pc.tailCut = true; pcOweStop(); } // связь уже не работала, когда мы просили остановиться
      resolve();
    };
    pc.tail = tail;
  });
}

/** Причины, при которых ждать остаток записи незачем: телефона нет на связи или FFmpeg уже не работает. */
const NO_TAIL = new Set(['lost', 'disconnected', 'slept', 'failed']);

/**
 * Останавливает запись. Обещание выполняется, когда телефон больше не нужен (остаток записи получен);
 * сборка MP4 после этого продолжается сама — её окончания ждёт allFinished().
 * @param whole всё снятое уже передано
 */
function pcStop(reason, whole = false) {
  if (pc.preparing) { pc.preparing = null; broadcastPc(); } // запись отменили раньше, чем она началась
  if (pc.state === 'starting') { pcCancelStart(''); return Promise.resolve(); }
  if (pc.state !== 'recording') return pc.released;
  log('pc recording stopping:', reason);
  clearTimeout(pc.lostTimer);
  pc.lostTimer = null;
  const told = whole || pcTellPhoneToStop(); // телефон перестанет снимать и подаст сигнал
  pc.tailCut = !told && pc.phoneBuffers; // снятое без связи осталось на телефоне
  pc.phase = 'receiving';
  pc.progress = 0;
  pc.released = told && !whole && !NO_TAIL.has(reason) ? pcReceiveTail() : Promise.resolve();
  pcSetState('saving');
  track(pc.released.then(() => pcSave(reason)).catch((e) => {
    log('pc save', e.stack || e);
    pc.message = 'Не удалось сохранить запись. Подробности — в журнале программы.';
    pc.recorder = null;
    pc.phase = '';
    pcSetState('idle');
  }));
  return pc.released;
}

/** Что сказать о записи, которую остановил не человек. */
const PC_STOPPED = {
  lost: 'Связь с телефоном потеряна — запись остановлена.',
  disconnected: 'Телефон отключили — запись остановлена.',
  slept: 'Компьютер уснул во время записи, и телефон перестал снимать.',
  phone: 'Телефон прекратил запись на компьютер.',
  novideo: 'Видео с телефона не приходит — запись остановлена.',
  disk: 'На диске почти не осталось места — запись остановлена.',
  'window closed': 'Окно программы закрыли во время записи — запись остановлена.',
  quit: 'Программу закрыли во время записи — запись остановлена.',
  crash: 'В программе произошла ошибка — запись остановлена.',
};
/** Остановку выбрал сам человек: сообщать о ней отдельно незачем. */
const BY_HAND = new Set(['user', 'reconnect']);

const savedText = (r) => `Сохранено: «${path.basename(r.file)}» (${inWords(r.durationSec * 1000)}).`;

/** Собирает файл (или файлы) записи и сообщает результат. */
async function pcSave(reason) {
  const rec = pc.recorder;
  const failure = pc.message; // если FFmpeg завершился сам, здесь причина
  pc.recorder = null;
  pc.phase = 'muxing';
  broadcastPc();
  rec.on('progress', (part) => { pc.progress = part; });
  const results = await Promise.all([...pc.parts, pcFinishFile(rec)]);
  const saved = results.filter((r) => r && r.ok);
  const last = saved[saved.length - 1];

  const text = [];
  if (failure) text.push(`Запись прервалась. ${failure}`);
  if (PC_STOPPED[reason]) text.push(PC_STOPPED[reason]);
  if (pc.tailCut && !NO_TAIL.has(reason)) text.push('Конец записи с телефона не пришёл: связь прервалась.');
  // Телефон обычно тут же объясняет, что случилось; давнее пояснение к делу не относится.
  const explained = pc.notice && pc.notice.at > Math.max(pc.askedAt, clock() - 60000);
  if ((reason === 'phone' || reason === 'novideo') && explained) text.push(`Сообщение телефона: «${pc.notice.text}»`);
  if (saved.length > 1) text.push(`Запись получилась из нескольких файлов: ${saved.map((r) => `«${path.basename(r.file)}»`).join(', ')}.`);
  // О пустой части, если остальные сохранились, говорить незачем.
  for (const r of saved.length ? saved : results) if (r.warning || r.error) text.push(r.warning || r.error);

  pc.message = text.join(' ');
  if (last) pc.lastSaved = { file: last.file, durationSec: last.durationSec, files: saved.map((r) => r.file), at: Date.now() };
  // Человек мог этого не видеть — запомним, чтобы показать и в окне, открытом позже.
  if (!BY_HAND.has(reason) || (pc.message && !clients.size)) report(reason, [pc.message, last ? savedText(last) : ''].filter(Boolean).join(' '), last);
  pc.phase = '';
  pcSetState('idle');
  checkDisk().then(broadcastPc); // сколько места осталось; ждать ответа диска незачем — файл уже сохранён
}

/** Связь с телефоном изменилась. */
function pcLinkState(state) {
  if (state === 'connected') return; // что делать, решим, когда узнаем, что умеет телефон (pcLinkBack)
  if (pc.tail) pc.tail.done('link lost');
  if (pc.state === 'starting') {
    pcCancelStart('Связь с телефоном прервалась — запись не началась.');
  } else if (pc.state === 'recording' && state === 'idle') {
    pcStop('disconnected');
  } else if (pc.state === 'recording' && !pc.lostTimer) {
    pc.lostTimer = setTimeout(() => pcStop('lost'), TIMES.pcLost);
    broadcastPc();
  }
}

/** Первое сообщение телефона после подключения. */
function pcLinkBack(flags) {
  if (pc.state === 'recording') {
    // Продолжаем ту же запись. Новый телефон досылает всё, чего у нас нет; у старого пропуск останется —
    // он заполнится последним кадром и тишиной, а видео продолжится с ближайшего ключевого кадра.
    const now = clock();
    clearTimeout(pc.lostTimer);
    pc.lostTimer = null;
    pc.phoneSeenAt = now;
    pc.watchFrom = now;
    pc.backAt = now;
    pc.otherModeSince = 0;
    pc.phoneBuffers = (flags & phone.FLAG_PC_RESUME) !== 0;
    if (pc.phoneBuffers) link.sendCommand(phone.MSG_PC_RESUME, pc.recorder.resumePoint());
    else pc.recorder.markGap();
    link.sendCommand(phone.MSG_PC_RECORD, pcValue(2));
    warn(pc.phoneBuffers
      ? 'Связь с телефоном восстановлена — он досылает то, что снял за это время.'
      : 'Связь с телефоном восстановлена — запись на компьютер продолжается.');
    broadcastPc();
    return;
  }
  const owed = pc.stopOwed;
  pc.stopOwed = null;
  if (owed && clock() < owed.until && owed.address === `${link.host}:${link.port}` && (flags & phone.FLAG_REMOTE)) {
    log('telling the phone to stop the abandoned recording');
    link.sendCommand(phone.MSG_PC_RECORD, 0);
  }
}

/** Раз в секунду во время записи: идёт ли она на самом деле. */
function pcWatch() {
  const now = clock();
  if (now - pc.diskCheckedAt >= TIMES.disk) { pc.diskCheckedAt = now; pcWatchDisk(); }
  if (link.state !== 'connected') return;
  if (now - pc.phoneSeenAt > TIMES.pcPhoneGone) { pcStop('phone'); return; }
  const rec = pc.recorder;
  if (pc.otherModeSince && now - pc.otherModeSince > TIMES.pcOtherMode && now - rec.lastFrameAt > TIMES.pcOtherMode) {
    pcNextPart('jpeg');
    return;
  }
  const quiet = now - Math.max(rec.lastFrameAt, pc.watchFrom);
  if (quiet <= TIMES.pcNoVideo) { pc.quietWarned = false; return; }
  // После возвращения телефон отказался продолжать (например, уже записывает для другого компьютера).
  const refused = pc.backAt && pc.notice && pc.notice.at >= pc.backAt && rec.lastFrameAt < pc.backAt;
  if (refused) { pcStop('phone'); return; }
  if (!rec.frames && !pc.parts.length && quiet > TIMES.pcNeverVideo) { pcStop('novideo'); return; }
  if (pc.quietWarned) return;
  pc.quietWarned = true;
  warn('Видео с телефона не приходит — на компьютер сейчас ничего не записывается. Проверьте, что на телефоне открыт экран камеры, или остановите запись и начните заново.');
}

/** Место на диске кончается: предупреждаем заранее, а запись останавливаем, пока её ещё можно сохранить. */
async function pcWatchDisk() {
  const rec = pc.recorder;
  const minutes = await checkDisk();
  if (minutes === null || pc.recorder !== rec || pc.state !== 'recording') return;
  if (minutes <= 0) {
    pcStop('disk');
  } else if (minutes < DISK_LOW_MIN && !pc.diskWarned) {
    pc.diskWarned = true;
    warn(`На диске осталось мало места: примерно на ${Math.max(1, Math.floor(minutes))} мин записи. Когда оно кончится, запись остановится и сохранится.`);
  }
}

let recovery = null;
/** Записи, прерванные выключением программы или компьютера: один раз после запуска собираем из них MP4. */
function recoverInterrupted() {
  if (!recovery && !quitting) recovery = track(recoverAll(ffInfo));
}

async function recoverAll(ff) {
  await videosKnown;
  const jobs = [...active];
  for (const mkv of await unfinishedFiles(recordDir())) if (!jobs.some((j) => j.mkv === mkv)) jobs.push({ mkv });
  for (const job of jobs) {
    let res = null;
    try {
      res = await recoverFile(ff, job, { log, freeBytes: system.freeBytes });
    } catch (e) {
      log('recovery', job.mkv, e.stack || e);
    }
    await forgetActive(job.mkv);
    if (!res) continue;
    log('recovered', JSON.stringify(res));
    const seconds = Math.round(res.seconds);
    report('recovered', [
      'Прошлая запись прервалась: программа или компьютер неожиданно выключились. То, что успело записаться, сохранено:',
      `«${path.basename(res.file)}»${seconds ? ` (${inWords(seconds * 1000)})` : ''}.`, res.note,
    ].filter(Boolean).join(' '), { file: res.file, durationSec: seconds });
    if (pc.state === 'idle') pc.message = reports[reports.length - 1].text;
    broadcastPc();
  }
}

/**
 * Непредвиденная ошибка. Сервер после неё ненадёжен, но идущую запись сначала сохраняем; завершимся потом, а программа
 * запуска сразу поднимет новый — открытое окно подключится к нему само и расскажет, что произошло.
 */
let failing = false;
async function onFatalError(e) {
  log('fatal error', (e && e.stack) || e);
  if (failing) return;
  failing = true;
  quitting = true;
  try {
    await pcStop('crash');
    await allFinished();
  } finally {
    // Ошибка могла случиться и сразу после запуска: тогда заново не запускаемся — получилось бы по кругу.
    if (clients.size && process.env.VSD_LAUNCHER && clock() > TIMES.revive) {
      try {
        const env = { ...process.env, VSD_PORT: String(HTTP_PORT) };
        spawn(process.env.VSD_LAUNCHER, ['--server-only'], { detached: true, stdio: 'ignore', env }).on('error', () => {}).unref();
      } catch (e2) { log('restart', e2.message); }
    }
    process.exit(1);
  }
}
process.on('uncaughtException', onFatalError);
// Не дождались ответа в каком-то побочном деле: записи это не мешает — только отмечаем в журнале.
process.on('unhandledRejection', (e) => log('unhandled rejection', (e && e.stack) || e));

function openInExplorer(args) {
  const failed = (e) => warn(`Не удалось открыть проводник: ${e.message}`);
  try {
    spawn('explorer.exe', args, { detached: true, stdio: 'ignore', windowsHide: false }).on('error', failed).unref();
  } catch (e) {
    failed(e);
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

/** Выбранная папка записей: сначала убеждаемся, что в неё можно записывать. */
async function useRecordDir(dir) {
  const problem = await system.folderProblem(dir);
  if (problem) { warn(`Нельзя использовать папку «${dir}»: ${problem}.`); return; }
  config.recordDir = dir;
  saveConfig(config);
  if (pc.state !== 'idle') warn('Эта запись сохранится в прежней папке, а следующие — в новой.');
  await checkDisk();
  broadcastPc();
}

// Номер последней просьбы подключиться или отключиться: пока телефон досылал остаток записи,
// могли попросить другое, и выполнять старую просьбу уже нельзя.
let linkWish = 0;
let pickingDir = false;

/** Подключиться к телефону и запомнить его. address — как его показывать человеку, key — ключ из QR-кода, если телефон его считал. */
async function connectTo(address, { host, port, key }) {
  config.lastHost = address;
  saveConfig(config);
  const wish = ++linkWish;
  await pcStop('reconnect');
  if (wish !== linkWish) return;
  link.hello = key ? `${HELLO}\n${key}` : HELLO; // по ключу телефон узнаёт, что его камеру навели именно на нас
  link.connect(host, port);
}

async function handleCommand(client, msg) {
  // Эти команды приходят по многу раз в секунду — журнал ими не засоряем.
  if (!['ack', 'zoom', 'overlaySet'].includes(msg.cmd)) log('command', JSON.stringify(msg));
  if (['torch', 'phoneRecord', 'overlaySet'].includes(msg.cmd) && !lastStatus) return warn('Телефон не подключён.');
  if (String(msg.cmd).startsWith('ticker')) await ffmpegKnown;
  switch (msg.cmd) {
    case 'ack':
      client.waitingAck = false;
      break;
    case 'connect': {
      const target = parseHost(msg.host);
      if (!target) { client.ws.sendJson({ type: 'warning', text: 'Неверный адрес. Пример: 192.168.1.23' }); return; }
      await connectTo(String(msg.host).trim(), target);
      break;
    }
    case 'disconnect': {
      const wish = ++linkWish;
      await pcStop('user');
      if (wish === linkWish) link.stop();
      break;
    }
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
    case 'zoom': { // увеличение × 100, если камера телефона это умеет
      const value = Math.round(Number(msg.value));
      if (!phoneInfo || !(phoneInfo.zoomMax > phoneInfo.zoomMin) || !Number.isFinite(value)) return;
      link.sendCommand(phone.MSG_ZOOM, Math.min(phoneInfo.zoomMax, Math.max(phoneInfo.zoomMin, value)));
      break;
    }
    case 'pcRecord':
      if (msg.on) await pcStart({ quality: msg.quality, codec: msg.codec }); else await pcStop('user');
      break;
    case 'setRecordDir': {
      const dir = String(msg.dir || '').trim().replace(/^"(.*)"$/, '$1');
      if (!dir || !path.isAbsolute(dir)) return warn('Укажите полный путь к папке, например D:\\Видео');
      await useRecordDir(dir);
      break;
    }
    case 'pickRecordDir': { // обычное окно Windows «Выберите папку»
      if (pickingDir) return;
      pickingDir = true;
      try {
        const dir = await system.pickFolder(recordDir());
        if (dir) await useRecordDir(dir);
      } finally {
        pickingDir = false;
      }
      break;
    }
    case 'setFfmpeg': {
      const p = String(msg.path || '').trim().replace(/^"(.*)"$/, '$1');
      config.ffmpegPath = p || undefined;
      saveConfig(config);
      const ff = await detectFfmpeg();
      if (!ff.ok) warn(ff.error);
      break;
    }
    case 'openReleases': // в обычном браузере; других адресов окно открыть не может
      openInExplorer([RELEASES_URL]);
      break;
    case 'openRecordDir':
      await fs.promises.mkdir(recordDir(), { recursive: true }).catch(() => { /* покажем ошибку проводника */ });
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
    case 'showSaved': {
      // Последний сохранённый файл или файл из сообщения (id) — произвольные пути окно открывать не может.
      const what = msg.id ? reports.find((r) => r.id === msg.id) : pc.lastSaved;
      if (!what || !what.file) return;
      if (!await exists(what.file)) return warn(`Файла «${path.basename(what.file)}» уже нет в папке — его переместили или удалили.`);
      openInExplorer([`/select,${what.file}`]);
      break;
    }
    case 'closeReport':
      reports = reports.filter((r) => r.id !== msg.id);
      writeList(REPORTS_FILE, reports);
      broadcastPc();
      break;
  }
}

function onClientOpen(ws) {
  const client = { ws, waitingAck: false, sentAt: 0 };
  clients.add(client);
  clearTimeout(releaseTimer);
  clearTimeout(exitTimer);
  if (DISCOVERY || process.env.VSD_TEST_PAIR) discovery.start({ quiet: !DISCOVERY });
  log('window connected, total', clients.size);
  checkHevcPlayback();
  // Папку для записей создаём сразу, чтобы её можно было найти и открыть ещё до первой записи.
  videosKnown
    .then(() => fs.promises.mkdir(recordDir(), { recursive: true }).catch((e) => log('record dir', e.message)))
    .then(checkDisk).then(broadcastPc);

  ws.sendJson({
    type: 'hello',
    version: VERSION,
    lastHost: config.lastHost || '',
    state: link.state,
    detail: link.detail,
    host: link.host,
    closed: link.cameraClosed,
    met: link.wasConnected,
    phones: discovery.list,
    status: lastStatus,
    computer: os.hostname(),
  });
  ws.sendJson(pcInfo());
  ws.sendJson(overlayInfo());
  ws.sendJson(pairInfo());
  if (phoneInfo) ws.sendJson(phoneInfoMessage());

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
      await pcStop('window closed');
      if (clients.size) return; // пока телефон досылал остаток, окно открыли снова
      link.stop();
      discovery.stop();
    }, TIMES.release);
    if (EXIT_WHEN_IDLE) scheduleExit(TIMES.exitIdle);
  });
}

function scheduleExit(ms) {
  clearTimeout(exitTimer);
  exitTimer = setTimeout(() => {
    if (clients.size) return;
    if (pc.state !== 'idle' || unfinished.size) { scheduleExit(2000); return; } // сначала дописываем файлы
    if (tk.job) { scheduleExit(2000); return; } // и дожидаемся бегущей строки в готовом видео
    log('no windows, exiting');
    process.exit(0);
  }, ms);
}

// Раз в секунду — время и состояние записи на компьютер.
let tickAt = clock();
setInterval(() => {
  const now = clock();
  const pause = now - tickAt;
  tickAt = now;
  if (pc.state !== 'recording' && pc.state !== 'saving') return;
  if (pause > TIMES.pcSlept && pc.state === 'recording') {
    // Компьютер спал, и телефон давно перестал снимать. «Продолжить» значило бы снова включить съёмку без ведома
    // человека, а в видео получить неподвижную картинку на всё время сна.
    pcStop('slept');
    pcOweStop();
  } else if (pause > 3000) {
    // Сервер «замирал» (короткий сон, не ответивший диск): то, что телефон прислал за это время, ещё не
    // прочитано, и по часам кажется, будто он пропал.
    pc.phoneSeenAt = now;
    pc.watchFrom = now;
  } else if (pc.state === 'recording') {
    pcWatch();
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

/** Обращаются к нашему адресу, а не к чужому имени, которое кто-то направил на этот компьютер. */
const ourHost = (req) => allowedOrigins.has(`http://${String(req.headers.host || '').toLowerCase()}`);

/** Адрес запроса; null — в нём бессмыслица («//», «http://» и подобное сервер ронять не должны). */
function parseUrl(req) {
  try { return new URL(`http://localhost${req.url.startsWith('/') ? req.url : '/'}`); } catch { return null; }
}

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
  try {
    serveHttp(req, res);
  } catch (e) { // неудачный запрос — не повод прерывать запись
    log('http', e.stack || e);
    try { res.writeHead(500).end(); } catch { /* ответ уже начат */ }
  }
});

function serveHttp(req, res) {
  if (!ourHost(req)) { res.writeHead(403).end(); return; }
  const url = parseUrl(req);
  if (!url) { res.writeHead(400).end(); return; }
  // Программу запускают снова, а сервер как раз собирался завершиться: даём окну время открыться.
  if (EXIT_WHEN_IDLE && !clients.size && (url.pathname === '/' || url.pathname === '/api/ping')) scheduleExit(TIMES.firstWindow);
  if (url.pathname === '/api/quit') {
    // Программа запуска останавливает сервер перед обновлением или удалением программы.
    if (req.method !== 'POST' || !fromOurWindow(req, true)) { res.writeHead(403).end(); return; }
    sendJsonRes(res, 200, { ok: true });
    quitServer().catch((e) => { log('quit', e.stack || e); process.exit(0); });
    return;
  }
  if (url.pathname === '/api/ticker/run') {
    ffmpegKnown.then(() => tickerRun(req, res)).catch((e) => { log('ticker http', e.stack || e); try { res.writeHead(500).end(); } catch { /* */ } });
    return;
  }
  if (url.pathname.startsWith('/api/overlay/')) {
    overlayHttp(req, res, url).catch((e) => { log('overlay http', e.stack || e); try { res.writeHead(500).end(); } catch { /* */ } });
    return;
  }
  if (url.pathname === '/api/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    // saving — и когда в фоне ещё дописывается прошлая запись: завершать программу рано.
    const recording = pc.state === 'idle' && unfinished.size ? 'saving' : pc.state;
    res.end(JSON.stringify({ app: 'vsd-monitor', version: VERSION, windows: clients.size, recording, ticker: !!tk.job }));
    return;
  }
  let rel;
  try { rel = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname); } catch { res.writeHead(400).end(); return; }
  if (rel.includes('\0')) { res.writeHead(400).end(); return; }
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Не найдено'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      // Чужая страница не может показать наше окно внутри себя и подсунуть его кнопки под щелчок.
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'",
    });
    res.end(data);
  });
}

// Обычные 5 секунд иногда кончались ровно тогда, когда окно отправляло следующий запрос, и он терялся.
server.keepAliveTimeout = 60000;

server.on('upgrade', (req, socket) => {
  // С этой минуты за соединение отвечаем мы: без обработчика его внезапный обрыв завершил бы сервер.
  socket.on('error', () => socket.destroy());
  const url = parseUrl(req);
  // Защита: подключаться к серверу может только наше окно, а не чужие сайты в браузере.
  if (!url || url.pathname !== '/ws' || !ourHost(req) || !allowedOrigins.has(req.headers.origin)) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    setTimeout(() => socket.destroy(), 1000).unref();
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
  detectFfmpeg();
  // Если окно так и не открылось — не висим в фоне вечно.
  if (EXIT_WHEN_IDLE) scheduleExit(TIMES.firstWindow);
});

// Ctrl+C или закрытое окно терминала, из которого программу запустили: сначала дописываем файлы.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { quitServer().catch(() => process.exit(0)); });
