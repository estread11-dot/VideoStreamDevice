'use strict';
// Управление телефоном и запись на компьютер: поддельный телефон (протокол VSD1 v2) ->
// server.js -> WebSocket-клиент. Запись проверяется настоящим FFmpeg и ffprobe.
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { findFfmpeg } = require('../lib/recorder');
const { splitAnnexB, NAL } = require('../lib/tsmux');

const HTTP_PORT = 20770 + Math.floor(Math.random() * 1000);
const ORIGIN = `http://127.0.0.1:${HTTP_PORT}`;
const MAGIC = 0x56534431;
const FL = {
  RECORDING: 1, AUDIO: 2, TORCH: 8, HAS_FLASH: 16, REMOTE: 128, PC_RECORDING: 256, CAMERA_READY: 1024,
  H264: 2048, PC_VIDEO: 4096, HEVC: 8192,
};
const MSG = { FRAME: 1, STATUS: 2, AUDIO: 4, VIDEO: 5, ACK: 10, PING: 11, TORCH: 12, PHONE_RECORD: 13, PC_RECORD: 14 };
const VIDEO = { KEY: 1, CONFIG: 2, HEVC: 4 };

const ff = findFfmpeg();
// Всё, что открыли тесты: закрывается в конце, даже если тест упал на середине.
const opened = { phones: [], clients: [] };

function message(type, { rotation = 0, flags = 0, sentAt = 0n, payload = Buffer.alloc(0) } = {}) {
  const h = Buffer.alloc(40);
  h.writeInt32BE(MAGIC, 0); h.writeInt32BE(type, 4); h.writeInt32BE(rotation, 8); h.writeInt32BE(flags, 12);
  h.writeBigInt64BE(BigInt(sentAt), 16); h.writeBigInt64BE(0n, 24); h.writeInt32BE(-1, 32); h.writeInt32BE(payload.length, 36);
  return Buffer.concat([h, payload]);
}

/** Поддельный телефон: принимает команды, по запросу шлёт кадры и звук. */
function fakePhone(initialFlags) {
  const phone = { flags: initialFlags, commands: [], sockets: [], socket: null };
  opened.phones.push(phone);
  phone.server = net.createServer((s) => {
    phone.sockets.push(s);
    phone.socket = s;
    s.on('error', () => {});
    let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 12) {
        const type = buf.readInt32BE(0);
        const value = Number(buf.readBigInt64BE(4));
        buf = buf.subarray(12);
        if (type !== MSG.ACK && type !== MSG.PING) phone.commands.push({ type, value });
        if (phone.onCommand) phone.onCommand(type, value);
      }
    });
    s.write(message(MSG.STATUS, { flags: phone.flags }));
  });
  phone.status = () => { if (phone.socket && !phone.socket.destroyed) phone.socket.write(message(MSG.STATUS, { flags: phone.flags })); };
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
  const c = { ws, json: [], frames: 0 };
  opened.clients.push(c);
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') c.json.push(JSON.parse(ev.data));
    else { c.frames++; ws.send(JSON.stringify({ cmd: 'ack' })); }
  });
  c.opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(true));
    ws.addEventListener('error', () => reject(new Error('ws error')));
  });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.last = (type) => [...c.json].reverse().find((m) => m.type === type);
  return c;
}

