'use strict';
// Надписи с компьютера: поддельный телефон (VSD1 v2, MSG_OVERLAY_*) -> server.js -> окно (WebSocket и HTTP).
// И бегущая строка в готовое видео через сервер (настоящий FFmpeg, если он установлен).
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { findFfmpeg } = require('../lib/recorder');

const HTTP_PORT = 21770 + Math.floor(Math.random() * 1000);
const ORIGIN = `http://127.0.0.1:${HTTP_PORT}`;
const MAGIC = 0x56534431;
const FL = { REMOTE: 128, CAMERA_READY: 1024, AUDIO: 2, OVERLAY: 16384 };
const MSG = {
  STATUS: 2, OVERLAY: 6, OVERLAY_LOGO: 7, OVERLAY_FONT: 8, ACK: 10, PING: 11,
  OVERLAY_GET: 15, OVERLAY_SET: 16, OVERLAY_LOGO_SET: 17, OVERLAY_FONT_SET: 18,
};
const WITH_DATA = new Set([MSG.OVERLAY_SET, MSG.OVERLAY_LOGO_SET, MSG.OVERLAY_FONT_SET]);

let ff; // сведения о FFmpeg: без него проверки видео пропускаются
const opened = { phones: [], clients: [] };

function message(type, { flags = 0, payload = Buffer.alloc(0) } = {}) {
  const h = Buffer.alloc(40);
  h.writeInt32BE(MAGIC, 0); h.writeInt32BE(type, 4); h.writeInt32BE(0, 8); h.writeInt32BE(flags, 12);
  h.writeBigInt64BE(0n, 16); h.writeBigInt64BE(0n, 24); h.writeInt32BE(-1, 32); h.writeInt32BE(payload.length, 36);
  return Buffer.concat([h, payload]);
}

/** Поддельный телефон с надписями: команды с данными (MSG_OVERLAY_*_SET) разбираются целиком. */
function fakePhone(flags) {
  const phone = { flags, commands: [], sockets: [], socket: null };
  opened.phones.push(phone);
  phone.server = net.createServer((s) => {
    phone.sockets.push(s);
    phone.socket = s;
    s.on('error', () => {});
    let buf = Buffer.alloc(0);
    let pending = null; // команда, данные которой ещё не пришли целиком
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (pending) {
          if (buf.length < pending.value) break;
          pending.data = buf.subarray(0, pending.value);
          buf = buf.subarray(pending.value);
          phone.commands.push(pending);
          pending = null;
          continue;
        }
        if (buf.length < 12) break;
        const type = buf.readInt32BE(0);
        const value = Number(buf.readBigInt64BE(4));
        buf = buf.subarray(12);
        if (WITH_DATA.has(type)) { pending = { type, value }; continue; }
        if (type !== MSG.ACK && type !== MSG.PING) phone.commands.push({ type, value });
      }
    });
    s.write(message(MSG.STATUS, { flags: phone.flags }));
  });
  phone.send = (type, payload) => phone.socket.write(message(type, { flags: phone.flags, payload }));
  phone.close = () => { phone.server.close(); for (const sk of phone.sockets) sk.destroy(); };
  return new Promise((resolve) => phone.server.listen(0, '127.0.0.1', () => { phone.port = phone.server.address().port; resolve(phone); }));
}

function waitFor(fn, ms = 5000, what = 'condition') {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      let v;
      try { v = fn(); } catch { v = undefined; }
      if (v) return resolve(v);
      if (Date.now() - start > ms) return reject(new Error(`timeout waiting for ${what}`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

function openWs(port = HTTP_PORT) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: `http://127.0.0.1:${port}` } });
  ws.binaryType = 'arraybuffer';
  const c = { ws, json: [] };
  opened.clients.push(c);
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') c.json.push(JSON.parse(ev.data));
    else ws.send(JSON.stringify({ cmd: 'ack' }));
  });
  c.opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(true));
    ws.addEventListener('error', () => reject(new Error('ws error')));
  });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.last = (type) => [...c.json].reverse().find((m) => m.type === type);
  return c;
}

