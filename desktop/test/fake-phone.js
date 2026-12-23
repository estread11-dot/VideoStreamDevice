'use strict';
// Общее для тестов: поддельный телефон, запуск сервера, окно приложения и разбор готовых файлов.
// (Имя файла не заканчивается на .test.js — сам по себе он не запускается.)

const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile, execFileSync } = require('node:child_process');
const { findFfmpeg } = require('../lib/recorder');
const { splitAnnexB, NAL } = require('../lib/tsmux');

const MAGIC = 0x56534431;
const FL = {
  RECORDING: 1, AUDIO: 2, TORCH: 8, HAS_FLASH: 16, REMOTE: 128, PC_RECORDING: 256, PC_STARTING: 512, CAMERA_READY: 1024,
  H264: 2048, PC_VIDEO: 4096, HEVC: 8192, OVERLAY: 16384, SAVING: 32768, PC_RESUME: 65536,
  HELLO: 262144, GUEST: 524288, ASKING: 1048576, DENIED: 2097152,
};
const MSG = {
  FRAME: 1, STATUS: 2, AUDIO: 4, VIDEO: 5, INFO: 9, ACK: 10, PING: 11, TORCH: 12, PHONE_RECORD: 13, PC_RECORD: 14,
  OVERLAY_GET: 15, ZOOM: 19, PC_RESUME: 20, HELLO: 21, NOTICE: 30,
};
const VIDEO = { KEY: 1, CONFIG: 2, HEVC: 4, END: 8 };
const RATE = 48000;
const CHUNK = RATE / 25; // звук кусками по 40 мс

const ff = findFfmpeg();
const ffprobe = ff.ok ? ff.path.replace(/ffmpeg(\.exe)?$/i, (m) => m.replace('ffmpeg', 'ffprobe')) : '';
const encoders = ff.ok ? execFileSync(ff.path, ['-hide_banner', '-encoders'], { windowsHide: true, encoding: 'utf8' }) : '';
const hasEncoder = (name) => new RegExp(`\\s${name}\\s`).test(encoders);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Запускает FFmpeg или ffprobe, не останавливая остальные тесты и поддельные телефоны. @return { out, err } */
function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 }, (e, out, err) => {
      if (e && typeof e.code !== 'number') reject(e);
      else resolve({ out, err: err.toString('utf8').trim(), code: e ? e.code : 0 });
    });
  });
}

const PATIENCE = 4; // на занятом компьютере всё происходит медленнее; сроки в тестах — для обычного