let server, dataDir, recordDir;

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-ctl-'));
  recordDir = path.join(dataDir, 'Видео записи');
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', String(HTTP_PORT), '--no-discovery'], {
    env: { ...process.env, VSD_DATA_DIR: dataDir, VSD_RECORD_DIR: recordDir, VSD_KEEP_AWAKE: '0' }, stdio: 'ignore',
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
  for (const p of opened.phones) {
    if (p.stop) p.stop();
    p.server.close();
    for (const sk of p.sockets) sk.destroy();
  }
  server.kill();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('подсветка и запись на телефон: команды доходят до телефона', async () => {
  const phone = await fakePhone(FL.REMOTE | FL.HAS_FLASH | FL.CAMERA_READY | FL.AUDIO);
  const c = openWs();
  await c.opened;
  c.send({ cmd: 'connect', host: `127.0.0.1:${phone.port}` });
  await waitFor(() => c.json.some((m) => m.type === 'status'), 3000, 'status');

  c.send({ cmd: 'torch', on: true });
  await waitFor(() => phone.commands.some((x) => x.type === MSG.TORCH && x.value === 1), 3000, 'torch on');
  c.send({ cmd: 'torch', on: false });
  await waitFor(() => phone.commands.some((x) => x.type === MSG.TORCH && x.value === 0), 3000, 'torch off');

  c.send({ cmd: 'phoneRecord', on: true });
  await waitFor(() => phone.commands.some((x) => x.type === MSG.PHONE_RECORD && x.value === 1), 3000, 'phone record');

  // Телефон уже пишет — запись на компьютер не начинается.
  phone.flags |= FL.RECORDING;
  phone.status();
  await waitFor(() => c.last('status') && (c.last('status').flags & FL.RECORDING), 3000, 'recording flag');
  c.send({ cmd: 'pcRecord', on: true });
  const w = await waitFor(() => c.json.find((m) => m.type === 'warning' && /уже записывает/.test(m.text)), 3000, 'busy warning');
  assert.ok(w);
  assert.ok(!phone.commands.some((x) => x.type === MSG.PC_RECORD), 'PC record must not be requested');

  c.send({ cmd: 'disconnect' });
  c.ws.close();
  phone.server.close();
  for (const s of phone.sockets) s.destroy();
});

test('старый телефон (без команд): ничего не отправляем, объясняем', async () => {
  const phone = await fakePhone(FL.HAS_FLASH | FL.AUDIO); // нет FLAG_REMOTE
  const c = openWs();
  await c.opened;
  c.send({ cmd: 'connect', host: `127.0.0.1:${phone.port}` });
  await waitFor(() => c.json.some((m) => m.type === 'status'), 3000, 'status');
  c.send({ cmd: 'torch', on: true });
  const w = await waitFor(() => c.json.find((m) => m.type === 'warning' && /версии 0\.2/.test(m.text)), 3000, 'update warning');
  assert.ok(w);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(phone.commands.length, 0);
  c.send({ cmd: 'disconnect' });
  c.ws.close();
  phone.server.close();
  for (const s of phone.sockets) s.destroy();
});

