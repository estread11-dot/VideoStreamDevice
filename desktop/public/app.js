'use strict';
// Окно «Монитор камеры». Получает от локального сервера кадры (JPEG) и состояние телефона,
// управляет подсветкой и записью (на телефон или на компьютер).

const F = {
  RECORDING: 1, AUDIO: 2, FALLBACK: 4, TORCH: 8, HAS_FLASH: 16, RECORDING_STARTING: 32,
  ORIENTATION_MISMATCH: 64, REMOTE: 128, PC_RECORDING: 256, PC_STARTING: 512, CAMERA_READY: 1024,
  H264: 2048, PC_VIDEO: 4096, HEVC: 8192, OVERLAY: 16384, SAVING: 32768,
};
/** Примерный размер файла (видео + звук), МБ за минуту записи. */
const MB_PER_MIN = { h264: { 720: 39, 1080: 76 }, hevc: { 720: 24, 1080: 46 } };

const $ = (id) => document.getElementById(id);
const canvas = $('view');
const ctx = canvas.getContext('2d');
const ui = {
  connect: $('connect'), connectState: $('connectState'), phones: $('phones'), searching: $('searching'),
  manual: $('manual'), host: $('host'), about: $('about'),
  statusLine: $('status'), statusText: $('statusText'), btnTheme: $('btnTheme'), themeMenu: $('themeMenu'),
  btnSide: $('btnSide'), btnFull: $('btnFull'), btnExitFull: $('btnExitFull'), btnDisconnect: $('btnDisconnect'),
  stage: $('stage'), side: $('side'), mirror: $('mirror'), recTime: $('recTime'), recStats: $('recStats'),
  phoneInfo: $('phoneInfo'), phoneBattery: $('phoneBattery'), phoneCharge: $('phoneCharge'), phoneChargeBar: $('phoneChargeBar'),
  phoneSpace: $('phoneSpace'), phoneMinutes: $('phoneMinutes'), phoneHot: $('phoneHot'),
  zoomGroup: $('zoomGroup'), zoomOut: $('zoomOut'), zoomValue: $('zoomValue'), zoomIn: $('zoomIn'),
  btnTorch: $('btnTorch'), recGroup: $('recGroup'), btnRec: $('btnRec'),
  destButtons: [...document.querySelectorAll('[data-dest]')],
  pcPanel: $('pcPanel'), destInfo: $('destInfo'), pcOnly: $('pcOnly'),
  pcDir: $('pcDir'), pcDisk: $('pcDisk'), pcFfmpeg: $('pcFfmpeg'), btnOpenDir: $('btnOpenDir'),
  btnChangeDir: $('btnChangeDir'), btnTypeDir: $('btnTypeDir'), btnFfmpeg: $('btnFfmpeg'), oldPhone: $('oldPhone'),
  pcOptions: $('pcOptions'), codecGroup: $('codecGroup'), pcSize: $('pcSize'), pcHint: $('pcHint'),
  qualityButtons: [...document.querySelectorAll('[data-quality]')],
  codecButtons: [...document.querySelectorAll('[data-codec]')],
  recFrame: $('recFrame'), recBadge: $('recBadge'), orientWarn: $('orientWarn'), notice: $('notice'),
  btnStopSeek: $('btnStopSeek'), pairBox: $('pairBox'), pairCode: $('pairCode'), pairPath: $('pairPath'),
  messages: $('messages'), messagesHome: $('messagesHome'), reports: $('reports'), btnReleases: $('btnReleases'),
  toast: $('toast'), toastText: $('toastText'), toastShow: $('toastShow'), toastClose: $('toastClose'),
};

const st = {
  ws: null,
  serverOk: false,
  openedAt: performance.now(),
  autoConnectTried: false,
  wasLinked: false,       // программа пропала, когда телефон был подключён: вернётся — подключимся снова
  interrupted: false,     // программа пропала посреди записи на компьютер
  link: 'idle', detail: '', host: '',
  closed: false,          // телефон в сети, но экран камеры на нём закрыт
  met: false,             // с этим телефоном связь уже была
  about: '',              // компьютер и версия программы — для нижней строки экрана подключения
  status: null,
  phone: null,            // заряд, место, увеличение (телефон с приложением 0.8+)
  wasIdle: true,          // до этого ничего не записывалось
  phoneRecording: false,  // перед обрывом связи телефон записывал в свою память
  otherPcAt: 0,           // с какого времени телефон передаёт запись другому компьютеру
  pc: { state: 'idle' },
  reportsKey: '', lastReport: 0, // какие сообщения о записях уже на экране и когда пришло последнее
  bitmap: null, rotation: 0,
  hasFrame: false, lastFrameAt: 0, connectedAt: 0,
  frames: 0, fps: 0, fpsAt: performance.now(),
  warning: '', warningUntil: 0,
  toastTimer: null, lastSavedAt: 0, lastPcMessage: '',
};

function storageGet(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } }
function storageSet(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } }

ui.mirror.checked = storageGet('mirror', '0') === '1';
let dest = storageGet('dest', 'phone') === 'pc' ? 'pc' : 'phone';
let quality = storageGet('quality', '1080') === '720' ? 720 : 1080;
let codec = storageGet('codec', 'h264') === 'hevc' ? 'hevc' : 'h264';

const flags = () => (st.link === 'connected' && st.status ? st.status.flags : 0);
const hasFlag = (f) => (flags() & f) !== 0;

// ---------------- Звуковые сигналы ----------------

