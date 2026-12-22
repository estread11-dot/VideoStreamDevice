'use strict';
// Подключение к телефону (режим «Телефон — камера») по тому же протоколу,
// что и планшет. Формат описан в app/src/main/java/.../Protocol.kt.

const net = require('node:net');
const { EventEmitter } = require('node:events');

const PORT = 8765;
const MAGIC = 0x56534431; // "VSD1"
const HEADER_LEN = 40;
const MSG_FRAME = 1;
const MSG_STATUS = 2;
const MSG_AUDIO = 4;
const MSG_VIDEO = 5;
const MSG_OVERLAY = 6;       // надписи: JSON с настройками, шрифтами, сведениями о логотипе
const MSG_OVERLAY_LOGO = 7;  // логотип (PNG); пусто — логотипа нет
const MSG_OVERLAY_FONT = 8;  // свой шрифт: int длина имени, имя, файл; пусто — шрифта нет
const MSG_ACK = 10;
const MSG_PING = 11;
const MSG_TORCH = 12;
const MSG_PHONE_RECORD = 13;
const MSG_PC_RECORD = 14;
const MSG_OVERLAY_GET = 15;      // присылать надписи: 1; 3 — ещё и бегущая строка на картинке всё время
const MSG_OVERLAY_SET = 16;      // новые настройки (JSON)
const MSG_OVERLAY_LOGO_SET = 17; // новый логотип (файл картинки; пусто — убрать)
const MSG_OVERLAY_FONT_SET = 18; // свой шрифт (int длина имени, имя, файл; пусто — удалить)
const MAX_UPLOAD = 25 * 1024 * 1024;
const MAX_PAYLOAD = 8 * 1024 * 1024;
const READ_TIMEOUT_MS = 4000;
const CONNECT_TIMEOUT_MS = 3000;

const FLAG_RECORDING = 1;
const FLAG_AUDIO = 2;
const FLAG_FALLBACK = 4;
const FLAG_TORCH = 8;
const FLAG_HAS_FLASH = 16;
const FLAG_RECORDING_STARTING = 32;
const FLAG_ORIENTATION_MISMATCH = 64;
const FLAG_REMOTE = 128;
const FLAG_PC_RECORDING = 256;
const FLAG_PC_STARTING = 512;
const FLAG_CAMERA_READY = 1024;
const FLAG_H264 = 2048;      // телефон умеет записывать на компьютер сжатым видео (720p/Full HD)
const FLAG_PC_VIDEO = 4096;  // идёт запись на компьютер сжатым видео (MSG_VIDEO), а не из кадров JPEG
const FLAG_HEVC = 8192;      // у телефона есть аппаратный кодировщик H.265
const FLAG_OVERLAY = 16384;  // телефон понимает MSG_OVERLAY_* (надписи настраиваются с компьютера)

const VIDEO_KEY = 1;
const VIDEO_CONFIG = 2;
const VIDEO_HEVC = 4;

/**
 * События:
 *  'state'  ({state, detail, host})  state: idle | connecting | connected | reconnecting
 *  'status' ({flags, recordingMs, rttMs})
 *  'frame'  ({rotation, jpeg, captureMs})   captureMs — время съёмки по часам телефона
 *  'audio'  ({rate, captureUs, pcm})        PCM 16 бит моно; captureUs — время первого отсчёта
 *  'video'  ({rotation, ptsUs, frameFlags, width, height, data})  сжатый кадр H.264/H.265 (Annex-B)
 *  'overlay' (state)                     надписи: настройки, шрифты, логотип (JSON с телефона)
 *  'overlayLogo' (Buffer)                логотип PNG (пустой — логотипа нет)
 *  'overlayFont' ({name, data})          свой шрифт (data пустой — нет шрифта или он слишком большой)
 */
class PhoneLink extends EventEmitter {
  constructor() {
    super();
    this.host = null;
    this.port = PORT;
    this.running = false;
    this.socket = null;
    this.send = null;
    this.attempt = 0;
    this.retryTimer = null;
    this.state = 'idle';
    this.detail = '';
  }

  connect(host, port = PORT) {
    this.stop();
    this.host = host;
    this.port = port;
    this.running = true;
    this.attempt = 0;
    this._open();
  }

  stop() {
    const wasRunning = this.running;
    this.running = false;
    clearTimeout(this.retryTimer);
    if (this.socket) { this.socket.destroy(); this.socket = null; }
    this.send = null;
    if (wasRunning || this.state !== 'idle') this._setState('idle', 'Отключено.');
  }

  /** Команда телефону (MSG_TORCH, MSG_PHONE_RECORD, MSG_PC_RECORD). @return false, если нет связи. */
  sendCommand(type, value) {
    if (!this.send || this.state !== 'connected') return false;
    this.send(type, BigInt(value));
    return true;
  }

  /** Команда с данными (MSG_OVERLAY_*_SET): длина в поле value, затем сами данные. */
  sendData(type, data) {
    if (!this.send || this.state !== 'connected') return false;
    if (data.length > MAX_UPLOAD) return false;
    this.send(type, BigInt(data.length), data);
    return true;
  }

  _setState(state, detail) {
    this.state = state;
    this.detail = detail;
    this.emit('state', { state, detail, host: this.host });
  }

