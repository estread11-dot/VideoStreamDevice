'use strict';
// Сквозной тест сервера: поддельный «телефон» (TCP, протокол VSD1) -> server.js -> WebSocket-клиент.
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const HTTP_PORT = 18770 + Math.floor(Math.random() * 1000);
const ORIGIN = `http://127.0.0.1:${HTTP_PORT}`;
const MAGIC = 0x56534431;

function phoneMessage(type, { rotation = 0, flags = 0, sentAt = 0n, recordingMs = 0n, rtt = -1, payload = Buffer.alloc(0) } = {}) {
  const h = Buffer.alloc(40);
  h.writeInt32BE(MAGIC, 0); h.writeInt32BE(type, 4); h.writeInt32BE(rotation, 8); h.writeInt32BE(flags, 12);
  h.writeBigInt64BE(sentAt, 16); h.writeBigInt64BE(recordingMs, 24); h.writeInt32BE(rtt, 32); h.writeInt32BE(payload.length, 36);
  return Buffer.concat([h, payload]);
}

/** Поддельный телефон: запоминает сокеты и полученные ACK. */
function fakePhone() {
  const phone = { sockets: [], acks: [], pings: 0, connections: 0 };
  phone.server = net.createServer((s) => {
    phone.connections++;
    phone.sockets.push(s);
    let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 12) {
        const type = buf.readInt32BE(0);
        const value = buf.readBigInt64BE(4);
        buf = buf.subarray(12);
        if (type === 10) phone.acks.push(value);
        if (type === 11) phone.pings++;
      }
    });
    s.on('error', () => {});
  });
  return new Promise((resolve) => phone.server.listen(0, '127.0.0.1', () => {
    phone.port = phone.server.address().port;
    resolve(phone);
  }));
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

function openWs(origin = ORIGIN) {
  const ws = new WebSocket(`ws://127.0.0.1:${HTTP_PORT}/ws`, { headers: { Origin: origin } });
  ws.binaryType = 'arraybuffer';
  const client = { ws, json: [], frames: [] };
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') client.json.push(JSON.parse(ev.data));
    else client.frames.push(Buffer.from(ev.data));
  });
  client.opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(true));
    ws.addEventListener('error', () => reject(new Error('ws error')));
    ws.addEventListener('close', () => reject(new Error('ws closed')));
  });
  client.send = (o) => ws.send(JSON.stringify(o));
  client.lastState = () => [...client.json].reverse().find((m) => m.type === 'state' || m.type === 'hello');
  return client;
}

let server;
let dataDir;

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-test-'));
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', String(HTTP_PORT), '--no-discovery'], {
    env: { ...process.env, VSD_DATA_DIR: dataDir, VSD_RECORD_DIR: path.join(dataDir, 'rec') }, stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    const ok = await fetch(`http://127.0.0.1:${HTTP_PORT}/api/ping`).then((r) => r.json()).catch(() => null);
    if (ok && ok.app === 'vsd-monitor') return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('server did not start');
});