const chimes = {
  ctx: null, buffers: {},
  async init() {
    if (this.ctx) return;
    try {
      this.ctx = new AudioContext();
      for (const name of ['start', 'stop']) {
        const data = await (await fetch(`sounds/chime_${name}.wav`)).arrayBuffer();
        this.buffers[name] = await this.ctx.decodeAudioData(data);
      }
    } catch { /* без звука */ }
  },
  play(name) {
    const b = this.buffers[name];
    if (!this.ctx || !b) return;
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    const src = this.ctx.createBufferSource();
    const gain = this.ctx.createGain();
    gain.gain.value = 0.6;
    src.buffer = b;
    src.connect(gain).connect(this.ctx.destination);
    src.start();
  },
};
chimes.init();
// Браузер разрешает звук только после первого действия пользователя в окне.
['pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, () => {
  if (chimes.ctx && chimes.ctx.state === 'suspended') chimes.ctx.resume().catch(() => {});
}, { passive: true }));

// ---------------- Связь с локальным сервером ----------------

function openSocket() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  st.ws = ws;
  ws.onopen = () => {
    st.serverOk = true;
    render();
    // Сервер перезапустился, а панель надписей открыта — он должен об этом знать.
    if (typeof overlayPanel !== 'undefined') overlayPanel.onReconnect();
  };
  ws.onclose = () => {
    if (st.serverOk) {
      st.wasLinked = st.link !== 'idle';
      st.interrupted = st.pc.state !== 'idle';
    }
    st.serverOk = false;
    st.ws = null;
    // Что с телефоном и записью, знала только программа: прежнее состояние — уже неправда.
    st.link = 'idle'; st.status = null; st.phone = null; st.phoneRecording = false;
    st.pc = { ...st.pc, state: 'idle', preparing: false, linkLost: false };
    renderPairCode(''); // ответить телефону сейчас некому
    render();
    setTimeout(openSocket, 2000);
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') onJson(JSON.parse(ev.data));
    else onFrame(ev.data);
  };
}

function send(obj) { if (st.ws && st.ws.readyState === 1) st.ws.send(JSON.stringify(obj)); }

function onJson(m) {
  switch (m.type) {
    case 'hello':
      st.link = m.state; st.detail = m.detail; st.host = m.host || ''; st.closed = !!m.closed; st.met = !!m.met;
      st.status = m.status;
      renderPhones(m.phones || []);
      if (!ui.host.value) ui.host.value = m.lastHost || '';
      st.about = `Компьютер ${m.computer} · версия ${m.version}`;
      if (m.state === 'idle') clearPicture();
      // Запуск с рабочего стола (или программа запустилась снова после сбоя): сразу подключаемся к последнему телефону.
      if ((!st.autoConnectTried || st.wasLinked) && m.state === 'idle' && m.lastHost) connect(m.lastHost);
      st.autoConnectTried = true;
      st.wasLinked = false;
      break;
    case 'state':
      if (m.state === 'connected' && st.link !== 'connected') st.connectedAt = performance.now();
      if (m.state === 'reconnecting' && st.status) {
        st.phoneRecording = (st.status.flags & (F.RECORDING | F.SAVING)) === F.RECORDING;
      } else if (m.state !== 'reconnecting') st.phoneRecording = false;
      st.link = m.state; st.detail = m.detail; st.host = m.host || st.host; st.closed = !!m.closed; st.met = !!m.met;
      if (m.state === 'connecting' && m.address) ui.host.value = m.address; // телефон мог позвать сам, по QR-коду
      if (m.state !== 'connected') { st.status = null; st.phone = null; st.otherPcAt = 0; }
      if (m.state === 'idle') clearPicture();
      break;
    case 'status':
      onPhoneStatus(m);
      break;
    case 'pc':
      onPcState(m);
      break;
    case 'pair':
      renderPairCode(m.text);
      break;
    case 'phones':
      renderPhones(m.list);
      break;
    case 'phoneInfo':
      st.phone = m;
      break;
    case 'warning':
      st.warning = m.text; st.warningUntil = performance.now() + 6000;
      break;
    case 'notice': // пояснение с телефона: его читают дольше
      st.warning = m.text; st.warningUntil = performance.now() + 12000;
      break;
    case 'overlay':
      overlayPanel.onState(m);
      return;
    case 'ticker':
      overlayPanel.onTicker(m);
      return;
  }
  render();
}

/** Сигнал при начале и конце записи на телефон (запись на компьютер — в onPcState). */
function onPhoneStatus(m) {
  const prev = st.status;
  st.status = m;
  if (!(m.flags & (F.PC_RECORDING | F.PC_STARTING)) || st.pc.state !== 'idle') st.otherPcAt = 0;
  else if (!st.otherPcAt) st.otherPcAt = performance.now();
  if (!prev) return;
  const was = prev.flags, now = m.flags;
  const startedStarting = (now & F.RECORDING_STARTING) && !(was & (F.RECORDING_STARTING | F.RECORDING));
  const startedDirectly = (now & F.RECORDING) && !(was & (F.RECORDING | F.RECORDING_STARTING));
  if (startedStarting || startedDirectly) chimes.play('start');
  if ((was & F.RECORDING) && !(now & (F.RECORDING | F.RECORDING_STARTING))) {
    chimes.play('stop');
    // Подсказываем, где искать файл: запись на телефон лежит в самом телефоне, не на компьютере.
    showToast(`Видео (${fmt(prev.recordingMs)}) сохранено в телефоне: Галерея → Альбомы → VideoStreamDevice.`, false, false);
  }
}