function waitFor(fn, ms = 5000, what = 'condition') {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      let v;
      try { v = fn(); } catch { v = undefined; }
      if (v) return resolve(v);
      if (Date.now() - start > ms * PATIENCE) return reject(new Error(`timeout waiting for ${what}`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

// ---------------- Протокол ----------------

function message(type, { rotation = 0, flags = 0, sentAt = 0n, payload = Buffer.alloc(0) } = {}) {
  const h = Buffer.alloc(40);
  h.writeInt32BE(MAGIC, 0); h.writeInt32BE(type, 4); h.writeInt32BE(rotation, 8); h.writeInt32BE(flags, 12);
  h.writeBigInt64BE(BigInt(sentAt), 16); h.writeBigInt64BE(0n, 24); h.writeInt32BE(-1, 32); h.writeInt32BE(payload.length, 36);
  return Buffer.concat([h, payload]);
}

function videoPayload({ ptsUs, frameFlags, width = 640, height = 360, data = Buffer.alloc(0) }) {
  const p = Buffer.alloc(20 + data.length);
  p.writeBigInt64BE(BigInt(ptsUs), 0);
  p.writeInt32BE(frameFlags, 8);
  p.writeInt32BE(width, 12);
  p.writeInt32BE(height, 16);
  data.copy(p, 20);
  return p;
}

/** Звук: 40 мс, начиная с startUs. tone(t) — отсчёт в момент t (с) от начала записи. */
function audioPayload(startUs, t0, tone) {
  const p = Buffer.alloc(8 + CHUNK * 2);
  p.writeBigInt64BE(BigInt(startUs), 0);
  for (let i = 0; i < CHUNK; i++) p.writeInt16LE(tone(t0 + i / RATE), 8 + i * 2);
  return p;
}

const beep = (t) => Math.round(8000 * Math.sin(2 * Math.PI * 440 * t));

/**
 * Сжатое видео, как его выдаёт аппаратный кодировщик телефона: параметры кодека отдельным
 * куском, затем кадры в формате Annex-B без разделителей (AUD).
 */
async function phoneStream(codec, inputArgs) {
  const enc = codec === 'hevc'
    ? ['-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'keyint=30:min-keyint=30:bframes=0:aud=1:log-level=error', '-f', 'hevc']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-bf', '0', '-g', '30', '-x264-params', 'aud=1', '-f', 'h264'];
  const { out: es } = await run(ff.path, ['-hide_banner', '-loglevel', 'error', ...inputArgs, '-pix_fmt', 'yuv420p', ...enc, 'pipe:1']);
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
    codec,
    config: annexB(aus[0].filter(isParam)),
    frames: aus.map((au) => ({
      key: au.some((n) => nal.isKey(nal.type(n[0]))),
      data: annexB(au.filter((n) => !isParam(n))),
    })),
  };
}

/** Две секунды испытательной таблицы; телефон повторяет их по кругу. */
async function testStream(codec = 'h264', size = '640x360') {
  const [width, height] = size.split('x').map(Number);
  return { ...await phoneStream(codec, ['-f', 'lavfi', '-i', `testsrc=size=${size}:rate=30`, '-t', '2']), width, height };
}

/** Одна картинка JPEG. */
const testPicture = async (size = '640x360') => (await run(ff.path,
  ['-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=${size}`, '-frames:v', '1', '-f', 'mjpeg', 'pipe:1'])).out;

// ---------------- Телефон ----------------

/**
 * Поддельный телефон с записью на компьютер. Ведёт себя как настоящее приложение:
 *  old (0.6–0.7) — при обрыве связи перестаёт снимать, «продолжить» начинает съёмку заново; картинку и состояние
 *    отправляет, только когда очередь записи пуста;
 *  new (0.8) — снимает и без связи, досылает всё после кадра, названного компьютером (MSG_PC_RESUME), а в конце
 *    записи ставит отметку VIDEO.END; начинает говорить только после первого сообщения компьютера.
 * Время съёмки своё: skip(11000) — «прошло 11 секунд», и по-настоящему их ждать не надо.
 */
class FakePhone {
  constructor({ kind = 'new', stream, rotation = 90, flags = 0, audio = true, bytesPerSec = 0, tone = beep } = {}) {
    Object.assign(this, { kind, stream, rotation, audio, bytesPerSec, tone });
    this.baseFlags = FL.REMOTE | FL.CAMERA_READY | FL.AUDIO | FL.H264 | flags | (kind === 'new' ? FL.PC_RESUME : 0);
    this.state = 'idle';     // idle | starting | active | suspended
    this.jpeg = null;        // картинка: если задана, запись идёт из неё, а не сжатым видео
    this.startDelay = 60;
    this.refuse = '';        // текст отказа на просьбу начать запись
    this.reachable = true;   // false — телефон не в сети
    this.beforeFlag = false; // первые кадры уходят раньше, чем сообщение о записи
    this.blind = false;      // камера не отдаёт кадры (звук при этом есть)
    this.lag = 0;            // команды доходят с опозданием, мс
    this.lose = 0;           // столько следующих кадров «потеряется в пути», после чего связь оборвётся
    this.info = null;
    this.known = null;       // Set номеров: телефон 0.9+ пускает только их, об остальных спрашивает (allow, deny)
    this.guest = 0;          // чего ждёт нынешний гость (FL.GUEST и другие); 0 — допущен
    this.hello = null;       // как компьютер представился: { id, name, key }; key — ключ из QR-кода
    this.commands = [];
    this.requests = [];      // разобранные MSG_PC_RECORD
    this.captured = [];      // время всех снятых кадров текущей записи, мкс
    this.sockets = [];
    this.connections = 0;
    this.sock = null;
    this.owner = null;       // кому сейчас передаётся запись
    this.greeted = false;
    this.skipped = 0;
    this.zero = performance.now();
    this._clear();
    this.control = [];
    this.wire = Buffer.alloc(0); // начатое сообщение: что в нём ещё не передано
    this.credit = 0;             // сколько байт сеть уже готова принять
    this.pumpedAt = performance.now();
    this.sentFlags = -1;
    this.sentAt = 0;
    this.server = net.createServer((s) => this._accept(s));
    this.timer = setInterval(() => this._pump(), 10);
  }

  listen() {
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', () => { this.port = this.server.address().port; resolve(this); }));
  }

  get host() { return `127.0.0.1:${this.port}`; }

  nowUs() { return Math.round(7_000_000_000 + (performance.now() - this.zero) * 1000 + this.skipped); }

  /** Прошло столько времени: телефон, который снимает, наснимает за него кадры и звук. */
  skip(ms) { this._capture(); this.skipped += ms * 1000; this._capture(); }

  /** Ответы человека на вопрос «Подключить новый монитор?» */
  allow() { this.known.add(this.hello.id); this.guest = 0; }

  deny() { this.guest = FL.GUEST | FL.DENIED; }

  get flags() {
    if (this.guest) return FL.HELLO | this.guest;
    let f = this.baseFlags | (this.known ? FL.HELLO : 0);
    if (this.state === 'active') f |= FL.PC_RECORDING;
    if (this.state === 'starting') f |= FL.PC_STARTING;
    if (this.state !== 'idle' && !this.jpeg) f |= FL.PC_VIDEO;
    if (this.state === 'active' && !this.audio) f &= ~FL.AUDIO; // микрофон разрешён, но занят
    return f;
  }

  _clear() {
    this.audioQ = [];
    this.videoQ = [];
    this.sentVideo = [];
    this.sentAudio = [];
  }

  // --- связь ---

  _accept(s) {
    this.connections++;
    this.sockets.push(s);
    s.on('error', () => {});
    if (!this.reachable) { s.destroy(); return; }
    if (this.sock) this._gone(this.sock); // одно подключение на компьютер: новое сменяет старое
    this.sock = s;
    this.greeted = this.kind === 'old';
    this.receivedUs = null;  // что у него уже есть, компьютер пока не сообщил
    this.guest = this.known ? FL.GUEST : 0;
    this.sentFlags = -1;
    this.wire = Buffer.alloc(0);
    if (this.info) this.control.push([MSG.INFO, Buffer.from(JSON.stringify(this.info))]);
    let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 12) {
        const type = buf.readInt32BE(0);
        const value = Number(buf.readBigInt64BE(4));
        if (type === MSG.HELLO) {
          if (buf.length < 12 + value) return;
          const [id, name, key] = buf.toString('utf8', 12, 12 + value).split('\n');
          buf = buf.subarray(12 + value);
          this.hello = { id, name, key };
          if (this.known) this.guest = this.known.has(id) ? 0 : FL.GUEST | FL.ASKING;
          continue;
        }
        buf = buf.subarray(12);
        if (this.guest) { this.greeted = true; continue; } // команд гостя телефон не выполняет
        if (this.sock !== s || s === this.muted) continue;
        this.greeted = true;
        if (this.lag) setTimeout(() => this._command(type, value), this.lag);
        else this._command(type, value);
      }
    });
    s.on('close', () => { if (this.sock === s) this._gone(s); });
  }

  _gone(s) {
    this.sock = null;
    this.owner = null;
    s.destroy();
    if (this.state === 'starting') this.state = this.kind === 'new' ? 'idle' : 'suspended';
    if (this.state === 'active') this.state = 'suspended';
    if (this.kind === 'old') { this.audioQ = []; this.videoQ = []; }
    else if (this.state === 'idle') this._clear(); // запись закончена, досылать некому
  }

  /** Связь оборвалась. */
  cut() { if (this.sock) this._gone(this.sock); }

  /** Связь пропала незаметно: соединение вроде бы есть, но по нему ничего не приходит и не уходит. */
  mute() { this.muted = this.sock; }

  close() {
    clearInterval(this.timer);
    clearTimeout(this.startTimer);
    this.server.close();
    for (const s of this.sockets) s.destroy();
  }

  _write(type, extra) {
    this.wire = message(type, { flags: this.flags, sentAt: Math.round(this.nowUs() / 1000), ...extra });
    this.sentFlags = this.flags;
    this.sentAt = performance.now();
    return true;
  }

  /** Передаёт начатое сообщение: целиком или, если сеть медленная, сколько успеет. @return передано ли до конца */
  _transmit() {
    const part = this.bytesPerSec ? this.wire.subarray(0, Math.floor(this.credit)) : this.wire;
    if (part.length) this.sock.write(part);
    this.credit -= part.length;
    this.wire = this.wire.subarray(part.length);
    return !this.wire.length;
  }

  notice(text) { this.control.push([MSG.NOTICE, Buffer.from(text, 'utf8')]); }

  // --- команды компьютера ---

  _command(type, value) {
    if (type === MSG.ACK || type === MSG.PING) return;
    this.commands.push({ type, value });
    if (type === MSG.PC_RESUME) this.receivedUs = value;
    if (type !== MSG.PC_RECORD) return;
    const action = value % 256;
    this.requests.push({ action, height: Math.floor(value / 256) % 65536, codec: Math.floor(value / 16777216) % 256 });
    if (action === 0) this.stop();
    else if (action === 1 && this.refuse) this.notice(this.refuse);
    else if (action === 1 && (this.state === 'idle' || this.state === 'suspended')) {
      this.state = 'starting';
      if (this.beforeFlag) this.begin(true);
      clearTimeout(this.startTimer);
      this.startTimer = setTimeout(() => {
        if (this.state !== 'starting') return;
        if (this.beforeFlag) this.state = 'active';
        else this.begin();
      }, this.startDelay);
    } else if (action === 2) this._resume();
  }

  /** Начать съёмку: сначала параметры кодека, потом кадры с ключевого. */
  begin(quiet = false) {
    if (!quiet) this.state = 'active';
    this.owner = this.sock;
    this._clear();
    this.captured = [];
    this._startCamera();
  }

  _startCamera() {
    this.filming = { startUs: this.nowUs(), frame: 0, chunk: 0 };
    if (!this.jpeg) this.videoQ.push(this._config());
  }

  _config() {
    const hevc = this.stream.codec === 'hevc' ? VIDEO.HEVC : 0;
    return { ptsUs: 0, frameFlags: VIDEO.CONFIG | hevc, data: this.stream.config };
  }

  _resume() {
    if (this.state === 'idle') { this.begin(); return; }
    if (this.state !== 'suspended') return;
    this.state = 'active';
    this.owner = this.sock;
    if (this.kind === 'old') { this._startCamera(); return; }
    // Как RecordingQueue.attach(): досылаем всё после последнего полученного кадра (-1 — с самого начала), звук —
    // с запасом в секунду. Компьютер ничего не сообщил — продолжаем с ближайшего ключевого кадра.
    const from = this.receivedUs;
    const told = from !== null;
    const last = told ? this.sentVideo.findLastIndex((v) => !(v.frameFlags & VIDEO.CONFIG) && v.ptsUs <= from) : -1;
    const again = told ? this.sentVideo.slice(last + 1) : [];
    this.videoQ = [...again, ...this.videoQ].filter((v) => !(v.frameFlags & VIDEO.CONFIG));
    if (last < 0) while (this.videoQ.length && !(this.videoQ[0].frameFlags & VIDEO.KEY)) this.videoQ.shift();
    this.videoQ.unshift(this._config());
    if (told) this.audioQ = [...this.sentAudio.filter((a) => a.startUs > from - 1_000_000), ...this.audioQ];
    this.sentVideo = [];
    this.sentAudio = [];
  }

  /** Запись остановлена (по команде или самим телефоном): снятое ещё досылается. */
  stop() {
    if (this.state === 'idle') return;
    this._capture();
    if (this.jpeg) this._pump(); // последняя картинка уходит раньше, чем состояние «не записываю»
    this.state = 'idle';
    this.filming = null;
    if (this.kind === 'new') {
      if (this.owner) this.videoQ.push({ ptsUs: 0, frameFlags: VIDEO.END, data: Buffer.alloc(0), width: 0, height: 0 });
      else this._clear();
    }
  }

  /** Приложение на телефоне перезапустили: всё, что оно помнило, пропало, часы идут дальше. */
  restart() {
    this.cut();
    this._clear();
    this.state = 'idle';
    this.filming = null;
  }

  // --- съёмка и отправка ---

  _capture() {
    const c = this.filming;
    if (!c || (this.state === 'suspended' && this.kind === 'old')) return;
    const now = this.nowUs();
    for (;;) {
      const at = c.startUs + Math.round(c.frame * 1e6 / 30);
      const audioAt = c.startUs + c.chunk * 40_000;
      if (this.audio && audioAt <= at && audioAt + 40_000 <= now) {
        this.audioQ.push({ startUs: audioAt, t: c.chunk * 0.04 });
        c.chunk++;
        // Старый телефон хранит 4 с звука, новый — 40 с.
        if (this.audioQ.length > (this.kind === 'old' ? 100 : 1000)) this.audioQ.shift();
      } else if (at <= now && this.blind) {
        c.frame++;
      } else if (at <= now) {
        this.captured.push(at);
        if (this.jpeg) {
          if (this.state === 'active') this.picture = at;
        } else {
          const f = this.stream.frames[c.frame % this.stream.frames.length];
          const hevc = this.stream.codec === 'hevc' ? VIDEO.HEVC : 0;
          this.videoQ.push({ ptsUs: at, frameFlags: (f.key ? VIDEO.KEY : 0) | hevc, data: f.data });
        }
        c.frame++;
        if (!this.audio) c.chunk = Math.floor(c.frame * 1000 / 30 / 40); // микрофон снова включат — звук пойдёт с этого места
      } else {
        break;
      }
    }
  }

  _pump() {
    this._capture();
    const now = performance.now();
    this.credit += this.bytesPerSec * (now - this.pumpedAt) / 1000;
    this.pumpedAt = now;
    if (!this.sock || !this.greeted || this.sock === this.muted) return;
    while (this._transmit()) {
      if (!this._next()) { this.credit = 0; return; } // передавать нечего
    }
  }

  /** Начинает следующее сообщение — самое важное из ожидающих. @return есть ли что передавать */
  _next() {
    if (this.guest) return (this.flags !== this.sentFlags || performance.now() - this.sentAt > 1000) && this._write(MSG.STATUS);
    if (this.owner && this.audioQ.length) {
      const a = this.audioQ.shift();
      this.sentAudio.push(a);
      return this._write(MSG.AUDIO, { rotation: RATE, payload: audioPayload(a.startUs, a.t, this.tone) });
    }
    if (this.control.length) {
      const [type, payload] = this.control.shift();
      return this._write(type, { payload });
    }
    while (this.owner && this.videoQ.length) {
      const v = this.videoQ.shift();
      this.sentVideo.push(v);
      if (this.lose > 0) {
        if (--this.lose === 0) { this.reachable = false; this.cut(); return false; }
        continue;
      }
      const { width, height } = this.stream;
      return this._write(MSG.VIDEO, { rotation: this.rotation, payload: videoPayload({ width, height, ...v }) });
    }
    if (this.picture) {
      const sentAt = Math.round(this.picture / 1000);
      this.picture = 0;
      return this._write(MSG.FRAME, { rotation: this.rotation, sentAt, payload: this.jpeg });
    }
    if (this.flags !== this.sentFlags || performance.now() - this.sentAt > 1000) return this._write(MSG.STATUS);
    return false;
  }
}

// ---------------- Сервер и окно ----------------

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/** Папка для одного сервера: его настройки (data) и записи (video). */
function tempDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-t-'));
  return { root, data: path.join(root, 'data'), video: path.join(root, 'Видео записи') };
}

/**
 * Запускает server.js со своими папками. times — сроки сервера (см. TIMES), env и args — остальное.
 * @return { port, origin, dirs, proc, exited, log(), ping(), window(), stop() }
 */
async function startServer({ dirs = tempDir(), times, env, args = [], node = [] } = {}) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, [...node, path.join(__dirname, '..', 'server.js'), '--port', String(port), '--no-discovery', ...args], {
    env: {
      ...process.env, VSD_DATA_DIR: dirs.data, VSD_RECORD_DIR: dirs.video, VSD_KEEP_AWAKE: '0',
      ...(times ? { VSD_TEST_TIMES: JSON.stringify(times) } : {}), ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });
  const srv = { port, origin, dirs, proc, windows: [], log: () => out };
  srv.exited = new Promise((resolve) => proc.on('exit', (code) => resolve(code)));
  srv.ping = () => fetch(`${origin}/api/ping`).then((r) => r.json()).catch(() => null);
  srv.window = async () => {
    const w = openWindow(srv);
    srv.windows.push(w);
    await w.opened;
    await w.until(() => w.last('pc'), 5000, 'first messages');
    return w;
  };
  srv.stop = async ({ keep = false } = {}) => {
    for (const w of srv.windows) { try { w.ws.close(); } catch { /* уже закрыто */ } }
    proc.kill();
    await srv.exited;
    // FFmpeg, которого остановленный сервер забирает с собой, ещё мгновение держит файлы.
    if (!keep) for (let i = 0; i < 20; i++) { try { fs.rmSync(dirs.root, { recursive: true, force: true }); break; } catch { await sleep(100); } }
  };
  for (let i = 0; i < 200; i++) {
    const p = await srv.ping();
    if (p && p.app === 'vsd-monitor') return srv;
    if (proc.exitCode !== null) break;
    await sleep(25);
  }
  proc.kill();
  throw new Error(`server did not start:\n${out}`);
}