const SETTINGS = {
  caption: { enabled: true, text: 'Мой канал', anchor: 'BOTTOM_RIGHT', opacity: 1, style: { font: 'asset:Montserrat', weight: 700, size: 5 } },
  logo: { enabled: false }, ticker: { enabled: true, text: 'сайт и почта', speed: 2, mode: 0, passes: 1, band: true, bandColor: '#B3000000', top: false,
    style: { font: 'asset:Montserrat', weight: 600, size: 5, spacing: 0, color: '#FFFFFFFF' } }, margin: 3,
};
const PNG_1PX = Buffer.from('89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C4890000000D4944415478DA63F8CFC0F01F0005000201E2B5F2B10000000049454E44AE426082', 'hex');

let server, dataDir, videoDir, srcVideo;

/** Запустить FFmpeg и дождаться конца. */
const ffmpeg = (...args) => execFileSync(ff.path, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true, maxBuffer: 1 << 24 });

/** Запустить server.js и дождаться, когда он ответит. */
async function startServer(port, env) {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', String(port), '--no-discovery'],
    { env: { ...process.env, ...env }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    const ok = await fetch(`http://127.0.0.1:${port}/api/ping`).then((r) => r.json()).catch(() => null);
    if (ok && ok.app === 'vsd-monitor') return proc;
    await new Promise((r) => setTimeout(r, 50));
  }
  proc.kill();
  throw new Error('server did not start');
}

test.before(async () => {
  ff = await findFfmpeg();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-ov-'));
  videoDir = path.join(dataDir, 'Мои видео');
  fs.mkdirSync(videoDir);
  srcVideo = path.join(videoDir, 'Проба.mp4');
  if (ff.ok) {
    // 4 с, 320×240, со звуком — на этом видео проверяем бегущую строку.
    ffmpeg('-f', 'lavfi', '-i', 'color=c=0x204060:s=320x240:r=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', '4', '-pix_fmt', 'yuv420p', ...(ff.videoEncoder === 'libx264' ? ['-c:v', 'libx264', '-preset', 'ultrafast'] : []),
      ...(ff.audioEncoder ? ['-c:a', ff.audioEncoder] : ['-an']), srcVideo);
  }
  server = await startServer(HTTP_PORT, { VSD_DATA_DIR: dataDir, VSD_RECORD_DIR: path.join(dataDir, 'rec'), VSD_TEST_PICK: srcVideo });
});