  _open() {
    if (!this.running) return;
    const host = this.host;
    if (this.attempt === 0) this._setState('connecting', `Подключение к ${host}…`);

    const s = net.createConnection({ host, port: this.port });
    this.socket = s;
    let buf = Buffer.alloc(0);
    let announced = false;
    let pingTimer = null;
    const connectTimer = setTimeout(() => s.destroy(new Error('connect timeout')), CONNECT_TIMEOUT_MS);

    const send = (type, value, data) => {
      if (s.destroyed) return;
      const m = Buffer.alloc(12);
      m.writeInt32BE(type, 0);
      m.writeBigInt64BE(value, 4);
      s.write(data && data.length ? Buffer.concat([m, data]) : m);
    };

    s.setNoDelay(true);
    s.on('connect', () => {
      clearTimeout(connectTimer);
      s.setTimeout(READ_TIMEOUT_MS);
      send(MSG_PING, 0n);
      pingTimer = setInterval(() => send(MSG_PING, 0n), 1000);
    });
    s.on('timeout', () => s.destroy(new Error('телефон не отвечает')));
    s.on('error', () => { /* обрабатывается в 'close' */ });

    s.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length >= HEADER_LEN) {
        if (buf.readInt32BE(0) !== MAGIC) {
          this.emit('warning', 'По этому адресу отвечает не приложение-камера.');
          s.destroy();
          return;
        }
        const len = buf.readInt32BE(36);
        if (len < 0 || len > MAX_PAYLOAD) { s.destroy(); return; }
        if (buf.length < HEADER_LEN + len) break;
        const type = buf.readInt32BE(4);
        const rotation = buf.readInt32BE(8);
        const flags = buf.readInt32BE(12);
        const sentAt = buf.readBigInt64BE(16);
        const recordingMs = Number(buf.readBigInt64BE(24));
        const rttMs = buf.readInt32BE(32);
        const payload = buf.subarray(HEADER_LEN, HEADER_LEN + len);
        buf = buf.subarray(HEADER_LEN + len);

        if (!announced) {
          announced = true;
          this.attempt = 0; // счётчик попыток сбрасываем, только когда телефон действительно ответил
          this.send = send;
          this._setState('connected', `Подключено к ${host}`);
        }
        this.emit('status', { flags, recordingMs, rttMs });
        if (type === MSG_FRAME) {
          // Подтверждаем сразу: дальше кадр идёт уже внутри компьютера,
          // а там своя защита от накопления задержки.
          send(MSG_ACK, sentAt);
          this.emit('frame', { rotation, jpeg: payload, captureMs: Number(sentAt) });
        } else if (type === MSG_AUDIO && payload.length > 8) {
          this.emit('audio', { rate: rotation, captureUs: Number(payload.readBigInt64BE(0)), pcm: payload.subarray(8) });
        } else if (type === MSG_VIDEO && payload.length > 20) {
          this.emit('video', {
            rotation,
            ptsUs: Number(payload.readBigInt64BE(0)),
            frameFlags: payload.readInt32BE(8),
            width: payload.readInt32BE(12),
            height: payload.readInt32BE(16),
            data: payload.subarray(20),
          });
        } else if (type === MSG_OVERLAY) {
          let state = null;
          try { state = JSON.parse(payload.toString('utf8')); } catch { /* битые данные — пропускаем */ }
          if (state) this.emit('overlay', state);
        } else if (type === MSG_OVERLAY_LOGO) {
          this.emit('overlayLogo', Buffer.from(payload));
        } else if (type === MSG_OVERLAY_FONT) {
          let font = { name: null, data: Buffer.alloc(0) };
          if (payload.length > 4) {
            const n = payload.readInt32BE(0);
            if (n >= 0 && n <= payload.length - 4) {
              font = { name: payload.subarray(4, 4 + n).toString('utf8'), data: Buffer.from(payload.subarray(4 + n)) };
            }
          }
          this.emit('overlayFont', font);
        }
      }
    });

    s.on('close', () => {
      clearTimeout(connectTimer);
      clearInterval(pingTimer);
      if (this.socket !== s) return; // уже заменён новым подключением
      this.socket = null;
      this.send = null;
      if (!this.running) return;
      this.attempt++;
      this._setState('reconnecting', `Нет связи с телефоном. Переподключение (попытка ${this.attempt})…`);
      this.retryTimer = setTimeout(() => this._open(), this.attempt <= 3 ? 500 : 2000);
    });
  }
}

module.exports = {
  PhoneLink, PORT, MAGIC, HEADER_LEN,
  MSG_FRAME, MSG_STATUS, MSG_AUDIO, MSG_VIDEO, MSG_ACK, MSG_PING, MSG_TORCH, MSG_PHONE_RECORD, MSG_PC_RECORD,
  MSG_OVERLAY, MSG_OVERLAY_LOGO, MSG_OVERLAY_FONT, MSG_OVERLAY_GET, MSG_OVERLAY_SET, MSG_OVERLAY_LOGO_SET,
  MSG_OVERLAY_FONT_SET, MAX_UPLOAD, FLAG_OVERLAY,
  FLAG_RECORDING, FLAG_AUDIO, FLAG_FALLBACK, FLAG_TORCH, FLAG_HAS_FLASH, FLAG_RECORDING_STARTING,
  FLAG_ORIENTATION_MISMATCH, FLAG_REMOTE, FLAG_PC_RECORDING, FLAG_PC_STARTING, FLAG_CAMERA_READY,
  FLAG_H264, FLAG_PC_VIDEO, FLAG_HEVC, VIDEO_KEY, VIDEO_CONFIG, VIDEO_HEVC,
};