test('запись на компьютер: MP4 с повёрнутым видео и звуком нужной длительности', { skip: !ff.ok && 'FFmpeg не найден' }, async () => {
  // Тестовый JPEG 640×360 (как поток телефона, лежащий «на боку»).
  const jpeg = execFileSync(ff.path, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=1',
    '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'], { windowsHide: true });
  assert.ok(jpeg.length > 1000);

  const phone = await fakePhone(FL.REMOTE | FL.CAMERA_READY | FL.AUDIO);
  let streaming = null;
  phone.stop = () => clearInterval(streaming);
  phone.onCommand = (type, value) => {
    if (type !== MSG.PC_RECORD) return;
    if (value === 1) {
      // Как настоящий телефон: «сигнал», пауза, затем звук и кадры с временем съёмки.
      setTimeout(() => {
        phone.flags |= FL.PC_RECORDING;
        phone.status();
        const rate = 48000;
        const t0 = Date.now();
        let frameNo = 0, audioNo = 0;
        streaming = setInterval(() => {
          const elapsed = Date.now() - t0;
          // Пропуск 300 мс посередине (как кратковременная потеря связи).
          const gap = elapsed > 900 && elapsed < 1200;
          while (frameNo * 1000 / 30 <= elapsed) {
            const captureMs = 1_000_000 + Math.round(frameNo * 1000 / 30);
            if (!gap) phone.socket.write(message(MSG.FRAME, { rotation: 90, flags: phone.flags, sentAt: captureMs, payload: jpeg }));
            frameNo++;
          }
          while (audioNo * 40 <= elapsed) {
            const n = rate / 25;
            const pcm = Buffer.alloc(8 + n * 2);
            const startUs = (1_000_000 * 1000) + audioNo * 40_000;
            pcm.writeBigInt64BE(BigInt(startUs), 0);
            for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 440 * (audioNo * n + i) / rate)), 8 + i * 2);
            if (!gap) phone.socket.write(message(MSG.AUDIO, { rotation: rate, flags: phone.flags, sentAt: Date.now(), payload: pcm }));
            audioNo++;
          }
        }, 10);
      }, 300);
    } else if (value === 0) {
      clearInterval(streaming);
      phone.flags &= ~FL.PC_RECORDING;
      phone.status();
    }
  };

  const c = openWs();
  await c.opened;
  c.send({ cmd: 'connect', host: `127.0.0.1:${phone.port}` });
  await waitFor(() => c.json.some((m) => m.type === 'status'), 3000, 'status');

  c.send({ cmd: 'pcRecord', on: true });
  await waitFor(() => c.last('pc') && c.last('pc').state === 'recording', 5000, 'recording');
  assert.ok(phone.commands.some((x) => x.type === MSG.PC_RECORD && x.value === 1));
  await new Promise((r) => setTimeout(r, 2400));
  c.send({ cmd: 'pcRecord', on: false });
  const done = await waitFor(() => {
    const m = c.last('pc');
    return m && m.state === 'idle' && m.lastSaved ? m : null;
  }, 30000, 'saved');
  assert.ok(phone.commands.some((x) => x.type === MSG.PC_RECORD && x.value === 0), 'phone told to stop');

  const file = done.lastSaved.file;
  assert.ok(file.endsWith('.mp4'), file);
  assert.ok(file.startsWith(recordDir), 'saved in the chosen folder');
  assert.ok(fs.existsSync(file));
  assert.ok(!fs.readdirSync(recordDir).some((f) => f.endsWith('.mkv')), 'temporary MKV removed');

  const probe = JSON.parse(execFileSync(ff.path.replace(/ffmpeg(\.exe)?$/i, (m) => m.replace('ffmpeg', 'ffprobe')),
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { windowsHide: true, encoding: 'utf8' }));
  const v = probe.streams.find((s) => s.codec_type === 'video');
  const a = probe.streams.find((s) => s.codec_type === 'audio');
  assert.equal(v.codec_name, 'h264');
  assert.equal(`${v.width}x${v.height}`, '360x640', 'кадр повёрнут на 90° (вертикальное видео)');
  assert.ok(a, 'есть звук');
  assert.equal(a.codec_name, 'aac');
  const vd = Number(v.duration), ad = Number(a.duration);
  // ~2,4 с записи минус ~0,3 с на запуск; пропуск в середине заполнен, а не вырезан.
  assert.ok(vd > 1.7 && vd < 2.8, `video duration ${vd}`);
  assert.ok(Math.abs(vd - ad) < 0.25, `audio ${ad} vs video ${vd}`);

  c.send({ cmd: 'disconnect' });
  c.ws.close();
  phone.server.close();
  for (const s of phone.sockets) s.destroy();
});

