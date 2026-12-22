'use strict';
// Окно «Монитор камеры». Получает от локального сервера кадры (JPEG) и состояние телефона,
// управляет подсветкой и записью (на телефон или на компьютер).

const F = {
  RECORDING: 1, AUDIO: 2, FALLBACK: 4, TORCH: 8, HAS_FLASH: 16, RECORDING_STARTING: 32,
  ORIENTATION_MISMATCH: 64, REMOTE: 128, PC_RECORDING: 256, PC_STARTING: 512, CAMERA_READY: 1024,
  H264: 2048, PC_VIDEO: 4096, HEVC: 8192, OVERLAY: 16384,
};
/** Примерный размер файла (видео + звук), МБ за минуту записи. */
const MB_PER_MIN = { h264: { 720: 39, 1080: 76 }, hevc: { 720: 24, 1080: 46 } };

const $ = (id) => document.getElementById(id);
const canvas = $('view');
const ctx = canvas.getContext('2d');
const ui = {
  connect: $('connect'), connectState: $('connectState'), phones: $('phones'), searching: $('searching'),
  manual: $('manual'), host: $('host'), about: $('about'),
  bar: $('bar'), status: $('status'), mirror: $('mirror'), btnFull: $('btnFull'), btnDisconnect: $('btnDisconnect'),
  btnTorch: $('btnTorch'), recGroup: $('recGroup'), btnRec: $('btnRec'),
  destButtons: [...document.querySelectorAll('[data-dest]')],
  pcPanel: $('pcPanel'), destInfo: $('destInfo'), pcOnly: $('pcOnly'),
  pcDir: $('pcDir'), pcFfmpeg: $('pcFfmpeg'), btnOpenDir: $('btnOpenDir'),
  btnChangeDir: $('btnChangeDir'), btnFfmpeg: $('btnFfmpeg'), oldPhone: $('oldPhone'),
  pcOptions: $('pcOptions'), codecGroup: $('codecGroup'), pcSize: $('pcSize'), pcHint: $('pcHint'),
  qualityButtons: [...document.querySelectorAll('[data-quality]')],
  codecButtons: [...document.querySelectorAll('[data-codec]')],
  recFrame: $('recFrame'), recBadge: $('recBadge'), orientWarn: $('orientWarn'), notice: $('notice'),
  toast: $('toast'), toastText: $('toastText'), toastShow: $('toastShow'), toastClose: $('toastClose'),
};