function onPcState(m) {
  const prev = st.pc.state;
  const first = !st.pcSeen; // первое сообщение после открытия окна — старые события не показываем
  st.pcSeen = true;
  st.pc = m;
  st.interrupted = false;
  // О записи, которую остановил не человек, есть отдельное сообщение — то же самое второй раз не показываем.
  const reported = Math.max(0, ...(m.reports || []).map((r) => r.at));
  const told = reported > st.lastReport;
  st.lastReport = Math.max(st.lastReport, reported);
  renderReports();
  if (first) {
    st.lastSavedAt = m.lastSaved ? m.lastSaved.at : 0;
    st.lastPcMessage = m.message;
    return;
  }
  if (prev === 'idle' && m.state === 'starting') chimes.play('start');
  if ((prev === 'recording' || prev === 'starting') && (m.state === 'saving' || m.state === 'idle')) chimes.play('stop');
  if (m.lastSaved && m.lastSaved.at !== st.lastSavedAt) {
    st.lastSavedAt = m.lastSaved.at;
    if (m.state === 'idle' && !told) {
      const name = m.lastSaved.file.split(/[\\/]/).pop();
      showToast(`Сохранено на компьютере: ${name} (${fmt(m.lastSaved.durationSec * 1000)})` + (m.message ? `. ${m.message}` : ''), true, !!m.message);
      st.lastPcMessage = m.message;
      return;
    }
  }
  if (m.message && m.message !== st.lastPcMessage && m.state === 'idle' && !told) showToast(m.message, false, true);
  st.lastPcMessage = m.message;
}

async function onFrame(buf) {
  const rotation = new DataView(buf).getInt32(0);
  try {
    const bmp = await createImageBitmap(new Blob([new Uint8Array(buf, 4)], { type: 'image/jpeg' }));
    if (st.bitmap) st.bitmap.close();
    st.bitmap = bmp;
    st.rotation = ((rotation % 360) + 360) % 360;
    st.hasFrame = true;
    st.lastFrameAt = performance.now();
    st.frames++;
    draw();
  } catch { /* битый кадр — пропускаем */ }
  send({ cmd: 'ack' }); // готовы к следующему кадру
}

function connect(host) {
  host = String(host || '').trim();
  if (!host) { ui.connectState.textContent = 'Введите адрес, показанный на экране телефона.'; return; }
  ui.host.value = host;
  send({ cmd: 'connect', host });
}

function clearPicture() {
  if (st.bitmap) st.bitmap.close();
  st.bitmap = null;
  st.hasFrame = false;
  draw();
}

// ---------------- Отрисовка ----------------

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(canvas.clientWidth * dpr);
  const h = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
}

/** Углы картинки в окне скруглены (в записи — нет); во весь экран она занимает всё место и углы прямые. */
const PICTURE_RADIUS = 14;

function draw() {
  resizeCanvas();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const b = st.bitmap;
  if (!b) { framePicture(canvas.width, canvas.height); return; }
  const sideways = st.rotation % 180 !== 0;
  const cw = sideways ? b.height : b.width;
  const ch = sideways ? b.width : b.height;
  const s = Math.min(canvas.width / cw, canvas.height / ch); // вписать целиком, пропорции сохраняются
  framePicture(cw * s, ch * s);
  ctx.save();
  ctx.imageSmoothingQuality = 'high';
  ctx.translate(canvas.width / 2, canvas.height / 2);
  if (!document.fullscreenElement) {
    ctx.beginPath();
    ctx.roundRect(-cw * s / 2, -ch * s / 2, cw * s, ch * s, PICTURE_RADIUS * (window.devicePixelRatio || 1));
    ctx.clip();
  }
  if (ui.mirror.checked) ctx.scale(-1, 1); // зеркало — только при показе, в запись не попадает
  ctx.rotate(st.rotation * Math.PI / 180);
  ctx.drawImage(b, -b.width * s / 2, -b.height * s / 2, b.width * s, b.height * s);
  ctx.restore();
}

/** Сообщает странице, где на ней края картинки (w и h — её размер на холсте): по ним стоят рамка и отметка записи. */
function framePicture(w, h) {
  const dpr = window.devicePixelRatio || 1;
  const box = { x: (canvas.width - w) / 2 / dpr + (canvas.offsetLeft || 0), y: (canvas.height - h) / 2 / dpr + (canvas.offsetTop || 0), w: w / dpr, h: h / dpr };
  for (const [name, value] of Object.entries(box)) ui.stage.style.setProperty(`--${name}`, `${value.toFixed(1)}px`);
}

function fmt(ms) {
  const t = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
}

/** «95 мин», «21 ч» */
const inHours = (min) => (min < 120 ? `${min}\u00a0мин` : `${Math.floor(min / 60)}\u00a0ч`);
/** «2,5×» */
const zoomText = (zoom100) => `${(Math.round(zoom100 / 10) / 10).toLocaleString('ru-RU')}×`;

/** Когда это было: «в 14:05», а если не сегодня — «22 декабря в 23:15». */
function whenText(ms) {
  const d = new Date(ms);
  const time = `в ${d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })} ${time}`;
}

/** Сообщения о записях, которые остановил не человек: остаются на экране, пока их не закроют. */
function renderReports() {
  const list = [...(st.pc.reports || [])].reverse();
  const key = list.map((r) => r.id).join();
  if (key === st.reportsKey) return;
  st.reportsKey = key;
  ui.reports.replaceChildren(...list.map((r) => {
    const box = document.createElement('div');
    box.className = 'message report error';
    const text = document.createElement('span');
    text.textContent = r.text;
    const time = document.createElement('small');
    time.textContent = whenText(r.at);
    box.append(text, time);
    const button = (title, onclick) => {
      const b = document.createElement('button');
      b.className = 'link';
      b.type = 'button';
      b.textContent = title;
      b.onclick = onclick;
      box.append(b);
      return b;
    };
    if (r.file) button('Показать в папке', () => send({ cmd: 'showSaved', id: r.id }));
    button('✕', () => send({ cmd: 'closeReport', id: r.id })).setAttribute('aria-label', 'Закрыть сообщение');
    return box;
  }));
}