/** Окно приложения: копит сообщения сервера, подтверждает кадры. */
function openWindow(srv) {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Origin: srv.origin } });
  ws.binaryType = 'arraybuffer';
  const w = { ws, json: [], frames: 0 };
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') w.json.push(JSON.parse(ev.data));
    else { w.frames++; ws.send(JSON.stringify({ cmd: 'ack' })); }
  });
  w.opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(true));
    ws.addEventListener('error', () => reject(new Error('ws error')));
  });
  w.closed = new Promise((resolve) => ws.addEventListener('close', () => resolve(true)));
  w.send = (o) => ws.send(JSON.stringify(o));
  w.last = (type) => w.json.findLast((m) => m.type === type);
  w.pc = () => w.last('pc') || {};
  w.warnings = () => w.json.filter((m) => m.type === 'warning').map((m) => m.text);
  w.until = (fn, ms, what) => waitFor(fn, ms, what).catch((e) => {
    throw new Error(`${e.message}\npc: ${JSON.stringify(w.pc())}\n${srv.log().slice(-3000)}`);
  });
  w.connect = async (phone) => {
    const before = w.json.length;
    w.send({ cmd: 'connect', host: phone.host });
    await w.until(() => w.json.slice(before).some((m) => m.type === 'status'), 5000, 'phone status');
  };
  /** Начать запись и дождаться, пока она пойдёт. */
  w.record = async (options) => {
    w.send({ cmd: 'pcRecord', on: true, ...options });
    await w.until(() => w.pc().state === 'recording', 5000, 'recording');
  };
  /** Дождаться конца сохранения. @return последнее состояние записи */
  w.saved = (ms = 20000) => w.until(() => { const m = w.pc(); return m.state === 'idle' && (m.lastSaved || m.message) ? m : null; }, ms, 'saved');
  w.stop = () => { w.send({ cmd: 'pcRecord', on: false }); return w.saved(); };
  return w;
}

