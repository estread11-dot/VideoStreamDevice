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
// перепаковывается в .mp4 без повторного сжатия.

const { spawn, execFileSync } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { TsMuxer, splitAnnexB, NAL, TS_START } = require('./tsmux');

const FPS = 30;
const AUDIO_TOLERANCE_S = 0.03;   // меньше 30 мс расхождения не исправляем (дрожание сети)
const MAX_SILENCE_S = 120;        // защита от гигантских вставок тишины
const START_AUDIO_WAIT_MS = 1500; // столько ждём первый звук, прежде чем писать без звука
const MAX_EARLY_AUDIO = 250;      // звук, пришедший раньше первого кадра (~10 с), держим до его прихода
const VIDEO_KEY = 1;
const VIDEO_HEVC = 4;

/** Кодировщики видео (способ 'jpeg') в порядке предпочтения и их параметры. */
const VIDEO_ENCODERS = {
  libx264: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-g', '60'],
  h264_mf: ['-c:v', 'h264_mf', '-b:v', '8M', '-pix_fmt', 'nv12', '-g', '60'],
  mpeg4: ['-c:v', 'mpeg4', '-q:v', '3', '-pix_fmt', 'yuv420p'],
};

function tryFfmpeg(file) {
  const opts = { timeout: 10000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
  const version = execFileSync(file, ['-hide_banner', '-version'], opts);
  const m = /ffmpeg version (\S+)/.exec(version);
  let encoders = '';
  try { encoders = execFileSync(file, ['-hide_banner', '-encoders'], opts); } catch { /* старые сборки */ }
  const has = (name) => new RegExp(`\\s${name}\\s`).test(encoders);
  const videoEncoder = ['libx264', 'h264_mf'].find(has) || 'mpeg4';
  return { ok: true, path: file, version: m ? m[1] : '?', videoEncoder, audioEncoder: has('aac') ? 'aac' : null };
}

/** Ищет FFmpeg: путь из настроек, PATH, типичные места установки (winget, choco, scoop, C:\ffmpeg). */
function findFfmpeg(configured) {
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
  for (const c of candidates) {
    try { return tryFfmpeg(c); } catch { /* следующий вариант */ }
  }
  return {
    ok: false, path: '', version: '', videoEncoder: '', audioEncoder: null,
    error: configured ? `FFmpeg не запускается по пути «${configured}».` : 'FFmpeg не найден.',
  };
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

function run(file, args, timeoutMs) {
  return new Promise((resolve) => {
    let stderr = '';
    const p = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    p.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const t = setTimeout(() => p.kill(), timeoutMs);
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, stderr: e.message }); });
    p.on('exit', (code) => { clearTimeout(t); resolve({ code, stderr }); });
  });
}

/**
 * Одна запись. События: 'stats' ({seconds, fps, frames, ...}), 'warning' (text),
 * 'failed' (text) — FFmpeg неожиданно завершился.
 */