/** QR-код, по которому телефон сам зовёт этот компьютер (см. lib/pair.js). */
function renderPairCode(text) {
  const grid = text ? qrCode.matrix(text) : null;
  ui.pairBox.hidden = !grid;
  if (!grid) return;
  const size = grid.length + 8; // вместе с белым полем
  ui.pairCode.setAttribute('viewBox', `0 0 ${size} ${size}`);
  ui.pairPath.setAttribute('d', qrCode.outline(grid));
}

/** Значок из index.html (символ i-…). */
function icon(name, extra = '') {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', `i ${extra}`.trim());
  const use = document.createElementNS(NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function renderPhones(list) {
  ui.phones.replaceChildren();
  ui.searching.hidden = list.length > 0;
  for (const p of list) {
    const b = document.createElement('button');
    b.type = 'button';
    const address = p.port === 8765 ? p.host : `${p.host}:${p.port}`;
    const text = document.createElement('span');
    text.textContent = p.name;
    const small = document.createElement('small');
    small.textContent = address;
    text.append(small);
    b.append(icon('phone'), text, icon('next', 'next'));
    b.onclick = () => connect(address);
    ui.phones.append(b);
  }
}

function showToast(text, withShow, isError) {
  ui.toastText.textContent = text;
  ui.toastShow.hidden = !withShow;
  ui.toast.classList.toggle('error', !!isError);
  ui.toast.hidden = false;
  clearTimeout(st.toastTimer);
  st.toastTimer = setTimeout(() => { ui.toast.hidden = true; }, 20000);
}

/** Что сейчас происходит с записью. */
function recState() {
  const pcState = st.pc.state;
  if (pcState === 'starting' || st.pc.preparing) return 'pc-starting';
  if (pcState === 'recording') return 'pc-recording';
  if (pcState === 'saving') return 'pc-saving';
  if (hasFlag(F.RECORDING_STARTING)) return 'phone-starting';
  if (hasFlag(F.SAVING)) return 'phone-saving';
  if (hasFlag(F.RECORDING)) return 'phone-recording';
  // Наша собственная запись только что закончилась — телефон узнаёт об этом не мгновенно.
  if (st.otherPcAt && performance.now() - st.otherPcAt > 1500) return 'other-pc';
  return 'idle';
}

/** Отметка записи вверху экрана. */
function badgeText(rs) {
  const elapsed = fmt(st.pc.startedAt ? Date.now() - st.pc.startedAt : 0);
  switch (rs) {
    case 'phone-starting': case 'pc-starting': return 'Запуск записи…';
    case 'phone-recording': return `Запись на телефон ${fmt(st.status.recordingMs)}`;
    case 'phone-saving': return 'Сохранение на телефоне…';
    case 'pc-recording': return st.pc.linkLost ? `Нет связи с телефоном ${elapsed}` : `Запись на компьютер ${elapsed}`;
    case 'pc-saving':
      if (st.pc.phase === 'receiving') return 'Принимаю остаток с телефона…';
      return 'Сохранение файла…' + (st.pc.progress > 0 ? ` ${Math.floor(st.pc.progress * 100)} %` : '');
    case 'other-pc': return 'Запись на другой компьютер';
    default: return '';
  }
}

/** Подробности идущей записи — мелким текстом под временем. */
function statsText(rs) {
  if (rs === 'phone-recording') return 'в память телефона';
  const s = st.pc.stats;
  if (rs !== 'pc-recording' || !s) return '';
  return [
    s.width ? `${Math.max(s.width, s.height)}×${Math.min(s.width, s.height)}\u00a0${s.codec === 'hevc' ? 'H.265' : 'H.264'}` : '',
    s.fps ? `${s.fps}\u00a0к/с` : '', s.audio ? 'со\u00a0звуком' : 'без\u00a0звука', s.megabytes ? `${s.megabytes}\u00a0МБ` : '',
    s.fps && s.fps < 20 ? 'мало кадров: слабый Wi‑Fi или мало света, видео будет дёрганым' : '',
    s.backlogMb > 100 ? 'компьютер не успевает записывать видео' : '',
  ].filter(Boolean).join(' · ');
}

/** Что сообщить поверх картинки, пока связи с телефоном нет. */
function lostText() {
  let text = st.detail;
  if (st.closed) {
    if (st.pc.state === 'recording') text += '\nЕсли камеру не откроют снова, запись на компьютер остановится и сохранится.';
    else if (st.phoneRecording) text += '\nЕсли на телефоне шла запись, она закончена и сохранена.';
  } else if (st.pc.state === 'recording') {
    text += st.pc.phoneBuffers
      ? '\nТелефон продолжает снимать: когда связь вернётся, он дошлёт недостающее.'
      : '\nПока связи нет, в видео остаётся последний кадр.';
  } else if (st.phoneRecording) {
    text += '\nЗапись на телефоне от связи не зависит: пока на нём открыт экран камеры, она идёт.';
  }
  return text + (st.hasFrame ? '\nНа экране последний полученный кадр.' : '');
}

function render() {
  const now = performance.now();
  if (now - st.fpsAt >= 1000) { st.fps = st.frames; st.frames = 0; st.fpsAt = now; }

  // Телефон ещё ни разу не ответил (его адрес мог смениться): список телефонов и QR-код остаются на виду.
  const seeking = !st.met && (st.link === 'connecting' || st.link === 'reconnecting');
  const active = st.link !== 'idle' && !seeking;
  ui.connect.hidden = active && st.serverOk;
  ui.connectState.classList.toggle('busy', st.serverOk && seeking);
  document.body.classList.toggle('no-phone', !ui.connect.hidden);
  ui.stage.hidden = ui.side.hidden = !ui.connect.hidden;
  const home = ui.connect.hidden ? document.body : ui.messagesHome;
  if (ui.messages.parentNode !== home) home.append(ui.messages);
  if (!st.serverOk) {
    if (st.interrupted) {
      ui.connectState.textContent = 'Программа перестала отвечать, и запись на компьютер прервалась. То, что успело записаться, не пропало: '
        + 'программа соберёт из этого видео, когда запустится. Обычно она сама запускается снова за несколько секунд. Если этого не произошло, '
        + 'закройте окно и откройте программу заново.';
    } else {
      ui.connectState.textContent = now - st.openedAt < 3000 ? ''
        : 'Программа перестала отвечать. Если это не пройдёт за несколько секунд, закройте окно и откройте программу заново.';
    }
  } else if (!active) {
    const warn = now < st.warningUntil ? st.warning : '';
    // Прошлая запись могла ещё не сохраниться, а человек уже отключился или подключается к другому телефону.
    ui.connectState.textContent = [st.pc.state === 'saving' ? badgeText('pc-saving') : '',
      warn || (st.detail && st.detail !== 'Отключено.' ? st.detail : '')].filter(Boolean).join('\n');
  }
  ui.btnStopSeek.hidden = !(st.serverOk && seeking);
  markFullscreen();

  const status = st.link === 'connected' ? st.status : null;
  const rs = recState();
  // Запись началась — надписи уже не поменять: возвращаем на их место панель с кнопкой «Остановить».
  if (rs !== 'idle' && st.wasIdle && typeof overlayPanel !== 'undefined') overlayPanel.close();
  st.wasIdle = rs === 'idle';
  const badge = badgeText(rs);
  const lost = rs === 'pc-recording' && !!st.pc.linkLost;
  ui.recBadge.hidden = !badge;
  ui.recBadge.textContent = badge;
  const filming = rs === 'phone-recording' || rs === 'pc-recording';
  ui.recBadge.classList.toggle('lost', lost);
  ui.recBadge.classList.toggle('live', filming);
  ui.recFrame.hidden = !filming;
  ui.recFrame.classList.toggle('lost', lost);
  ui.orientWarn.hidden = !hasFlag(F.ORIENTATION_MISMATCH);
  ui.recTime.hidden = !filming;
  if (filming) ui.recTime.textContent = fmt(rs === 'phone-recording' ? status.recordingMs : Date.now() - st.pc.startedAt);
  const stats = statsText(rs);
  ui.recStats.hidden = !stats;
  ui.recStats.textContent = stats;
  document.title = filming ? `● ${badge} — Монитор камеры` : 'Монитор камеры';

  const stale = st.hasFrame && now - st.lastFrameAt > 1500;
  let notice = '';
  if (active && st.serverOk) {
    if (st.link === 'approval' || st.link === 'refused') notice = st.detail;
    else if (st.link === 'reconnecting') notice = lostText();
    else if (!st.hasFrame || st.lastFrameAt < st.connectedAt) notice = 'Подключено. Ожидание изображения с камеры…';
    else if (stale) notice = `Изображение не обновляется ${Math.floor((now - st.lastFrameAt) / 1000)} с…`;
    if (now < st.warningUntil) notice = st.warning + (notice ? '\n' + notice : '');
  }
  ui.notice.hidden = !notice;
  ui.notice.textContent = notice;
  // Крутящийся кружок — пока чего-то ждём (связи, разрешения, первой картинки).
  ui.notice.classList.toggle('busy', st.link !== 'refused' && (st.link !== 'connected' || !st.hasFrame || st.lastFrameAt < st.connectedAt));

  // Управление: подсветка и запись (если телефон версии 0.2+).
  const remote = hasFlag(F.REMOTE);
  ui.oldPhone.hidden = !(st.link === 'connected' && status && !remote);
  ui.btnTorch.hidden = !(remote && hasFlag(F.HAS_FLASH));
  ui.btnTorch.setAttribute('aria-checked', String(hasFlag(F.TORCH)));
  const zoomable = canZoom();
  ui.zoomGroup.hidden = !(remote && zoomable);
  if (zoomable) {
    const z = zoomNow();
    ui.zoomValue.textContent = zoomText(z);
    ui.zoomOut.disabled = z <= st.phone.zoomMin;
    ui.zoomIn.disabled = z >= st.phone.zoomMax;
  }
  ui.recGroup.hidden = !remote && rs === 'idle';
  const busy = rs !== 'idle';
  for (const b of ui.destButtons) {
    b.setAttribute('aria-checked', String(b.dataset.dest === dest));
    b.disabled = busy;
  }
  const ready = hasFlag(F.CAMERA_READY);
  ui.btnRec.classList.toggle('active', busy);
  switch (rs) {
    case 'phone-starting': case 'pc-starting': ui.btnRec.textContent = 'Запуск… (отменить)'; ui.btnRec.disabled = false; break;
    case 'phone-recording': case 'pc-recording': ui.btnRec.textContent = 'Остановить запись'; ui.btnRec.disabled = false; break;
    case 'phone-saving': case 'pc-saving': ui.btnRec.textContent = 'Сохранение…'; ui.btnRec.disabled = true; break;
    case 'other-pc': ui.btnRec.textContent = 'Пишет другой компьютер'; ui.btnRec.disabled = true; break;
    default: ui.btnRec.textContent = dest === 'pc' ? 'Записать на компьютер' : 'Записать на телефон'; ui.btnRec.disabled = !ready;
  }
  // Где окажется видео — видно всегда, а не только при записи на компьютер.
  const toPc = st.pc.state !== 'idle' || (dest === 'pc' && !rs.startsWith('phone') && rs !== 'other-pc');
  ui.pcPanel.hidden = !(remote || st.pc.state !== 'idle');
  ui.pcOnly.hidden = !toPc;
  if (toPc) ui.destInfo.textContent = 'Видео сохранится в папке:';
  else if (rs === 'other-pc') ui.destInfo.textContent = 'Телефон сейчас передаёт запись на другой компьютер. Новую можно начать, когда она закончится.';
  else ui.destInfo.textContent = 'Видео сохранится в телефоне: Галерея → Альбомы → VideoStreamDevice (папка «Фильмы/VideoStreamDevice»).';
  ui.pcDir.textContent = st.pc.dir || '';
  const disk = st.pc.disk;
  ui.pcDisk.textContent = disk ? `На диске хватит на\u00a0≈\u00a0${inHours(disk.minutes)}.` : '';
  ui.pcDisk.classList.toggle('low', !!disk && disk.minutes < 10);
  const ff = st.pc.ffmpeg;
  const noFfmpeg = !!ff && ff.ok === false;
  ui.pcFfmpeg.hidden = ui.btnFfmpeg.hidden = !noFfmpeg;
  ui.pcFfmpeg.textContent = noFfmpeg ? `Записать на компьютер не получится: ${ff.error || 'FFmpeg не найден.'}` : '';
  const ffVersion = ff && ff.ok ? (/^\d+(\.\d+)*/.exec(ff.version) || [ff.version])[0] : '';
  ui.about.textContent = st.about + (ffVersion ? ` · FFmpeg ${ffVersion}` : '');

  // Качество и сжатие записи на компьютер: телефон с приложением 0.6+ сжимает видео сам.
  const canVideo = hasFlag(F.H264);
  const canHevc = hasFlag(F.HEVC);
  const req = st.pc.request;
  const shownQuality = busy && req && req.height ? req.height : quality;
  const shownCodec = busy && req && req.height ? (req.codec ? 'hevc' : 'h264') : (canHevc ? codec : 'h264');
  const showOpts = toPc && remote && st.link === 'connected';
  ui.pcOptions.hidden = !(showOpts && canVideo);
  for (const b of ui.qualityButtons) {
    b.setAttribute('aria-checked', String(Number(b.dataset.quality) === shownQuality));
    b.disabled = busy;
  }
  ui.codecGroup.hidden = !canHevc;
  for (const b of ui.codecButtons) {
    b.setAttribute('aria-checked', String(b.dataset.codec === shownCodec));
    b.disabled = busy;
  }
  ui.pcSize.textContent = canVideo ? `≈ ${MB_PER_MIN[shownCodec][shownQuality]} МБ в минуту.` : '';
  let hint = '';
  if (showOpts && !canVideo) {
    hint = 'Приложение на телефоне старой версии: запись на компьютер идёт в 720p. Для Full HD и H.265 обновите его до версии 0.6.';
  } else if (showOpts && shownCodec === 'hevc') {
    hint = st.pc.hevcPlayback === false
      ? 'H.265: файл меньше, но «Медиаплеер» Windows на этом компьютере его не откроет — нужно расширение «Видео HEVC» из Microsoft Store. VLC и Android открывают такие файлы и без него.'
      : 'H.265: файл примерно на 40 % меньше при том же качестве. Открывается в VLC, на Android и в «Медиаплеере» Windows с расширением «Видео HEVC»' +
        (st.pc.hevcPlayback ? ' (на этом компьютере оно есть).' : '.');
  }
  ui.pcHint.hidden = !hint;
  ui.pcHint.textContent = hint;

  const parts = [];
  if (st.link === 'connected') {
    parts.push(`Связь: ${st.host}`, `${st.fps} к/с`);
    if (status && status.rttMs >= 0) parts.push(`задержка ≈ ${status.rttMs} мс`);
    if (st.hasFrame && st.bitmap) {
      const landscape = (st.rotation % 180 === 0) ? st.bitmap.width > st.bitmap.height : st.bitmap.height > st.bitmap.width;
      parts.push(landscape ? 'кадр горизонтальный' : 'кадр вертикальный');
    }
    if (status) {
      if ((status.flags & F.AUDIO) === 0) parts.push('без звука');
      if ((status.flags & F.FALLBACK) !== 0) parts.push('резервный режим камеры');
    }
  } else if (st.link === 'connecting') parts.push(`Подключение: ${st.host}`);
  else if (st.link === 'approval') parts.push(`Ждёт разрешения на телефоне: ${st.host}`);
  else if (st.link === 'refused') parts.push(`Подключение отклонено: ${st.host}`);
  else if (st.link === 'reconnecting') parts.push(`Переподключение: ${st.host}`);
  else parts.push(st.serverOk ? 'Телефон не подключён' : 'Нет связи с программой');
  ui.statusText.textContent = parts.join('  •  ');
  // Кружок перед строкой: зелёный — связь есть, жёлтый — ждём.
  ui.statusLine.classList.toggle('ok', st.link === 'connected');
  ui.statusLine.classList.toggle('wait', ['connecting', 'approval', 'reconnecting'].includes(st.link));
  renderPhoneInfo();
  // Телефон давно пропал, а окно осталось открытым — экрану незачем гореть всю ночь.
  keepScreenOn(st.serverOk && st.link !== 'idle' && st.hasFrame && now - st.lastFrameAt < 5 * 60000);
  if (typeof overlayPanel !== 'undefined') overlayPanel.renderButton();
}

/** Заряд и место в телефоне; если чего-то осталось мало, строка жёлтая — чтобы заметить до того, как запись прервётся. */
function renderPhoneInfo() {
  const p = st.phone || { battery: -1, recordMinutes: -1 };
  ui.phoneBattery.hidden = !(p.battery >= 0);
  ui.phoneCharge.textContent = `${p.battery} %${p.charging ? ' ⚡' : ''}`;
  ui.phoneChargeBar.style.width = `${p.battery}%`;
  ui.phoneBattery.classList.toggle('low', p.battery <= 15 && !p.charging);
  ui.phoneSpace.hidden = !(p.recordMinutes >= 0);
  ui.phoneMinutes.textContent = `≈\u00a0${inHours(p.recordMinutes)}`;
  ui.phoneSpace.classList.toggle('low', p.recordMinutes < 10);
  ui.phoneHot.hidden = !p.hot;
  ui.phoneInfo.hidden = ui.phoneBattery.hidden && ui.phoneSpace.hidden && !p.hot;
}

/** Пока видно картинку с камеры, экран компьютера не гаснет. */
const screenLock = { lock: null, askedAt: -Infinity };
function keepScreenOn(need) {
  if (!navigator.wakeLock) return;
  need = need && document.visibilityState === 'visible';
  if (!need && screenLock.lock) {
    screenLock.lock.release().catch(() => {});
    screenLock.lock = null;
  } else if (need && !screenLock.lock && performance.now() - screenLock.askedAt > 5000) {
    screenLock.askedAt = performance.now();
    navigator.wakeLock.request('screen').then((lock) => {
      screenLock.lock = lock;
      lock.addEventListener('release', () => { if (screenLock.lock === lock) screenLock.lock = null; });
    }).catch(() => { /* браузер не разрешил (например, компьютер работает от разряженной батареи) */ });
  }
}

// ---------------- Увеличение камеры ----------------

const ZOOM_STEP = 1.25;
const ZOOM_EVERY_MS = 100;   // не чаще, пока крутят колесо или держат клавишу
const zoom = { wanted: 0, wantedAt: -Infinity, sentAt: -Infinity, timer: null };

const canZoom = () => !!st.phone && st.phone.zoom > 0 && st.phone.zoomMax > st.phone.zoomMin;
/** Нынешнее увеличение: то, что сообщил телефон, а пока он отвечает на команду — то, что у него попросили. */
const zoomNow = () => (performance.now() - zoom.wantedAt < 1000 ? zoom.wanted : st.phone.zoom);

function setZoom(value) {
  if (!canZoom() || !hasFlag(F.REMOTE)) return;
  zoom.wanted = Math.min(st.phone.zoomMax, Math.max(st.phone.zoomMin, Math.round(value)));
  zoom.wantedAt = performance.now();
  zoom.timer ??= setTimeout(() => {
    zoom.timer = null;
    zoom.sentAt = performance.now();
    send({ cmd: 'zoom', value: zoom.wanted });
  }, Math.max(0, zoom.sentAt + ZOOM_EVERY_MS - performance.now()));
  render();
}

/** Приблизить или отдалить в factor раз; обычный вид (1×) при этом не проскакиваем. */
function zoomBy(factor) {
  if (!canZoom()) return;
  const from = zoomNow();
  const to = from * factor;
  setZoom((from < 100 && to > 100) || (from > 100 && to < 100) ? 100 : to);
}

ui.zoomIn.onclick = () => zoomBy(ZOOM_STEP);
ui.zoomOut.onclick = () => zoomBy(1 / ZOOM_STEP);
ui.zoomValue.onclick = () => setZoom(100);
// Ctrl и колесо мыши (так же приходит и щипок на тачпаде) — увеличение камеры, а не страницы.
canvas.addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  zoomBy(2 ** (-Math.max(-100, Math.min(100, e.deltaY)) / 300));
}, { passive: false });