const st = {
  ws: null,
  serverOk: false,
  autoConnectTried: false,
  link: 'idle', detail: '', host: '',
  status: null,
  pc: { state: 'idle' },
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
    st.serverOk = false;
    st.ws = null;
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
      st.link = m.state; st.detail = m.detail; st.host = m.host || '';
      st.status = m.status;
      renderPhones(m.phones || []);
      if (!ui.host.value) ui.host.value = m.lastHost || '';
      ui.about.textContent = `Компьютер: ${m.computer} · версия ${m.version}`;
      // Запуск с рабочего стола: сразу подключаемся к последнему телефону.
      if (!st.autoConnectTried && m.state === 'idle' && m.lastHost) connect(m.lastHost);
      st.autoConnectTried = true;
      break;
    case 'state':
      if (m.state === 'connected' && st.link !== 'connected') st.connectedAt = performance.now();
      st.link = m.state; st.detail = m.detail; st.host = m.host || st.host;
      if (m.state !== 'connected') st.status = null;
      if (m.state === 'idle') clearPicture();
      break;
    case 'status':
      onPhoneStatus(m);
      break;
    case 'pc':
      onPcState(m);
      break;
    case 'phones':
      renderPhones(m.list);
      break;
    case 'warning':
      st.warning = m.text; st.warningUntil = performance.now() + 6000;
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
  if (first) {
    st.lastSavedAt = m.lastSaved ? m.lastSaved.at : 0;
    st.lastPcMessage = m.message;
    return;
  }
  if (prev === 'idle' && m.state === 'starting') chimes.play('start');
  if ((prev === 'recording' || prev === 'starting') && (m.state === 'saving' || m.state === 'idle')) chimes.play('stop');
  if (m.lastSaved && m.lastSaved.at !== st.lastSavedAt) {
    st.lastSavedAt = m.lastSaved.at;
    if (m.state === 'idle') {
      const name = m.lastSaved.file.split(/[\\/]/).pop();
      showToast(`Сохранено на компьютере: ${name} (${fmt(m.lastSaved.durationSec * 1000)})` + (m.message ? `. ${m.message}` : ''), true, !!m.message);
      st.lastPcMessage = m.message;
      return;
    }
  }
  if (m.message && m.message !== st.lastPcMessage && m.state === 'idle') showToast(m.message, false, true);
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

function draw() {
  resizeCanvas();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const b = st.bitmap;
  if (!b) return;
  const sideways = st.rotation % 180 !== 0;
  const cw = sideways ? b.height : b.width;
  const ch = sideways ? b.width : b.height;
  const s = Math.min(canvas.width / cw, canvas.height / ch); // вписать целиком, пропорции сохраняются
  ctx.imageSmoothingQuality = 'high';
  ctx.translate(canvas.width / 2, canvas.height / 2);
  if (ui.mirror.checked) ctx.scale(-1, 1); // зеркало — только при показе, в запись не попадает
  ctx.rotate(st.rotation * Math.PI / 180);
  ctx.drawImage(b, -b.width * s / 2, -b.height * s / 2, b.width * s, b.height * s);
}

function fmt(ms) {
  const t = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
}

function renderPhones(list) {
  ui.phones.replaceChildren();
  ui.searching.hidden = list.length > 0;
  for (const p of list) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = p.name;
    const small = document.createElement('small');
    small.textContent = p.port === 8765 ? p.host : `${p.host}:${p.port}`;
    b.append(small);
    b.onclick = () => connect(small.textContent);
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
  if (pcState === 'starting') return 'pc-starting';
  if (pcState === 'recording') return 'pc-recording';
  if (pcState === 'saving') return 'pc-saving';
  if (hasFlag(F.RECORDING_STARTING)) return 'phone-starting';
  if (hasFlag(F.RECORDING)) return 'phone-recording';
  return 'idle';
}

function render() {
  const now = performance.now();
  if (now - st.fpsAt >= 1000) { st.fps = st.frames; st.frames = 0; st.fpsAt = now; }

  const active = st.link !== 'idle';
  ui.connect.hidden = active && st.serverOk;
  if (!st.serverOk) {
    ui.connect.hidden = false;
    ui.connectState.textContent = 'Нет связи с сервером монитора. Повтор… Если не помогает — закройте окно и запустите ярлык заново.';
  } else if (!active) {
    const warn = now < st.warningUntil ? st.warning : '';
    ui.connectState.textContent = warn || (st.detail && st.detail !== 'Отключено.' ? st.detail : '');
  }

  const status = st.link === 'connected' ? st.status : null;
  const rs = recState();
  const pcElapsed = st.pc.startedAt ? Date.now() - st.pc.startedAt : 0;
  let badge = '';
  if (rs === 'phone-starting' || rs === 'pc-starting') badge = '● ЗАПУСК ЗАПИСИ…';
  else if (rs === 'phone-recording') badge = `● ЗАПИСЬ НА ТЕЛЕФОН ${fmt(status.recordingMs)}`;
  else if (rs === 'pc-recording') badge = `● ЗАПИСЬ НА КОМПЬЮТЕР ${fmt(pcElapsed)}`;
  else if (rs === 'pc-saving') badge = 'СОХРАНЕНИЕ ФАЙЛА…';
  ui.recBadge.hidden = !badge;
  ui.recBadge.textContent = badge;
  ui.recFrame.hidden = !(rs === 'phone-recording' || rs === 'pc-recording');
  ui.orientWarn.hidden = !hasFlag(F.ORIENTATION_MISMATCH);
  document.title = (rs === 'phone-recording' || rs === 'pc-recording') ? `${badge} — Монитор камеры` : 'Монитор камеры';

  ui.bar.hidden = !active || !st.serverOk;
  const stale = st.hasFrame && now - st.lastFrameAt > 1500;
  let notice = '';
  if (active && st.serverOk) {
    if (st.link === 'connecting') notice = `Подключение к ${st.host}…`;
    else if (st.link === 'reconnecting') notice = st.detail + (st.hasFrame ? '\nНа экране последний полученный кадр.' : '');
    else if (!st.hasFrame || st.lastFrameAt < st.connectedAt) notice = 'Подключено. Ожидание изображения с камеры…';
    else if (stale) notice = `Изображение не обновляется ${Math.floor((now - st.lastFrameAt) / 1000)} с…`;
    if (now < st.warningUntil) notice = st.warning + (notice ? '\n' + notice : '');
  }
  ui.notice.hidden = !notice;
  ui.notice.textContent = notice;

  // Управление: подсветка и запись (если телефон версии 0.2+).
  const remote = hasFlag(F.REMOTE);
  ui.oldPhone.hidden = !(st.link === 'connected' && status && !remote);
  ui.btnTorch.hidden = !(remote && hasFlag(F.HAS_FLASH));
  ui.btnTorch.classList.toggle('on', hasFlag(F.TORCH));
  ui.btnTorch.querySelector('span').textContent = hasFlag(F.TORCH) ? 'Подсветка вкл.' : 'Подсветка';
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
    case 'phone-recording': case 'pc-recording': ui.btnRec.textContent = '■ Остановить запись'; ui.btnRec.disabled = false; break;
    case 'pc-saving': ui.btnRec.textContent = 'Сохранение…'; ui.btnRec.disabled = true; break;
    default: ui.btnRec.textContent = dest === 'pc' ? '● Записать на компьютер' : '● Записать на телефон'; ui.btnRec.disabled = !ready;
  }
  // Где окажется видео — видно всегда, а не только при записи на компьютер.
  const toPc = st.pc.state !== 'idle' || (dest === 'pc' && !rs.startsWith('phone'));
  ui.pcPanel.hidden = !(remote || st.pc.state !== 'idle');
  ui.pcOnly.hidden = !toPc;
  ui.destInfo.textContent = toPc
    ? 'Видео сохранится на компьютере, в папке:'
    : 'Видео сохранится в телефоне: Галерея → Альбомы → VideoStreamDevice (папка «Фильмы/VideoStreamDevice»).';
  ui.pcDir.textContent = st.pc.dir || '';
  const ff = st.pc.ffmpeg;
  if (ff && ff.ok === false) {
    ui.pcFfmpeg.textContent = `⚠ ${ff.error || 'FFmpeg не найден.'}`;
    ui.btnFfmpeg.hidden = false;
  } else {
    ui.pcFfmpeg.textContent = ff && ff.ok ? `FFmpeg ${ff.version}` : '';
    ui.btnFfmpeg.hidden = true;
  }
  if (rs === 'pc-recording' && st.pc.stats) {
    const s = st.pc.stats;
    const what = s.width ? ` · ${Math.max(s.width, s.height)}×${Math.min(s.width, s.height)} ${s.codec === 'hevc' ? 'H.265' : 'H.264'}` : '';
    ui.pcFfmpeg.textContent = `Записано ${fmt(s.seconds * 1000)}` + what + (s.fps ? ` · ${s.fps} к/с` : '') +
      ` · ${s.audio ? 'со звуком' : 'без звука'}` + (s.megabytes ? ` · ${s.megabytes} МБ` : '') +
      (s.fps && s.fps < 20 ? ' · мало кадров: слабый Wi-Fi или мало света (видео будет дёрганым)' : '') +
      (s.backlogMb > 100 ? ' · компьютер не успевает записывать видео' : '');
  }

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
  ui.pcSize.textContent = `≈ ${MB_PER_MIN[shownCodec][shownQuality]} МБ за минуту`;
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
    parts.push(`● Связь: ${st.host}`, `${st.fps} к/с`);
    if (status && status.rttMs >= 0) parts.push(`задержка ≈ ${status.rttMs} мс`);
    if (st.hasFrame && st.bitmap) {
      const landscape = (st.rotation % 180 === 0) ? st.bitmap.width > st.bitmap.height : st.bitmap.height > st.bitmap.width;
      parts.push(landscape ? 'кадр горизонтальный' : 'кадр вертикальный');
    }
    if (status) {
      if ((status.flags & F.AUDIO) === 0) parts.push('без звука');
      if ((status.flags & F.FALLBACK) !== 0) parts.push('резервный режим камеры');
    }
  } else if (st.link === 'connecting') parts.push(`○ Подключение: ${st.host}`);
  else if (st.link === 'reconnecting') parts.push(`○ Переподключение: ${st.host}`);
  ui.status.textContent = parts.join('  •  ');
  if (typeof overlayPanel !== 'undefined') overlayPanel.renderButton();
}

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
    case 'pc-starting': case 'pc-recording': send({ cmd: 'pcRecord', on: false }); break;
  }
}

