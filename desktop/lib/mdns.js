'use strict';
// Поиск телефона в локальной сети через mDNS / DNS-SD (тот же механизм, что NsdManager на Android).
// Если роутер или брандмауэр блокирует multicast, телефон не найдётся — тогда вводится IP вручную.

const dgram = require('node:dgram');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { parsePacket } = require('./pair');

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const SERVICE = '_vsdcam._tcp.local';
const TYPE_A = 1, TYPE_PTR = 12, TYPE_SRV = 33;

function encodeName(name) {
  const parts = name.split('.').filter(Boolean).map((l) => Buffer.from(l, 'utf8'));
  const out = [];
  for (const p of parts) { out.push(Buffer.from([p.length]), p); }
  out.push(Buffer.from([0]));
  return Buffer.concat(out);
}

/** DNS-запрос PTR для нашего сервиса. unicastResponse — бит QU (ответ прямо нам). */
function buildQuery(unicastResponse) {
  const header = Buffer.alloc(12); // id=0, flags=0, qdcount=1
  header.writeUInt16BE(1, 4);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(TYPE_PTR, 0);
  tail.writeUInt16BE(unicastResponse ? 0x8001 : 0x0001, 2);
  return Buffer.concat([header, encodeName(SERVICE), tail]);
}

function readName(msg, offset) {
  const labels = [];
  let off = offset;
  let end = -1;
  for (let jumps = 0; jumps < 64; jumps++) {
    if (off >= msg.length) throw new Error('bad name');
    const len = msg[off];
    if (len === 0) { if (end < 0) end = off + 1; return { name: labels.join('.'), end }; }
    if ((len & 0xc0) === 0xc0) {
      if (off + 1 >= msg.length) throw new Error('bad pointer');
      if (end < 0) end = off + 2;
      off = ((len & 0x3f) << 8) | msg[off + 1];
      continue;
    }
    if (off + 1 + len > msg.length) throw new Error('bad label');
    labels.push(msg.toString('utf8', off + 1, off + 1 + len));
    off += 1 + len;
  }
  throw new Error('name loop');
}

/** Разбирает DNS-ответ. Возвращает найденные экземпляры нашего сервиса. */
function parseResponse(msg, senderAddress) {
  if (msg.length < 12) return [];
  const flags = msg.readUInt16BE(2);
  if ((flags & 0x8000) === 0) return []; // это запрос, а не ответ
  const qd = msg.readUInt16BE(4);
  const total = msg.readUInt16BE(6) + msg.readUInt16BE(8) + msg.readUInt16BE(10);
  let off = 12;
  for (let i = 0; i < qd; i++) off = readName(msg, off).end + 4;

  const ptr = [];           // {instance, ttl}
  const srv = new Map();    // instance -> {port, target, ttl}
  const a = new Map();      // host -> ip
  for (let i = 0; i < total; i++) {
    const rn = readName(msg, off);
    off = rn.end;
    if (off + 10 > msg.length) break;
    const type = msg.readUInt16BE(off);
    const ttl = msg.readUInt32BE(off + 4);
    const rdlen = msg.readUInt16BE(off + 8);
    const rdata = off + 10;
    off = rdata + rdlen;
    if (off > msg.length) break;
    const name = rn.name.toLowerCase();
    if (type === TYPE_PTR && name === SERVICE) {
      ptr.push({ instance: readName(msg, rdata).name, ttl });
    } else if (type === TYPE_SRV && rdlen >= 7) {
      srv.set(name, { port: msg.readUInt16BE(rdata + 4), target: readName(msg, rdata + 6).name.toLowerCase(), ttl });
    } else if (type === TYPE_A && rdlen === 4) {
      a.set(name, `${msg[rdata]}.${msg[rdata + 1]}.${msg[rdata + 2]}.${msg[rdata + 3]}`);
    }
  }

  const instances = new Map();
  for (const p of ptr) instances.set(p.instance.toLowerCase(), { instance: p.instance, ttl: p.ttl });
  for (const [name, s] of srv) {
    if (name.endsWith('.' + SERVICE) && !instances.has(name)) instances.set(name, { instance: name, ttl: s.ttl });
  }
  const result = [];
  for (const [key, inst] of instances) {
    const s = srv.get(key);
    const host = (s && a.get(s.target)) || senderAddress;
    const label = inst.instance.endsWith('.' + SERVICE) || inst.instance.toLowerCase().endsWith('.' + SERVICE)
      ? inst.instance.slice(0, inst.instance.length - SERVICE.length - 1)
      : inst.instance;
    result.push({ name: label, host, port: s ? s.port : 8765, goodbye: inst.ttl === 0 });
  }
  return result;
}

/** Сетевые адаптеры, подключённые к какой-нибудь сети: [{ name, address }]. */
function adapters() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push({ name, address: i.address });
  }
  return out;
}
const ipv4Interfaces = () => adapters().map((i) => i.address);