// ---------------- Управление ----------------

function toggleTorch() {
  if (ui.btnTorch.hidden) return;
  send({ cmd: 'torch', on: !hasFlag(F.TORCH) });
}

function toggleRecording() {
  switch (recState()) {
    case 'idle':
      if (ui.btnRec.disabled) return;
      chimes.init();
      send(dest === 'pc'
        ? { cmd: 'pcRecord', on: true, quality, codec: hasFlag(F.HEVC) ? codec : 'h264' }
        : { cmd: 'phoneRecord', on: true });
      break;
    case 'phone-starting': case 'phone-recording': send({ cmd: 'phoneRecord', on: false }); break;
    case 'pc-starting': case 'pc-recording':
      if (st.pc.linkLost && st.pc.phoneBuffers && !confirm('Связи с телефоном сейчас нет. Если остановить запись, в видео не попадёт то, что снято после обрыва.\n\nОстановить?')) return;
      send({ cmd: 'pcRecord', on: false });
      break;
  }
}

ui.manual.addEventListener('submit', (e) => { e.preventDefault(); connect(ui.host.value); });
ui.btnDisconnect.onclick = () => {
  if (st.pc.state === 'recording' && !confirm('Идёт запись на компьютер. Остановить запись и отключиться?')) return;
  send({ cmd: 'disconnect' });
};
ui.btnStopSeek.onclick = () => send({ cmd: 'disconnect' });
ui.mirror.onchange = () => { storageSet('mirror', ui.mirror.checked ? '1' : '0'); draw(); };
ui.btnTorch.onclick = toggleTorch;
ui.btnRec.onclick = toggleRecording;
for (const b of ui.destButtons) {
  b.onclick = () => { dest = b.dataset.dest; storageSet('dest', dest); render(); };
}
for (const b of ui.qualityButtons) {
  b.onclick = () => { quality = Number(b.dataset.quality) === 720 ? 720 : 1080; storageSet('quality', String(quality)); render(); };
}
for (const b of ui.codecButtons) {
  b.onclick = () => { codec = b.dataset.codec === 'hevc' ? 'hevc' : 'h264'; storageSet('codec', codec); render(); };
}
ui.btnOpenDir.onclick = () => send({ cmd: 'openRecordDir' });
ui.btnChangeDir.onclick = () => send({ cmd: 'pickRecordDir' }); // откроется обычное окно Windows «Выберите папку»
ui.btnTypeDir.onclick = () => {
  const dir = prompt('Папка, куда сохранять видео (полный путь):', st.pc.dir || '');
  if (dir !== null && dir.trim()) send({ cmd: 'setRecordDir', dir: dir.trim() });
};
ui.btnFfmpeg.onclick = () => {
  const p = prompt('Полный путь к ffmpeg.exe (например C:\\ffmpeg\\bin\\ffmpeg.exe). Пусто — искать автоматически:', (st.pc.ffmpeg && st.pc.ffmpeg.path) || '');
  if (p !== null) send({ cmd: 'setFfmpeg', path: p.trim() });
};
ui.toastShow.onclick = () => send({ cmd: 'showSaved' });
ui.toastClose.onclick = () => { ui.toast.hidden = true; };
ui.btnReleases.onclick = () => send({ cmd: 'openReleases' });