// ---------------- Готовые файлы ----------------

const probeFile = async (file) => JSON.parse((await run(ffprobe,
  ['-v', 'error', '-count_packets', '-show_streams', '-show_format', '-of', 'json', file])).out);

function rotationOf(stream) {
  const d = (stream.side_data_list || []).find((x) => x.rotation !== undefined);
  return d ? ((Number(d.rotation) % 360) + 360) % 360 : 0;
}

/** Коротко о файле: сколько кадров, длина видео и звука, поворот, цвета. */
async function look(file) {
  const p = await probeFile(file);
  const v = p.streams.find((s) => s.codec_type === 'video');
  const a = p.streams.find((s) => s.codec_type === 'audio');
  const colours = [v.color_range, v.color_space, v.color_transfer, v.color_primaries].join(' ');
  return {
    codec: v.codec_name, tag: v.codec_tag_string, size: `${v.width}x${v.height}`, frames: Number(v.nb_read_packets), rotation: rotationOf(v),
    video: Number(v.duration || p.format.duration), audio: a ? Number(a.duration || p.format.duration) : 0, colours,
  };
}

/** Время всех кадров видео от первого, мс. */
async function frameTimes(file) {
  const { out } = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file]);
  const list = out.toString().trim().split(/\r?\n/).map((line) => Number(line.replace(',', '')) * 1000);
  return list.map((t) => t - list[0]);
}

/** Ошибки, которые FFmpeg находит при полном раскодировании файла ('' — всё хорошо). */
const decodeErrors = async (file) => (await run(ff.path, // время кадров не округляем: в записи с пропусками оно неравномерное
  ['-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-enc_time_base:v', '1:90000', '-f', 'null', '-'])).err;

/** Сколько секунд в звуке файла тишина. */
async function silentSeconds(file) {
  const { err } = await run(ff.path, ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'silencedetect=noise=-40dB:duration=0.1', '-f', 'null', '-']);
  return [...err.matchAll(/silence_duration: ([\d.]+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
}

module.exports = {
  MAGIC, FL, MSG, VIDEO, RATE, ff, ffprobe, hasEncoder, run, sleep, waitFor, message, videoPayload, audioPayload, beep,
  phoneStream, testStream, testPicture,
  FakePhone, freePort, tempDir, startServer, openWindow, probeFile, look, rotationOf, frameTimes, decodeErrors, silentSeconds,
};