ui.manual.addEventListener('submit', (e) => { e.preventDefault(); connect(ui.host.value); });
ui.btnDisconnect.onclick = () => {
  if (st.pc.state === 'recording' && !confirm('Идёт запись на компьютер. Остановить запись и отключиться?')) return;
  send({ cmd: 'disconnect' });
};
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
ui.btnChangeDir.onclick = () => {
  const dir = prompt('Папка, куда сохранять видео (полный путь):', st.pc.dir || '');
  if (dir !== null && dir.trim()) send({ cmd: 'setRecordDir', dir: dir.trim() });
};
ui.btnFfmpeg.onclick = () => {
  const p = prompt('Полный путь к ffmpeg.exe (например C:\\ffmpeg\\bin\\ffmpeg.exe). Пусто — искать автоматически:', (st.pc.ffmpeg && st.pc.ffmpeg.path) || '');
  if (p !== null) send({ cmd: 'setFfmpeg', path: p.trim() });
};
ui.toastShow.onclick = () => send({ cmd: 'showSaved' });
ui.toastClose.onclick = () => { ui.toast.hidden = true; };

// Не даём случайно закрыть окно посреди записи на компьютер.
window.addEventListener('beforeunload', (e) => {
  if (st.pc.state === 'recording' || st.pc.state === 'starting') { e.preventDefault(); e.returnValue = ''; }
});

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
}
ui.btnFull.onclick = toggleFullscreen;
canvas.addEventListener('dblclick', toggleFullscreen);
document.addEventListener('fullscreenchange', () => {
  ui.btnFull.textContent = document.fullscreenElement ? 'Выйти из полноэкранного' : 'Во весь экран';
});