// Не даём случайно закрыть окно посреди записи на компьютер.
window.addEventListener('beforeunload', (e) => {
  if (st.pc.state === 'recording' || st.pc.state === 'starting') { e.preventDefault(); e.returnValue = ''; }
});

/** Во весь экран остаётся одна картинка; у экрана подключения вид обычный, но с кнопкой выхода вверху. */
function markFullscreen() {
  const full = !!document.fullscreenElement;
  document.body.classList.toggle('full', full);
  document.body.classList.toggle('fs', full && ui.connect.hidden);
}
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
}
ui.btnFull.onclick = toggleFullscreen;
ui.btnExitFull.onclick = toggleFullscreen;
canvas.addEventListener('dblclick', toggleFullscreen);
document.addEventListener('fullscreenchange', () => {
  markFullscreen();
  wake();
  requestAnimationFrame(draw);
});

/** Спрятать панель управления, чтобы картинка была больше; клавиши при этом действуют. */
function toggleSide() {
  if (ui.stage.hidden || document.fullscreenElement) return; // её там нет или она прячется сама
  if (typeof overlayPanel !== 'undefined' && overlayPanel.open) { overlayPanel.close(); return; } // надписи стоят на её месте
  storageSet('wide', document.body.classList.toggle('wide') ? '1' : '0');
}
ui.btnSide.onclick = toggleSide;
document.body.classList.toggle('wide', storageGet('wide', '0') === '1');