class PcRecorder extends EventEmitter {
  /** @param mode 'video' — готовое сжатое видео с телефона, 'jpeg' — кадры JPEG (старые версии). */
  constructor({ ff, dir, withAudio, log, mode }) {
    super();
    this.ff = ff;
    this.dir = dir;
    this.mode = mode === 'video' ? 'video' : 'jpeg';
    this.withAudio = !!withAudio && !!ff.audioEncoder;
    this.log = log || (() => {});
    const base = `VSD_${stamp(new Date())}`;
    let n = 0;
    let name = base;
    while (fs.existsSync(path.join(dir, name + '.mp4')) || fs.existsSync(path.join(dir, name + '.recording.mkv'))) name = `${base}_${++n}`;
    this.tmpPath = path.join(dir, name + '.recording.mkv');
    this.finalPath = path.join(dir, name + '.mp4');

    this.state = 'waiting'; // waiting -> spawning -> running -> stopping -> done
    this.t0 = null;          // время съёмки первого кадра, мс (часы телефона)
    this.rotation = 0;
    this.rotationWarned = false;
    this.frames = 0;
    this.dropped = 0;
    this.recentCaptures = []; // время съёмки кадров за последние ~2 с — для подсчёта частоты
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
    this.paramSet = new Map(); // параметры кодека (VPS/SPS/PPS) по типу NAL-блока
    this.paramsCodec = '';
    this.paramsChanged = false;
    this.needKey = true;     // начинать (и продолжать после обрыва связи) можно только с ключевого кадра
    this.ts = null;
    this.codecWarned = false;
    // Звук.
    this.audioRate = 0;
    this.samplesWritten = 0;
    this.earlyAudio = [];
    this.pendingVideo = [];
    this.pendingAudio = [];
    this.proc = null;
    this.audioServer = null;
    this.audioSock = null;
    this.stderr = '';
    this.startTimer = null;
    this.statsTimer = setInterval(() => this.emit('stats', this.stats()), 1000);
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
      audio: this.withAudio && this.audioRate > 0,
      backlogMb: this.proc && this.proc.stdin ? Math.round(this.proc.stdin.writableLength / 1e6) : 0,
      mode: this.mode,
      codec: this.codec,
      width: this.width,
      height: this.height,
      megabytes: Math.round(this._fileBytes() / 1e6),
    };
  }

  _fileBytes() {
    try { return fs.statSync(this.tmpPath).size; } catch { return 0; }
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

  _noteCapture(ms) {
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
    if (this.lastJpeg) {
      for (let s = this.lastSlot + 1; s < slot; s++) { this._videoOut(this.lastJpeg); this.duplicated++; }
    }
    this._videoOut(jpeg);
    this.frames++;
    this._noteCapture(captureMs);
    this.lastSlot = slot;
    this.lastJpeg = jpeg;
  }

  /** Способ 'video': сжатый кадр или параметры кодека (Annex-B) со временем съёмки. */
  addVideo({ rotation, ptsUs, frameFlags, width, height, data }) {
    if (this.mode !== 'video' || !this._live()) return;
    const codec = (frameFlags & VIDEO_HEVC) ? 'hevc' : 'h264';
    if (this.codec && codec !== this.codec) {
      // Телефон сменил сжатие посреди записи — такие части в один файл не склеить.
      if (!this.codecWarned) {
        this.codecWarned = true;
        this.emit('warning', 'Телефон сменил способ сжатия посреди записи — дальнейшее видео в этот файл не попадёт. Остановите запись и начните заново.');
      }
      return;
    }
    const nal = NAL[codec];
    if (this.paramsCodec !== codec) { this.paramSet.clear(); this.paramsCodec = codec; }
    const frame = [];
    let key = (frameFlags & VIDEO_KEY) !== 0;
    for (const n of splitAnnexB(data)) {
      const t = nal.type(n[0]);
      if (nal.isParam(t)) {
        const old = this.paramSet.get(t);
        // Параметры поменялись уже во время записи — их придётся оставить внутри потока.
        if (old && !old.equals(n) && this.t0 !== null) this.paramsChanged = true;
        this.paramSet.set(t, Buffer.from(n));
      } else if (!nal.isAud(t)) {
        if (nal.isKey(t)) key = true;
        frame.push(n);
      }
    }
    if (!frame.length) return;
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
    this._checkRotation(rotation);
    let ms = (ptsUs - this.t0Us) / 1000;
    if (ms <= this.lastMs) ms = this.lastMs + 1; // время кадров только растёт
    this.lastMs = ms;
    // Параметры кодека — перед каждым ключевым кадром: так файл раскодируется с любого места.
    const au = key && params ? [...params, ...frame] : frame;
    const packet = this.ts.frame(TS_START + Math.round(ms * 90), key, au);
    this._videoOut(packet);
    this.frames++;
    this._noteCapture(ms);
  }

  /** Связь с телефоном прервалась: продолжать видео можно только с ключевого кадра. */
  markGap() {
    if (this.mode === 'video') this.needKey = true;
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
    let pos = Math.round((captureUs - this.t0 * 1000) * rate / 1e6);
    let data = pcm.subarray(0, pcm.length & ~1);
    const n = data.length >> 1;
    const tol = Math.round(rate * AUDIO_TOLERANCE_S);
    if (pos + n <= this.samplesWritten) return; // целиком уже в прошлом
    if (pos < this.samplesWritten - tol) {
      data = data.subarray((this.samplesWritten - pos) * 2); // перекрытие — обрезаем начало
    } else if (pos > this.samplesWritten + tol) {
      let gap = Math.min(pos - this.samplesWritten, rate * MAX_SILENCE_S);
      while (gap > 0) { // пропуск — тишина кусками по секунде
        const part = Math.min(gap, rate);
        this._audioOut(Buffer.alloc(part * 2));
        this.samplesWritten += part;
        gap -= part;
      }
    }
    this._audioOut(data);
    this.samplesWritten += data.length >> 1;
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
      this.withAudio = false;
      this.pendingAudio = [];
      this.emit('warning', 'Звук с телефона не пришёл — запись на компьютер идёт без звука.');
    }
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch { /* проверим при записи */ }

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
      await new Promise((resolve) => this.audioServer.listen(0, '127.0.0.1', resolve));
      audioPort = this.audioServer.address().port;
    }

    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-thread_queue_size', '1024'];
    if (this.mode === 'video') {
      args.push('-probesize', '2M', '-analyzeduration', '1M', '-f', 'mpegts', '-i', 'pipe:0');
    } else {
      args.push('-probesize', '10M', '-analyzeduration', '1M', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', 'pipe:0');
    }
    if (this.withAudio) {
      args.push('-thread_queue_size', '4096', '-f', 's16le', '-ar', String(this.audioRate), '-ac', '1',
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
    args.push('-f', 'matroska', this.tmpPath);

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
        this.emit('failed', `FFmpeg завершился с ошибкой (код ${code}). ${this.stderr.trim().split('\n').slice(-2).join(' ')}`);
      }
    });
    this.state = 'running';
    for (const j of this.pendingVideo) p.stdin.write(j);
    this.pendingVideo = [];
  }

  /**
   * Аргументы перепаковки .mkv -> .mp4 (без повторного сжатия).
   * variant: 'clean' — параметры кодека только в заголовке, 'keep' — оставить их и в потоке,
   * 'plain' — ничего не трогать (запасной вариант).
   */
  _remuxArgs(variant) {
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (this.mode === 'video') {
      // Поворот — пометкой в файле, как у видео с самого телефона (FFmpeg: против часовой стрелки).
      const ccw = (360 - (((this.rotation % 360) + 360) % 360)) % 360;
      if (ccw) args.push('-display_rotation:v:0', String(ccw));
    }
    args.push('-i', this.tmpPath, '-map', '0', '-c', 'copy');
    if (this.mode === 'video') {
      const hevc = this.codec === 'hevc';
      if (variant === 'clean') {
        // Параметры кодека не менялись — они хранятся в заголовке файла, а разделители кадров
        // и повторы параметров внутри потока не нужны: так файл открывают самые строгие проигрыватели.
        args.push('-bsf:v', `filter_units=remove_types=${hevc ? '32|33|34|35' : '7|8|9'}`);
        if (hevc) args.push('-tag:v', 'hvc1');
      } else if (variant === 'keep') {
        args.push('-bsf:v', `filter_units=remove_types=${hevc ? '35' : '9'}`);
        if (hevc) args.push('-tag:v', 'hev1');
      } else if (hevc) {
        args.push('-tag:v', 'hev1');
      }
    }
    args.push('-movflags', '+faststart', this.finalPath);
    return args;
  }

  /** Останавливает запись и сохраняет файл. @return {ok, file, durationSec, warning?, error?} */
  async stop() {
    clearTimeout(this.startTimer);
    clearInterval(this.statsTimer);
    if (this.state === 'stopping' || this.state === 'done') return { ok: false, error: 'Запись уже остановлена.' };
    if (this.state === 'waiting') {
      if (this.t0 === null) {
        this.state = 'done';
        return { ok: false, error: 'С телефона не пришло ни одного кадра — файл не создан.' };
      }
      this._startSpawn(); // кадры есть, FFmpeg ждал звук — запускаем сейчас, чтобы не потерять их
    }
    if (this.spawnPromise) await this.spawnPromise; // ещё запускается
    const prev = this.state; // running или failed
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
    // FFmpeg мог ещё не успеть подключиться за звуком — подождём, иначе закроем сервер.
    const killTimer = setTimeout(() => { try { p.kill(); } catch { /* ignore */ } }, 60000);
    const audioTimer = setTimeout(() => { if (!this.audioSock && this.audioServer) this.audioServer.close(); }, 5000);
    const code = await this.exited;
    clearTimeout(killTimer);
    clearTimeout(audioTimer);
    if (this.audioServer) this.audioServer.close();
    this.state = 'done';

    let size = 0;
    try { size = fs.statSync(this.tmpPath).size; } catch { /* нет файла */ }
    if (!size) {
      return { ok: false, error: `Файл не записан. ${prev === 'failed' || code ? this.stderr.trim().split('\n').slice(-2).join(' ') : ''}`.trim() };
    }

    // Перепаковка в MP4 (без повторного сжатия, быстро). Не вышло — пробуем проще, затем оставляем MKV.
    const ok = () => fs.existsSync(this.finalPath) && fs.statSync(this.finalPath).size > 0;
    let remux = await run(this.ff.path, this._remuxArgs(this.paramsChanged ? 'keep' : 'clean'), 10 * 60 * 1000);
    if ((remux.code !== 0 || !ok()) && this.mode === 'video') {
      this.log('remux failed, retrying plain:', remux.stderr.trim());
      remux = await run(this.ff.path, this._remuxArgs('plain'), 10 * 60 * 1000);
    }
    if (remux.code === 0 && ok()) {
      try { fs.unlinkSync(this.tmpPath); } catch { /* занят — не страшно */ }
      return { ok: true, file: this.finalPath, durationSec, warning: prev === 'failed' ? 'FFmpeg остановился раньше времени — сохранена записанная часть.' : '' };
    }
    try { fs.unlinkSync(this.finalPath); } catch { /* нет файла */ }
    const mkv = this.finalPath.replace(/\.mp4$/, '.mkv');
    try { fs.renameSync(this.tmpPath, mkv); } catch { /* оставим как есть */ }
    return { ok: true, file: fs.existsSync(mkv) ? mkv : this.tmpPath, durationSec, warning: 'Не удалось перепаковать в MP4 — файл сохранён в формате MKV.' };
  }
}

module.exports = { PcRecorder, findFfmpeg, rotationFilter, FPS };