// Клавиши (в русской и английской раскладке): M — зеркало, F — во весь экран,
// L — подсветка, R — начать/остановить запись.
document.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement && e.target.type === 'text') return;
  // В панели надписей клавиши нужны для ввода текста и ползунков.
  if (e.target instanceof Element && e.target.closest('#ovPanel, textarea')) return;
  if (e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
  const k = e.code;
  if (k === 'KeyM') { ui.mirror.checked = !ui.mirror.checked; ui.mirror.onchange(); }
  else if (k === 'KeyF') toggleFullscreen();
  else if (k === 'KeyL') toggleTorch();
  else if (k === 'KeyR') toggleRecording();
});

// Панель и курсор прячутся, если мышь не двигается 3 с.
let idleTimer = null;
function wake() {
  ui.bar.classList.remove('faded');
  document.body.classList.remove('idle-cursor');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (ui.bar.matches(':hover') || ui.bar.contains(document.activeElement)) return wake();
    ui.bar.classList.add('faded');
    if (st.link !== 'idle') document.body.classList.add('idle-cursor');
  }, 3000);
}
['mousemove', 'mousedown', 'keydown', 'touchstart'].forEach((ev) => document.addEventListener(ev, wake, { passive: true }));

new ResizeObserver(draw).observe(canvas);
setInterval(render, 250);
wake();
openSocket();
render();