// ---------------- Темы ----------------

for (const t of theme.LIST) {
  const b = document.createElement('button');
  b.type = 'button';
  b.dataset.theme = t.id; // образец нарисован цветами своей темы
  b.setAttribute('role', 'menuitemradio');
  const name = document.createElement('b');
  name.textContent = t.name;
  const kind = document.createElement('small');
  kind.textContent = t.kind;
  name.append(kind);
  const dots = document.createElement('span');
  dots.className = 'dots';
  dots.append(...[1, 2, 3].map(() => document.createElement('i')));
  b.append(name, dots);
  b.onclick = () => { theme.choose(t.id); showThemes(true); };
  ui.themeMenu.append(b);
}

function showThemes(open) {
  ui.themeMenu.hidden = !open;
  ui.btnTheme.setAttribute('aria-expanded', String(open));
  for (const b of ui.themeMenu.children) b.setAttribute('aria-checked', String(b.dataset.theme === theme.current));
}
ui.btnTheme.onclick = () => showThemes(ui.themeMenu.hidden);
document.addEventListener('pointerdown', (e) => {
  if (!ui.themeMenu.hidden && !ui.themeMenu.contains(e.target) && !ui.btnTheme.contains(e.target)) showThemes(false);
});

// Клавиши (в русской и английской раскладке): M — зеркало, F — во весь экран,
// L — подсветка, R — начать/остановить запись, P — панель, + − 0 — увеличение камеры.
document.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement && e.target.type === 'text') return;
  // В панели надписей клавиши нужны для ввода текста и ползунков.
  if (e.target instanceof Element && e.target.closest('#ovPanel, textarea')) return;
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const k = e.code;
  if (k === 'Escape' && !ui.themeMenu.hidden) { showThemes(false); return; }
  if (k === 'Equal' || k === 'NumpadAdd') { zoomBy(ZOOM_STEP); return; }
  if (k === 'Minus' || k === 'NumpadSubtract') { zoomBy(1 / ZOOM_STEP); return; }
  if (e.repeat) return;
  if (k === 'Digit0' || k === 'Numpad0') { setZoom(100); return; }
  if (k === 'KeyM') { ui.mirror.checked = !ui.mirror.checked; ui.mirror.onchange(); }
  else if (k === 'KeyF') toggleFullscreen();
  else if (k === 'KeyL') toggleTorch();
  else if (k === 'KeyR') toggleRecording();
  else if (k === 'KeyP') toggleSide();
});

// Во весь экран панель и курсор прячутся, если мышь не двигается 3 с.
let idleTimer = null;
function wake() {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  if (!document.fullscreenElement) return;
  idleTimer = setTimeout(() => {
    if (ui.side.matches(':hover')) return wake();
    document.body.classList.add('idle');
  }, 3000);
}
['mousemove', 'mousedown', 'keydown', 'touchstart'].forEach((ev) => document.addEventListener(ev, wake, { passive: true }));

new ResizeObserver(draw).observe(canvas);
setInterval(render, 250);
wake();
openSocket();
render();
