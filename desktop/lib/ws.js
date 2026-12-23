'use strict';
// Минимальный WebSocket-сервер (RFC 6455) без сторонних пакетов.
// Нужен только для связи сервера с окном приложения на этом же компьютере:
// сервер шлёт кадры (binary) и состояние (text), окно — команды (text).

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_INCOMING = 64 * 1024; // от окна приходят только короткие команды

class WsConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.open = true;
    socket.setNoDelay(true);
    socket.on('data', (d) => this._onData(d));
    // Окно закрыло только свою сторону (например, его процесс завершили): само соединение не закроется,
    // а окно так и считалось бы открытым.
    socket.on('end', () => this.close());
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }

  /** Сколько байт ещё не ушло в сокет — для пропуска кадров, если окно не успевает. */
  get buffered() { return this.socket.writableLength; }

  sendText(str) { this._send(0x1, Buffer.from(str, 'utf8')); }
  sendJson(obj) { this.sendText(JSON.stringify(obj)); }
  sendBinary(buf) { this._send(0x2, buf); }

  close() {
    if (!this.open) return;
    this.open = false;
    try { this._sendRaw(0x8, Buffer.alloc(0)); } catch { /* ignore */ }
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1000).unref();
    this.emit('close');
  }

  _send(opcode, payload) {
    if (!this.open) return;
    this._sendRaw(opcode, payload);
  }

  _sendRaw(opcode, payload) {
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode; // FIN + opcode
    this.socket.cork();
    this.socket.write(header);
    if (len) this.socket.write(payload);
    this.socket.uncork();
  }

  _onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.open) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_INCOMING)) { this.close(); return; }
        len = Number(big);
        off = 10;
      }
      if (len > MAX_INCOMING) { this.close(); return; }
      let mask = null;
      if (masked) {
        if (this.buf.length < off + 4) return;
        mask = this.buf.subarray(off, off + 4);
        off += 4;
      }
      if (this.buf.length < off + len) return;
      const payload = Buffer.from(this.buf.subarray(off, off + len));
      if (mask) for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + len);

      if (opcode === 0x8) { this.close(); return; }          // close
      if (opcode === 0x9) { this._send(0xA, payload); continue; } // ping -> pong
      if (opcode === 0x1) this.emit('text', payload.toString('utf8'));
      // binary, pong и фрагменты от окна не используются
    }
  }

  _closed() {
    if (!this.open) return;
    this.open = false;
    this.emit('close');
  }
}

/** Принимает HTTP Upgrade и возвращает соединение (или null, если запрос неверный). */
function acceptUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = (req.headers.upgrade || '').toLowerCase();
  if (!key || upgrade !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  return new WsConnection(socket);
}

module.exports = { acceptUpgrade, WsConnection };