test.after(() => {
  server.kill();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('отдаёт страницу приложения, манифест и значок', async () => {
  const html = await (await fetch(`${ORIGIN}/`)).text();
  assert.match(html, /Монитор камеры/);
  const manifest = await (await fetch(`${ORIGIN}/manifest.webmanifest`)).json();
  assert.equal(manifest.display, 'standalone');
  const icon = await fetch(`${ORIGIN}/icon-192.png`);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  const outside = await fetch(`${ORIGIN}/..%2Fserver.js`);
  assert.notEqual(outside.status, 200);
});

test('чужой сайт не может подключиться к серверу', async () => {
  const evil = openWs('https://evil.example');
  await assert.rejects(evil.opened);
});

test('кадры идут с телефона в окно, ACK уходит на телефон, задержка не копится', async () => {
  const phone = await fakePhone();
  const c = openWs();
  await c.opened;
  await waitFor(() => c.json.find((m) => m.type === 'hello'), 3000, 'hello');

  c.send({ cmd: 'connect', host: `127.0.0.1:${phone.port}` });
  await waitFor(() => phone.sockets.length === 1, 3000, 'phone connection');
  const s = phone.sockets[0];

  const jpeg1 = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
  s.write(phoneMessage(1, { rotation: 90, flags: 3, sentAt: 1111n, recordingMs: 5000n, rtt: 42, payload: jpeg1 }));
  await waitFor(() => c.frames.length === 1, 3000, 'frame 1');
  assert.equal(c.frames[0].readInt32BE(0), 90);
  assert.deepEqual(c.frames[0].subarray(4), jpeg1);
  await waitFor(() => phone.acks.includes(1111n), 3000, 'ack 1111');

  const state = c.json.find((m) => m.type === 'state' && m.state === 'connected');
  assert.ok(state, 'state connected');
  const status = c.json.find((m) => m.type === 'status');
  assert.equal(status.flags, 3);
  assert.equal(status.recordingMs, 5000);
  assert.equal(status.rttMs, 42);

  // Окно ещё не подтвердило кадр 1 — кадр 2 ему не отправляется (пропускается).
  s.write(phoneMessage(1, { sentAt: 2222n, payload: Buffer.from([0xff, 0xd8, 2]) }));
  await waitFor(() => phone.acks.includes(2222n), 3000, 'ack 2222');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(c.frames.length, 1, 'frame 2 skipped while window is busy');

  // После подтверждения окном следующий кадр приходит.
  c.send({ cmd: 'ack' });
  await new Promise((r) => setTimeout(r, 100));
  s.write(phoneMessage(1, { rotation: 0, sentAt: 3333n, payload: Buffer.from([0xff, 0xd8, 3]) }));
  await waitFor(() => c.frames.length === 2, 3000, 'frame 3');
  assert.equal(c.frames[1][6], 3);

  // Телефон пропал — сервер переподключается сам.
  s.destroy();
  await waitFor(() => c.json.some((m) => m.type === 'state' && m.state === 'reconnecting'), 3000, 'reconnecting');
  await waitFor(() => phone.connections >= 2, 5000, 'reconnect');
  phone.sockets[phone.sockets.length - 1].write(phoneMessage(2, { flags: 1, recordingMs: 9000n }));
  await waitFor(() => c.lastState().state === 'connected', 3000, 'connected again');

  // Пинги идут, чтобы телефон не считал зрителя пропавшим.
  assert.ok(phone.pings >= 1);

  // Отключение по кнопке.
  c.send({ cmd: 'disconnect' });
  await waitFor(() => c.lastState().state === 'idle', 3000, 'idle');

  // Адрес запомнен для автоподключения.
  const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  assert.equal(cfg.lastHost, `127.0.0.1:${phone.port}`);

  c.ws.close();
  phone.server.close();
  for (const sock of phone.sockets) sock.destroy();
});

test('неверный адрес отклоняется с понятным сообщением', async () => {
  const c = openWs();
  await c.opened;
  c.send({ cmd: 'connect', host: 'http://bad host/' });
  const w = await waitFor(() => c.json.find((m) => m.type === 'warning'), 3000, 'warning');
  assert.match(w.text, /Неверный адрес/);
  c.ws.close();
});

test('не-камера по адресу: понятное предупреждение', async () => {
  const other = net.createServer((s) => { s.on('error', () => {}); s.write(Buffer.alloc(64, 0x41)); });
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  const c = openWs();
  await c.opened;
  c.send({ cmd: 'connect', host: `127.0.0.1:${other.address().port}` });
  const w = await waitFor(() => c.json.find((m) => m.type === 'warning'), 3000, 'warning');
  assert.match(w.text, /не приложение-камера/);
  c.send({ cmd: 'disconnect' });
  c.ws.close();
  other.close();
});
