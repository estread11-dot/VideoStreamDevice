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

const ff = findFfmpeg();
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

function openWs() {
  const ws = new WebSocket(`ws://127.0.0.1:${HTTP_PORT}/ws`, { headers: { Origin: ORIGIN } });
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

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-ov-'));
  videoDir = path.join(dataDir, 'Мои видео');
  fs.mkdirSync(videoDir);
  srcVideo = path.join(videoDir, 'Проба.mp4');
  if (ff.ok) {
    // 4 с, 320×240, со звуком — на этом видео проверяем бегущую строку.
    execFileSync(ff.path, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x204060:s=320x240:r=25',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '4', '-pix_fmt', 'yuv420p',
      ...(ff.videoEncoder === 'libx264' ? ['-c:v', 'libx264', '-preset', 'ultrafast'] : []),
      ...(ff.audioEncoder ? ['-c:a', ff.audioEncoder] : ['-an']), srcVideo], { windowsHide: true });
  }
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', String(HTTP_PORT), '--no-discovery'], {
    env: { ...process.env, VSD_DATA_DIR: dataDir, VSD_RECORD_DIR: path.join(dataDir, 'rec'), VSD_TEST_PICK: srcVideo }, stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    const ok = await fetch(`${ORIGIN}/api/ping`).then((r) => r.json()).catch(() => null);
    if (ok && ok.app === 'vsd-monitor') return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('server did not start');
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

test('бегущая строка в готовое видео: выбор файла, FFmpeg, новый файл рядом', { skip: !ff.ok && 'FFmpeg не найден' }, async () => {
  const c = openWs();
  await c.opened;
  // Без выбранного видео запуск не начинается.
  const early = await fetch(`${ORIGIN}/api/ticker/run`, { method: 'POST', headers: { 'X-VSD-Window': '1', Origin: ORIGIN },
    body: JSON.stringify({ file: srcVideo }) });
  assert.equal(early.status, 409);

  c.send({ cmd: 'tickerPick' });
  const picked = await waitFor(() => { const m = c.last('ticker'); return m && m.file && m.state === 'idle' ? m : null; }, 15000, 'probe');
  assert.equal(picked.file.width, 320);
  assert.equal(picked.file.height, 240);
  assert.ok(Math.abs(picked.file.duration - 4) < 0.2, `duration ${picked.file.duration}`);

  // Картинка текста: красная полоса 60×10 (окно рисует её шрифтом; здесь — FFmpeg).
  const strip = path.join(dataDir, 'strip.png');
  execFileSync(ff.path, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=60x10', '-frames:v', '1', strip], { windowsHide: true });
  const png = 'data:image/png;base64,' + fs.readFileSync(strip).toString('base64');
  const body = {
    file: picked.file.file, when: 'start', at: 0, passes: 1, png,
    // 160 пикс/с: строка въезжает в 0 с и уходит за 2,4 с; при 1 с её левый край на x = 320 − 160 = 160.
    layout: { textTop: 200, bandTop: 190, bandH: 30, band: true, bandColor: '#000000', bandAlpha: 1, speed: 160, spacing: 200, stripW: 60, frameW: 320 },
  };
  const noHeader = await fetch(`${ORIGIN}/api/ticker/run`, { method: 'POST', body: JSON.stringify(body) });
  assert.equal(noHeader.status, 403);
  const r = await fetch(`${ORIGIN}/api/ticker/run`, { method: 'POST', headers: { 'X-VSD-Window': '1', Origin: ORIGIN }, body: JSON.stringify(body) });
  assert.equal(r.status, 200, await r.text());
  const done = await waitFor(() => { const m = c.last('ticker'); return m && (m.state === 'done' || m.state === 'error') ? m : null; }, 60000, 'ticker done');
  assert.equal(done.state, 'done', done.message);
  const out = path.join(videoDir, 'Проба (бегущая строка).mp4');
  assert.ok(fs.existsSync(out), 'output next to the source');
  assert.ok(!fs.existsSync(out + '.part'));

  // Кадр в 1 с: под строкой полоса (чёрная), сама строка красная, выше — исходный цвет.
  const px = execFileSync(ff.path, ['-hide_banner', '-loglevel', 'error', '-ss', '1', '-i', out, '-frames:v', '1',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { windowsHide: true, maxBuffer: 1 << 22 });
  const at = (x, y) => { const i = (y * 320 + x) * 3; return [px[i], px[i + 1], px[i + 2]]; };
  const red = at(190, 205);
  assert.ok(red[0] > 180 && red[1] < 80 && red[2] < 80, `strip pixel ${red}`);
  const band = at(20, 195);
  assert.ok(band[0] < 40 && band[1] < 40 && band[2] < 40, `band pixel ${band}`);
  const bg = at(20, 100);
  assert.ok(bg[2] > 70 && bg[0] < 60, `background pixel ${bg}`);
  // В 3 с строка уже ушла, полосы тоже нет.
  const px3 = execFileSync(ff.path, ['-hide_banner', '-loglevel', 'error', '-ss', '3', '-i', out, '-frames:v', '1',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { windowsHide: true, maxBuffer: 1 << 22 });
  const b3 = [px3[(195 * 320 + 20) * 3], px3[(195 * 320 + 20) * 3 + 1], px3[(195 * 320 + 20) * 3 + 2]];
  assert.ok(b3[2] > 70, `no band after the ticker: ${b3}`);
  c.ws.close();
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