/**
 * События: 'change' (массив {name, host, port}); 'pair' ({key, host, port}) — телефон считал QR-код с экрана.
 * Приглашение он присылает на тот же порт, с которого мы ищем телефоны: сюда брандмауэр Windows пропускает ответы,
 * потому что мы только что спрашивали всю сеть.
 */
class Discovery extends EventEmitter {
  constructor() {
    super();
    this.found = new Map();
    this.sockets = [];
    this.timer = null;
  }

  /** Порт, на который телефон присылает пакет после QR-кода; 0 — поиск не работает. */
  get pairPort() {
    const s = this.sockets.find((x) => x.unicast && x.ready);
    return s ? s.sock.address().port : 0;
  }

  /** Адреса этого компьютера в сетях, к которым он подключён: [{ name, address }]. */
  get addresses() { return adapters(); }

  get list() { return [...this.found.values()].map(({ name, host, port }) => ({ name, host, port })); }

  /** @param quiet только слушать, ничего не спрашивая у сети (для тестов) */
  start({ quiet = false } = {}) {
    if (this.timer) return;
    if (quiet) {
      this._openSocket(0, true);
      this.timer = setInterval(() => {}, 60000);
      return;
    }
    // Сокет 1: порт 5353 + multicast-группа — слышит обычные mDNS-ответы.
    this._openSocket(MDNS_PORT, false);
    // Сокет 2: случайный порт, запрос с битом QU — телефон отвечает прямо нам.
    this._openSocket(0, true);
    this.timer = setInterval(() => { this._query(); this._prune(); }, 3000);
    setTimeout(() => this._query(), 300);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    for (const s of this.sockets) { try { s.sock.close(); } catch { /* ignore */ } }
    this.sockets = [];
    if (this.found.size) { this.found.clear(); this.emit('change', this.list); }
  }

  _openSocket(port, unicast) {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const entry = { sock, unicast, ready: false, asking: false };
    sock.on('error', () => { try { sock.close(); } catch { /* ignore */ } entry.ready = false; });
    sock.on('message', (msg, rinfo) => this._onMessage(msg, rinfo));
    sock.bind(port, () => {
      entry.ready = true;
      try { sock.setMulticastTTL(255); } catch { /* ignore */ }
      if (!unicast) for (const addr of ipv4Interfaces()) this._join(entry, addr);
    });
    this.sockets.push(entry);
  }

  /** Слушать ответы, которые телефон отправляет сразу всем, на этом сетевом адаптере. */
  _join(entry, addr) {
    try { entry.sock.addMembership(MDNS_ADDR, addr); } catch { /* уже слушаем, или адаптер без multicast */ }
  }

  _query() {
    const ifaces = ipv4Interfaces();
    return Promise.all(this.sockets.map((s) => this._ask(s, ifaces)));
  }

  /**
   * Отправить запрос через каждый сетевой адаптер. Адаптер выбирается для всего сокета, а сам пакет уходит чуть
   * позже вызова send(). Поэтому к следующему адаптеру переходим, только когда пакет отправлен: иначе все запросы
   * ушли бы через последний — нередко это VPN или виртуальный адаптер, и телефон не находился бы.
   */
  async _ask(entry, ifaces) {
    if (!entry.ready || entry.asking) return;
    entry.asking = true;
    try {
      const q = buildQuery(entry.unicast);
      for (const addr of ifaces) {
        if (!entry.unicast) this._join(entry, addr); // Wi-Fi могли включить уже после запуска программы
        try { entry.sock.setMulticastInterface(addr); } catch { continue; } // адаптер только что отключился
        await new Promise((resolve) => entry.sock.send(q, MDNS_PORT, MDNS_ADDR, resolve));
        if (!this.sockets.includes(entry)) return; // пока пакет отправлялся, поиск остановили
      }
    } catch { /* сокет закрылся */ } finally {
      entry.asking = false;
    }
  }

  _onMessage(msg, rinfo) {
    const pair = parsePacket(msg);
    if (pair) { this.emit('pair', { ...pair, host: rinfo.address }); return; }
    let items;
    try { items = parseResponse(msg, rinfo.address); } catch { return; }
    let changed = false;
    for (const it of items) {
      if (it.goodbye) { changed = this.found.delete(it.name) || changed; continue; }
      const prev = this.found.get(it.name);
      if (!prev || prev.host !== it.host || prev.port !== it.port) changed = true;
      this.found.set(it.name, { ...it, seen: Date.now() });
    }
    if (changed) this.emit('change', this.list);
  }

  _prune() {
    const now = Date.now();
    let changed = false;
    for (const [k, v] of this.found) if (now - v.seen > 15000) { this.found.delete(k); changed = true; }
    if (changed) this.emit('change', this.list);
  }
}

module.exports = { Discovery, parseResponse, buildQuery, encodeName, SERVICE };