test('звук и картинка совпадают по времени, даже если звук приходит по сети позже', { skip: !ff.ok && 'FFmpeg не найден' }, async () => {
  const jpg = (color) => execFileSync(ff.path, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=${color}:size=640x360:rate=1`,
    '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'], { windowsHide: true });
  const black = jpg('black'), white = jpg('white');
  const EVENT_S = 1.5;   // в этот момент картинка становится белой и начинается звук
  const AUDIO_LAG_MS = 150;

  const phone = await fakePhone(FL.REMOTE | FL.CAMERA_READY | FL.AUDIO);
  let timer = null;
  phone.stop = () => clearInterval(timer);
  phone.onCommand = (type, value) => {
    if (type !== MSG.PC_RECORD) return;
    if (value !== 1) { clearInterval(timer); phone.flags &= ~FL.PC_RECORDING; phone.status(); return; }
    phone.flags |= FL.PC_RECORDING;
    phone.status();
    const rate = 48000, n = rate / 25, base = 5_000_000;
    const t0 = Date.now();
    let f = 0, a = 0;
    timer = setInterval(() => {
      const el = Date.now() - t0;
      while (f * 1000 / 30 <= el) {
        const jitter = (f % 3) * 4 - 4; // ±4 мс дрожания времени съёмки
        const t = f / 30;
        phone.socket.write(message(MSG.FRAME, { rotation: 0, flags: phone.flags, sentAt: base + Math.round(t * 1000) + jitter, payload: t >= EVENT_S ? white : black }));
        f++;
      }
      while (a * 40 + AUDIO_LAG_MS <= el) { // звук отправляется на 150 мс позже съёмки
        const pcm = Buffer.alloc(8 + n * 2);
        pcm.writeBigInt64BE(BigInt(base * 1000 + a * 40_000), 0);
        for (let i = 0; i < n; i++) {
          const t = (a * n + i) / rate;
          pcm.writeInt16LE(t >= EVENT_S ? Math.round(12000 * Math.sin(2 * Math.PI * 660 * t)) : 0, 8 + i * 2);
        }
        phone.socket.write(message(MSG.AUDIO, { rotation: rate, flags: phone.flags, sentAt: Date.now(), payload: pcm }));
        a++;
      }
    }, 5);
  };

  const c = openWs();
  await c.opened;
  c.send({ cmd: 'connect', host: `127.0.0.1:${phone.port}` });
  await waitFor(() => c.json.some((m) => m.type === 'status'), 3000, 'status');
  const savedBefore = (c.last('pc') && c.last('pc').lastSaved) ? c.last('pc').lastSaved.at : 0;
  c.send({ cmd: 'pcRecord', on: true });
  await waitFor(() => c.last('pc') && c.last('pc').state === 'recording', 5000, 'recording');
  await new Promise((r) => setTimeout(r, 2800));
  c.send({ cmd: 'pcRecord', on: false });
  const done = await waitFor(() => {
    const m = c.last('pc');
    return m && m.state === 'idle' && m.lastSaved && m.lastSaved.at !== savedBefore ? m : null;
  }, 30000, 'saved');
  const file = done.lastSaved.file;

  // Момент, когда картинка стала белой: FFmpeg печатает время и среднюю яркость каждого кадра.
  const luma = spawnSync(ff.path, ['-hide_banner', '-nostats', '-i', file, '-an',
    '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-', '-f', 'null', '-'],
  { windowsHide: true, encoding: 'utf8' }).stdout;
  let whiteAt = null, pts = null;
  for (const line of luma.split(/\r?\n/)) {
    const t = /pts_time:([\d.]+)/.exec(line);
    if (t) pts = Number(t[1]);
    const y = /YAVG=([\d.]+)/.exec(line);
    if (y && Number(y[1]) > 128 && whiteAt === null) whiteAt = pts;
  }
  assert.ok(whiteAt !== null, 'white frame found');
  // Момент, когда началась звуковая вспышка (silencedetect пишет в stderr).
  const sd = spawnSync(ff.path, ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'silencedetect=n=-30dB:d=0.1', '-f', 'null', '-'],
    { windowsHide: true, encoding: 'utf8' }).stderr;
  const m = /silence_end: ([\d.]+)/.exec(sd);
  assert.ok(m, 'audio burst found');
  const soundAt = Number(m[1]);
  const diffMs = Math.round((soundAt - whiteAt) * 1000);
  console.log(`white frame at ${whiteAt}s, sound at ${soundAt}s, diff ${diffMs} ms`);
  assert.ok(Math.abs(diffMs) <= 45, `A/V offset ${diffMs} ms`);

  c.send({ cmd: 'disconnect' });
  c.ws.close();
  phone.server.close();
  for (const s of phone.sockets) s.destroy();
});

// ---------------- Запись сжатым видео (телефон 0.6+): H.264 и H.265 без пересжатия ----------------

const ffprobePath = () => ff.path.replace(/ffmpeg(\.exe)?$/i, (m) => m.replace('ffmpeg', 'ffprobe'));
const hasEncoder = (name) => ff.ok && new RegExp(`\\s${name}\\s`).test(execFileSync(ff.path, ['-hide_banner', '-encoders'], { windowsHide: true, encoding: 'utf8' }));

/**
 * Сжатое видео 640×360, как его выдаёт аппаратный кодировщик телефона: параметры кодека отдельным
 * куском, затем кадры в формате Annex-B без разделителей (AUD).
 */
function phoneStream(codec, inputArgs) {
  const enc = codec === 'hevc'
    ? ['-c:v', 'libx265', '-x265-params', 'keyint=30:min-keyint=30:bframes=0:aud=1:log-level=error', '-f', 'hevc']
    : ['-c:v', 'libx264', '-bf', '0', '-g', '30', '-x264-params', 'aud=1', '-f', 'h264'];
  const es = execFileSync(ff.path, ['-hide_banner', '-loglevel', 'error', ...inputArgs, '-pix_fmt', 'yuv420p', ...enc, 'pipe:1'],
    { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const nal = NAL[codec];
  const aus = [];
  let cur = null;
  for (const n of splitAnnexB(es)) {
    const t = nal.type(n[0]);
    if (nal.isAud(t)) { cur = []; aus.push(cur); continue; }
    if (!cur) { cur = []; aus.push(cur); }
    cur.push(n);
  }
  const annexB = (list) => Buffer.concat(list.flatMap((n) => [Buffer.from([0, 0, 0, 1]), n]));
  const isParam = (n) => nal.isParam(nal.type(n[0]));
  return {
    config: annexB(aus[0].filter(isParam)),
    frames: aus.map((au) => ({
      key: au.some((n) => nal.isKey(nal.type(n[0]))),
      data: annexB(au.filter((n) => !isParam(n))),
    })),
  };
}

function videoMessage(flags, rotation, ptsUs, frameFlags, data) {
  const p = Buffer.alloc(20 + data.length);
  p.writeBigInt64BE(BigInt(ptsUs), 0);
  p.writeInt32BE(frameFlags, 8);
  p.writeInt32BE(640, 12);
  p.writeInt32BE(360, 16);
  data.copy(p, 20);
  return message(MSG.VIDEO, { rotation, flags, sentAt: Date.now(), payload: p });
}

/**
 * Поддельный телефон 0.6: по команде MSG_PC_RECORD шлёт сжатое видео (повёрнутое на 90°, как при
 * вертикальной съёмке) и звук. Сначала — два «чужих» кадра без ключевого (их надо пропустить),
 * затем параметры кодека и кадры в реальном времени. tone(t) — звук в момент t (с).
 */
async function videoPhone(flags, stream, { codec, audioLagMs, tone }) {
  const phone = await fakePhone(flags);
  phone.requests = [];
  let timer = null;
  phone.stop = () => clearInterval(timer);
  phone.onCommand = (type, value) => {
    if (type !== MSG.PC_RECORD) return;
    const action = value % 256;
    phone.requests.push({ action, height: Math.floor(value / 256) % 65536, codec: Math.floor(value / 16777216) % 256 });
    if (action !== 1) { clearInterval(timer); phone.flags &= ~(FL.PC_RECORDING | FL.PC_VIDEO); phone.status(); return; }
    setTimeout(() => {
      phone.flags |= FL.PC_RECORDING | FL.PC_VIDEO;
      phone.status();
      const hevc = codec === 'hevc' ? VIDEO.HEVC : 0;
      const rate = 48000, n = rate / 25, base = 7_000_000_000; // мкс, часы телефона
      const send = (b) => { if (phone.socket && !phone.socket.destroyed) phone.socket.write(b); };
      send(videoMessage(phone.flags, 90, base - 200_000, hevc, stream.frames[3].data));
      send(videoMessage(phone.flags, 90, base - 166_667, hevc, stream.frames[4].data));
      send(videoMessage(phone.flags, 90, 0, VIDEO.CONFIG | hevc, stream.config));
      const t0 = Date.now();
      let f = 0, a = 0;
      timer = setInterval(() => {
        const el = Date.now() - t0;
        // Звук — столько же, сколько видео (настоящий телефон присылает их вместе).
        while (a * 40 + audioLagMs <= el && a * 40 < stream.frames.length * 1000 / 30) {
          const pcm = Buffer.alloc(8 + n * 2);
          pcm.writeBigInt64BE(BigInt(base + a * 40_000), 0);
          for (let i = 0; i < n; i++) pcm.writeInt16LE(tone((a * n + i) / rate), 8 + i * 2);
          send(message(MSG.AUDIO, { rotation: rate, flags: phone.flags, sentAt: Date.now(), payload: pcm }));
          a++;
        }
        while (f < stream.frames.length && f * 1000 / 30 <= el) {
          const fr = stream.frames[f];
          send(videoMessage(phone.flags, 90, base + Math.round(f * 1e6 / 30), (fr.key ? VIDEO.KEY : 0) | hevc, fr.data));
          f++;
        }
      }, 5);
    }, 300);
  };
  return phone;
}

async function recordWith(phone, cmd, waitMs) {
  const c = openWs();
  await c.opened;
  c.send({ cmd: 'connect', host: `127.0.0.1:${phone.port}` });
  await waitFor(() => c.json.some((m) => m.type === 'status'), 3000, 'status');
  const savedBefore = (c.last('pc') && c.last('pc').lastSaved) ? c.last('pc').lastSaved.at : 0;
  c.send({ cmd: 'pcRecord', on: true, ...cmd });
  await waitFor(() => c.last('pc') && c.last('pc').state === 'recording', 5000, 'recording');
  await new Promise((r) => setTimeout(r, waitMs));
  const stats = c.last('pc').stats;
  c.send({ cmd: 'pcRecord', on: false });
  const done = await waitFor(() => {
    const m = c.last('pc');
    return m && m.state === 'idle' && m.lastSaved && m.lastSaved.at !== savedBefore ? m : null;
  }, 30000, 'saved');
  c.send({ cmd: 'disconnect' });
  c.ws.close();
  phone.server.close();
  for (const s of phone.sockets) s.destroy();
  return { c, done, stats };
}

function probeFile(file) {
  return JSON.parse(execFileSync(ffprobePath(), ['-v', 'error', '-count_packets', '-show_streams', '-show_format', '-of', 'json', file],
    { windowsHide: true, encoding: 'utf8' }));
}

function rotationOf(stream) {
  const d = (stream.side_data_list || []).find((x) => x.rotation !== undefined);
  return d ? ((Number(d.rotation) % 360) + 360) % 360 : 0;
}

test('запись на компьютер в H.264 Full HD: видео телефона без пересжатия, с поворотом и звуком', { skip: !hasEncoder('libx264') && 'нет libx264' }, async () => {
  const stream = phoneStream('h264', ['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30', '-t', '2']);
  assert.equal(stream.frames.length, 60);
  // Телефон без H.265: просьбу о H.265 сервер заменяет на H.264 и предупреждает.
  const phone = await videoPhone(FL.REMOTE | FL.CAMERA_READY | FL.AUDIO | FL.H264, stream,
    { codec: 'h264', audioLagMs: 0, tone: (t) => Math.round(8000 * Math.sin(2 * Math.PI * 440 * t)) });
  const { c, done, stats } = await recordWith(phone, { quality: 1080, codec: 'hevc' }, 2600);
  assert.deepEqual(phone.requests[0], { action: 1, height: 1080, codec: 0 });
  assert.ok(c.json.some((m) => m.type === 'warning' && /H\.265/.test(m.text)), 'warning about H.265');
  assert.equal(stats.mode, 'video');
  assert.equal(stats.codec, 'h264');
  assert.equal(`${stats.width}x${stats.height}`, '640x360');

  const file = done.lastSaved.file;
  assert.ok(file.endsWith('.mp4'), file);
  assert.ok(!fs.readdirSync(recordDir).some((f) => f.endsWith('.mkv')), 'temporary MKV removed');
  const probe = probeFile(file);
  const v = probe.streams.find((s) => s.codec_type === 'video');
  const a = probe.streams.find((s) => s.codec_type === 'audio');
  assert.equal(v.codec_name, 'h264');
  assert.equal(v.codec_tag_string, 'avc1');
  assert.equal(`${v.width}x${v.height}`, '640x360', 'кадр сохранён как есть (без пересжатия)');
  assert.equal(rotationOf(v), 270, 'пометка поворота: показывать повёрнутым на 90° по часовой');
  assert.equal(Number(v.nb_read_packets), 60, 'все кадры телефона, кроме двух «чужих» до ключевого');
  assert.ok(a && a.codec_name === 'aac', 'есть звук');
  const vd = Number(v.duration), ad = Number(a.duration);
  assert.ok(vd > 1.9 && vd < 2.2, `video duration ${vd}`);
  assert.ok(Math.abs(vd - ad) < 0.25, `audio ${ad} vs video ${vd}`);
  const dec = spawnSync(ff.path, ['-v', 'error', '-i', file, '-f', 'null', '-'], { windowsHide: true, encoding: 'utf8' });
  assert.equal(dec.stderr.trim(), '', 'файл раскодируется без ошибок');
});

test('запись на компьютер в H.265: меньший файл, звук и картинка совпадают по времени', { skip: !hasEncoder('libx265') && 'нет libx265' }, async () => {
  const EVENT_S = 1.5; // в этот момент картинка становится белой и начинается звук
  const stream = phoneStream('hevc', ['-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30:d=1.5',
    '-f', 'lavfi', '-i', 'color=c=white:s=640x360:r=30:d=1.5', '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0']);
  assert.equal(stream.frames.length, 90);
  const phone = await videoPhone(FL.REMOTE | FL.CAMERA_READY | FL.AUDIO | FL.H264 | FL.HEVC, stream,
    { codec: 'hevc', audioLagMs: 150, tone: (t) => (t >= EVENT_S ? Math.round(12000 * Math.sin(2 * Math.PI * 660 * t)) : 0) });
  const { c, done } = await recordWith(phone, { quality: 720, codec: 'hevc' }, 3600);
  assert.deepEqual(phone.requests[0], { action: 1, height: 720, codec: 1 });
  assert.deepEqual(c.last('pc').request, { height: 720, codec: 1 });

  const file = done.lastSaved.file;
  const probe = probeFile(file);
  const v = probe.streams.find((s) => s.codec_type === 'video');
  assert.equal(v.codec_name, 'hevc');
  assert.equal(v.codec_tag_string, 'hvc1', 'метка hvc1 — так H.265 открывают и Windows, и Android, и Apple');
  assert.equal(rotationOf(v), 270);
  assert.equal(Number(v.nb_read_packets), 90);
  const dec = spawnSync(ff.path, ['-v', 'error', '-i', file, '-f', 'null', '-'], { windowsHide: true, encoding: 'utf8' });
  assert.equal(dec.stderr.trim(), '', 'файл раскодируется без ошибок');

  // Момент, когда картинка стала белой, и момент начала звука.
  const luma = spawnSync(ff.path, ['-hide_banner', '-nostats', '-i', file, '-an',
    '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-', '-f', 'null', '-'],
  { windowsHide: true, encoding: 'utf8' }).stdout;
  let whiteAt = null, pts = null;
  for (const line of luma.split(/\r?\n/)) {
    const t = /pts_time:([\d.]+)/.exec(line);
    if (t) pts = Number(t[1]);
    const y = /YAVG=([\d.]+)/.exec(line);
    if (y && Number(y[1]) > 128 && whiteAt === null) whiteAt = pts;
  }
  const sd = spawnSync(ff.path, ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'silencedetect=n=-30dB:d=0.1', '-f', 'null', '-'],
    { windowsHide: true, encoding: 'utf8' }).stderr;
  const m = /silence_end: ([\d.]+)/.exec(sd);
  assert.ok(whiteAt !== null && m, 'white frame and sound found');
  const diffMs = Math.round((Number(m[1]) - whiteAt) * 1000);
  console.log(`H.265: white frame at ${whiteAt}s, sound at ${m[1]}s, diff ${diffMs} ms`);
  assert.ok(Math.abs(diffMs) <= 45, `A/V offset ${diffMs} ms`);
});