test.after(() => {
  for (const c of opened.clients) { try { c.ws.close(); } catch { /* уже закрыт */ } }
  for (const p of opened.phones) p.close();
  server.kill();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('надписи: окно получает их с телефона и меняет; логотип и шрифт идут через HTTP только из нашего окна', async () => {
  const phone = await fakePhone(FL.REMOTE | FL.CAMERA_READY | FL.OVERLAY);
  const c = openWs();
  await c.opened;
  c.send({ cmd: 'connect', host: `127.0.0.1:${phone.port}` });

  // Сервер сам подписывается на надписи.
  await waitFor(() => phone.commands.find((x) => x.type === MSG.OVERLAY_GET && x.value === 1), 3000, 'subscribe');

  const state = {
    settings: SETTINGS, fonts: [{ id: 'asset:Montserrat', name: 'Montserrat', min: 100, max: 900 }],
    logo: { has: true, w: 1, h: 1, rev: 1 }, customFont: { name: 'Мой шрифт', rev: 1 }, visible: true, locked: false,
    message: 'Шрифт загружен', messageId: 7,
  };
  phone.send(MSG.OVERLAY, Buffer.from(JSON.stringify(state)));
  phone.send(MSG.OVERLAY_LOGO, PNG_1PX);
  const fontBytes = Buffer.from('fake font bytes');
  const name = Buffer.from('Мой шрифт', 'utf8');
  const fontMsg = Buffer.alloc(4 + name.length);
  fontMsg.writeInt32BE(name.length, 0);
  name.copy(fontMsg, 4);
  phone.send(MSG.OVERLAY_FONT, Buffer.concat([fontMsg, fontBytes]));

  const ov = await waitFor(() => {
    const m = c.last('overlay');
    return m && m.live && m.logoRev && m.font && m.font.rev ? m : null;
  }, 3000, 'overlay state');
  assert.equal(ov.state.settings.caption.text, 'Мой канал');
  assert.equal(ov.font.name, 'Мой шрифт');
  assert.ok(!('message' in ov.state), 'message is not part of the stored state');
  assert.ok(c.json.some((m) => m.type === 'overlay' && m.message === 'Шрифт загружен' && m.messageId === 7));

  // Логотип и шрифт для окна.
  const logo = await fetch(`${ORIGIN}/api/overlay/logo?rev=${ov.logoRev}`);
  assert.equal(logo.status, 200);
  assert.deepEqual(Buffer.from(await logo.arrayBuffer()), PNG_1PX);
  const font = await fetch(`${ORIGIN}/api/overlay/font`);
  assert.deepEqual(Buffer.from(await font.arrayBuffer()), fontBytes);
  const foreign = await fetch(`${ORIGIN}/api/overlay/logo`, { headers: { Origin: 'http://evil.example' } });
  assert.equal(foreign.status, 403);

  // Панель открыта — бегущая строка всё время на картинке; закрыта — снова только подписка.
  c.send({ cmd: 'overlayPanel', open: true });
  await waitFor(() => phone.commands.find((x) => x.type === MSG.OVERLAY_GET && x.value === 3), 3000, 'panel open');
  c.send({ cmd: 'overlayPanel', open: false });
  await waitFor(() => phone.commands.filter((x) => x.type === MSG.OVERLAY_GET && x.value === 1).length >= 2, 3000, 'panel closed');

  // Изменения настроек уходят на телефон.
  const changed = JSON.parse(JSON.stringify(SETTINGS));
  changed.caption.text = 'Новая подпись';
  c.send({ cmd: 'overlaySet', settings: changed });
  const set = await waitFor(() => phone.commands.find((x) => x.type === MSG.OVERLAY_SET), 3000, 'overlay set');
  assert.equal(JSON.parse(set.data.toString('utf8')).caption.text, 'Новая подпись');

  // Логотип с компьютера: только с заголовком нашего окна и с нашего адреса.
  const noHeader = await fetch(`${ORIGIN}/api/overlay/logo`, { method: 'POST', body: PNG_1PX });
  assert.equal(noHeader.status, 403);
  const evil = await fetch(`${ORIGIN}/api/overlay/logo`, { method: 'POST', body: PNG_1PX, headers: { 'X-VSD-Window': '1', Origin: 'http://evil.example' } });
  assert.equal(evil.status, 403);
  const up = await fetch(`${ORIGIN}/api/overlay/logo`, { method: 'POST', body: PNG_1PX, headers: { 'X-VSD-Window': '1', Origin: ORIGIN } });
  assert.equal(up.status, 200);
  const logoSet = await waitFor(() => phone.commands.find((x) => x.type === MSG.OVERLAY_LOGO_SET), 3000, 'logo set');
  assert.deepEqual(logoSet.data, PNG_1PX);

  // Свой шрифт: имя (UTF-8) и файл.
  const upFont = await fetch(`${ORIGIN}/api/overlay/font?name=${encodeURIComponent('Шрифт.ttf')}`,
    { method: 'POST', body: fontBytes, headers: { 'X-VSD-Window': '1', Origin: ORIGIN } });
  assert.equal(upFont.status, 200);
  const fontSet = await waitFor(() => phone.commands.find((x) => x.type === MSG.OVERLAY_FONT_SET), 3000, 'font set');
  const n = fontSet.data.readInt32BE(0);
  assert.equal(fontSet.data.subarray(4, 4 + n).toString('utf8'), 'Шрифт.ttf');
  assert.deepEqual(fontSet.data.subarray(4 + n), fontBytes);

  // Телефон отключился: окно видит последние настройки (live: false), они сохранены на диск.
  await waitFor(() => fs.existsSync(path.join(dataDir, 'overlay.json')), 3000, 'overlay cache');
  c.send({ cmd: 'disconnect' });
  const off = await waitFor(() => { const m = c.last('overlay'); return m && !m.live ? m : null; }, 3000, 'offline state');
  assert.equal(off.state.settings.caption.text, 'Мой канал');
  assert.equal(off.font.name, 'Мой шрифт');
  const cachedFont = await fetch(`${ORIGIN}/api/overlay/font`);
  assert.deepEqual(Buffer.from(await cachedFont.arrayBuffer()), fontBytes);

  // Правка, отправленная уже после отключения: причина названа верно (дело не в версии приложения).
  c.send({ cmd: 'overlaySet', settings: changed });
  const lost = await waitFor(() => c.last('warning'), 3000, 'not connected warning');
  assert.match(lost.text, /не подключён/);
  phone.close();
});

test('старый телефон (без надписей): подписки нет, изменения не отправляются', async () => {
  const phone = await fakePhone(FL.REMOTE | FL.CAMERA_READY);
  const c = openWs();
  await c.opened;
  c.send({ cmd: 'connect', host: `127.0.0.1:${phone.port}` });
  await waitFor(() => c.json.some((m) => m.type === 'status'), 3000, 'status');
  c.send({ cmd: 'overlaySet', settings: SETTINGS });
  await waitFor(() => c.json.find((m) => m.type === 'warning' && /0\.7/.test(m.text)), 3000, 'update warning');
  const up = await fetch(`${ORIGIN}/api/overlay/logo`, { method: 'POST', body: PNG_1PX, headers: { 'X-VSD-Window': '1', Origin: ORIGIN } });
  assert.equal(up.status, 409);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(!phone.commands.some((x) => x.type >= MSG.OVERLAY_GET), 'no overlay commands for an old phone');
  c.send({ cmd: 'disconnect' });
  phone.close();
});

const OWN = { 'X-VSD-Window': '1', Origin: ORIGIN }; // так запросы отправляет наше окно

/** Запрос окна: добавить строку в видео. Картинка текста — красная полоса 60×10 (окно рисует её шрифтом). */
function runTicker(file, headers = OWN) {
  const strip = path.join(dataDir, 'strip.png');
  if (!fs.existsSync(strip)) ffmpeg('-f', 'lavfi', '-i', 'color=c=red:s=60x10', '-frames:v', '1', strip);
  return fetch(`${ORIGIN}/api/ticker/run`, { method: 'POST', headers, body: JSON.stringify({
    file, when: 'start', at: 0, passes: 1, png: 'data:image/png;base64,' + fs.readFileSync(strip).toString('base64'),
    // 160 пикс/с: строка въезжает в 0 с и уходит за 2,4 с; при 1 с её левый край на x = 320 − 160 = 160.
    layout: { textTop: 200, bandTop: 190, bandH: 30, band: true, bandColor: '#000000', bandAlpha: 1, speed: 160, spacing: 200, stripW: 60, frameW: 320 },
  }) });
}

const tickerChosen = (c) => waitFor(() => { const m = c.last('ticker'); return m && m.file && m.state === 'idle' ? m : null; }, 15000, 'probe');
const tickerEnd = (c) => waitFor(() => { const m = c.last('ticker'); return m && (m.state === 'done' || m.state === 'error') ? m : null; }, 60000, 'ticker done');

test('бегущая строка в готовое видео: выбор файла, FFmpeg, новый файл рядом', async (t) => {
  if (!ff.ok) return t.skip('FFmpeg не найден');
  const c = openWs();
  await c.opened;
  // Без выбранного видео запуск не начинается.
  assert.equal((await runTicker(srcVideo)).status, 409);

  c.send({ cmd: 'tickerPick' });
  const picked = await tickerChosen(c);
  assert.equal(picked.file.width, 320);
  assert.equal(picked.file.height, 240);
  assert.ok(Math.abs(picked.file.duration - 4) < 0.2, `duration ${picked.file.duration}`);

  assert.equal((await runTicker(srcVideo, {})).status, 403);
  // Два запроса сразу (двойной щелчок, второе окно) — обработка всё равно одна.
  const answers = await Promise.all([runTicker(srcVideo), runTicker(srcVideo)]);
  assert.deepEqual(answers.map((r) => r.status).sort(), [200, 409], (await Promise.all(answers.map((r) => r.text()))).join(' '));
  const done = await tickerEnd(c);
  assert.equal(done.state, 'done', done.message);
  const out = path.join(videoDir, 'Проба (бегущая строка).mp4');
  assert.match(done.message, /рядом с исходным файлом/);
  assert.ok(fs.existsSync(out), 'output next to the source');
  assert.ok(!fs.existsSync(out + '.part'));

  // Кадр в 1 с: под строкой полоса (чёрная), сама строка красная, выше — исходный цвет.
  const px = ffmpeg('-ss', '1', '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1');
  const at = (x, y) => { const i = (y * 320 + x) * 3; return [px[i], px[i + 1], px[i + 2]]; };
  const red = at(190, 205);
  assert.ok(red[0] > 180 && red[1] < 80 && red[2] < 80, `strip pixel ${red}`);
  const band = at(20, 195);
  assert.ok(band[0] < 40 && band[1] < 40 && band[2] < 40, `band pixel ${band}`);
  const bg = at(20, 100);
  assert.ok(bg[2] > 70 && bg[0] < 60, `background pixel ${bg}`);
  // В 3 с строка уже ушла, полосы тоже нет.
  const px3 = ffmpeg('-ss', '3', '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1');
  const b3 = [px3[(195 * 320 + 20) * 3], px3[(195 * 320 + 20) * 3 + 1], px3[(195 * 320 + 20) * 3 + 2]];
  assert.ok(b3[2] > 70, `no band after the ticker: ${b3}`);
  c.ws.close();
});

test('папка видео закрыта для записи: результат — в папке записей, и окно называет её', async (t) => {
  if (!ff.ok || process.platform !== 'win32') return t.skip('нужны Windows и FFmpeg');
  const c = openWs();
  await c.opened;
  c.send({ cmd: 'tickerPick' });
  await tickerChosen(c);
  const icacls = (...args) => execFileSync('icacls', [videoDir, ...args], { windowsHide: true, stdio: 'ignore' });
  icacls('/deny', '*S-1-1-0:(WD)');
  try {
    assert.equal((await runTicker(srcVideo)).status, 200);
    const done = await tickerEnd(c);
    assert.equal(done.state, 'done', done.message);
    const rec = path.join(dataDir, 'rec');
    assert.ok(done.message.includes(`в папке «${rec}»`), done.message);
    assert.ok(fs.existsSync(path.join(rec, done.output)));
  } finally {
    icacls('/remove:d', '*S-1-1-0');
  }
  c.ws.close();
});

test('пока открывается одно видео, выбрали другое: остаётся последнее выбранное', async (t) => {
  if (!ff.ok || process.platform !== 'win32') return t.skip('нужны Windows и FFmpeg');
  // Вместо файла на медленном диске — именованный канал: FFmpeg ждёт из него данных, пока мы его не закроем.
  const slow = `\\\\.\\pipe\\vsd-test-${process.pid}`;
  const readers = [];
  let opens = 0;
  let released = false;
  const disk = net.createServer((s) => {
    opens++;
    s.on('error', () => {});
    if (released) s.destroy(); else readers.push(s);
  });
  await new Promise((resolve) => disk.listen(slow, resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-slow-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ tickerRecent: [srcVideo] }));
  const port = HTTP_PORT + 2;
  const srv = await startServer(port, { VSD_DATA_DIR: dir, VSD_RECORD_DIR: path.join(dir, 'rec'), VSD_TEST_PICK: slow });
  try {
    const c = openWs(port);
    await c.opened;
    c.send({ cmd: 'tickerRecent' });
    await waitFor(() => c.last('ticker').recent.length, 5000, 'recent list');
    c.send({ cmd: 'tickerPick' });
    await waitFor(() => readers.length, 15000, 'slow file is being read');
    // «Выбрать видео…» действует и сейчас: окно выбора уже закрыто, ждать медленный файл незачем.
    const tries = () => c.json.filter((m) => m.type === 'ticker' && m.state === 'probing').length;
    const first = tries();
    c.send({ cmd: 'tickerPick' });
    await waitFor(() => tries() > first, 5000, 'another choice is accepted');
    c.send({ cmd: 'tickerUse', file: srcVideo });
    await tickerChosen(c);
    // Первый файл «дочитался» (и не открылся) — на выбор это уже не влияет.
    const before = opens;
    released = true;
    for (const s of readers) s.destroy();
    await waitFor(() => opens > before, 15000, 'second attempt to read the slow file');
    await new Promise((r) => setTimeout(r, 700));
    const last = c.last('ticker');
    assert.equal(last.state, 'idle', last.message);
    assert.equal(last.file && last.file.file, srcVideo);
    c.ws.close();
  } finally {
    srv.kill();
    disk.close();
    await new Promise((r) => setTimeout(r, 100));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('видео на выключенном сетевом диске в списке недавних не останавливает сервер', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-net-'));
  const rec = path.join(dir, 'rec');
  fs.mkdirSync(rec);
  fs.writeFileSync(path.join(rec, 'Запись.mp4'), '');
  // Адрес из диапазона для примеров: такого компьютера нет, Windows ищет его около 20 с (а потом какое-то время
  // помнит, что не нашла, — поэтому адрес каждый раз другой).
  const nobody = `\\\\192.0.2.${1 + Math.floor(Math.random() * 254)}`;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ tickerRecent: [`${nobody}\\видео\\старое.mp4`] }));
  const port = HTTP_PORT + 3;
  const srv = await startServer(port, { VSD_DATA_DIR: dir, VSD_RECORD_DIR: rec });
  try {
    const c = openWs(port);
    await c.opened;
    c.send({ cmd: 'tickerRecent' });
    const soon = 12000; // меньше, чем молчит диск, но с запасом: на загруженном компьютере и сам запуск идёт секунды
    await waitFor(() => c.last('ticker'), soon, 'answer without waiting for the disk');
    const ping = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(soon) });
    assert.equal(ping.status, 200);
    await waitFor(() => c.last('ticker').recent.some((r) => r.name === 'Запись.mp4'), soon, 'other videos in the list');
    c.ws.close();
  } finally {
    srv.kill();
    await new Promise((r) => setTimeout(r, 100));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('остановка сервера перед удалением программы: POST /api/quit только от нашего окна', async () => {
  const port = HTTP_PORT + 1;
  const base = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-quit-'));
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', String(port), '--no-discovery'],
    { env: { ...process.env, VSD_DATA_DIR: dir, VSD_RECORD_DIR: path.join(dir, 'rec') }, stdio: 'ignore' });
  const exited = new Promise((resolve) => srv.on('exit', (code) => resolve(code)));
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      up = !!(await fetch(`${base}/api/ping`).then((r) => r.json()).catch(() => null));
      if (!up) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(up, 'server started');
    assert.equal((await fetch(`${base}/api/quit`, { method: 'POST' })).status, 403);
    assert.equal((await fetch(`${base}/api/quit`, { method: 'GET', headers: { 'X-VSD-Window': '1' } })).status, 403);
    assert.equal((await fetch(`${base}/api/quit`, { method: 'POST', headers: { 'X-VSD-Window': '1', Origin: 'http://evil.example' } })).status, 403);
    assert.equal((await fetch(`${base}/api/quit`, { method: 'POST', headers: { 'X-VSD-Window': '1' } })).status, 200);
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 5000))]);
    assert.equal(code, 0);
  } finally {
    srv.kill();
    await new Promise((r) => setTimeout(r, 100));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
