'use strict';
const test = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { Discovery, parseResponse, buildQuery, encodeName, SERVICE } = require('../lib/mdns');

function rr(nameBuf, type, ttl, rdata) {
  const h = Buffer.alloc(10);
  h.writeUInt16BE(type, 0); h.writeUInt16BE(0x8001, 2); h.writeUInt32BE(ttl, 4); h.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([nameBuf, h, rdata]);
}

// Ответ в духе Android NsdManager: PTR в ответах, SRV и A в дополнительных записях.
function androidLikeResponse(instance, ip, port, ttl = 120) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2); // response, authoritative
  header.writeUInt16BE(1, 6);      // answers
  header.writeUInt16BE(2, 10);     // additional
  const full = `${instance}.${SERVICE}`;
  const ptr = rr(encodeName(SERVICE), 12, ttl, encodeName(full));
  const srvData = Buffer.concat([Buffer.from([0, 0, 0, 0, port >> 8, port & 0xff]), encodeName('Android_abc.local')]);
  const srv = rr(encodeName(full), 33, ttl, srvData);
  const a = rr(encodeName('Android_abc.local'), 1, ttl, Buffer.from(ip.split('.').map(Number)));
  return Buffer.concat([header, ptr, srv, a]);
}

test('находит телефон, имя на кириллице, адрес из записи A', () => {
  const msg = androidLikeResponse('Камера samsung SM-A165F', '192.168.1.23', 8765);
  const res = parseResponse(msg, '10.0.0.99');
  assert.deepEqual(res, [{ name: 'Камера samsung SM-A165F', host: '192.168.1.23', port: 8765, goodbye: false }]);
});

test('без записи A берёт адрес отправителя', () => {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2); header.writeUInt16BE(1, 6);
  const msg = Buffer.concat([header, rr(encodeName(SERVICE), 12, 120, encodeName(`Cam.${SERVICE}`))]);
  assert.deepEqual(parseResponse(msg, '192.168.0.5'), [{ name: 'Cam', host: '192.168.0.5', port: 8765, goodbye: false }]);
});

test('сжатые имена (указатели) разбираются', () => {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2); header.writeUInt16BE(1, 6);
  const svc = encodeName(SERVICE);
  // PTR: имя записи — сервис (смещение 12), rdata = "Phone" + указатель на смещение 12
  const rdata = Buffer.concat([Buffer.from([5]), Buffer.from('Phone'), Buffer.from([0xc0, 12])]);
  const msg = Buffer.concat([header, rr(svc, 12, 120, rdata)]);
  assert.equal(parseResponse(msg, '1.2.3.4')[0].name, 'Phone');
});

test('чужие сервисы и запросы игнорируются, битые пакеты не падают', () => {
  assert.deepEqual(parseResponse(buildQuery(true), '1.1.1.1'), []);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2); header.writeUInt16BE(1, 6);
  const other = Buffer.concat([header, rr(encodeName('_http._tcp.local'), 12, 120, encodeName('X._http._tcp.local'))]);
  assert.deepEqual(parseResponse(other, '1.1.1.1'), []);
  const truncated = androidLikeResponse('A', '1.2.3.4', 8765).subarray(0, 30);
  assert.doesNotThrow(() => { try { parseResponse(truncated, '1.1.1.1'); } catch (e) { if (!(e instanceof Error)) throw e; } });
});

test('ttl=0 означает «телефон ушёл»', () => {
  const res = parseResponse(androidLikeResponse('Cam', '192.168.1.2', 8765, 0), '1.1.1.1');
  assert.equal(res[0].goodbye, true);
});

/** Сокет, который, как настоящий, отправляет пакет позже вызова send() — через адаптер, выбранный к этому времени. */
class SlowSocket extends EventEmitter {
  constructor() { super(); this.sent = []; this.joined = []; this.closed = false; }
  bind(port, ready) { this.port = port; setImmediate(ready); }
  setMulticastTTL() {}
  setMulticastInterface(addr) { assert.ok(!this.closed); this.via = addr; }
  addMembership(group, addr) {
    if (this.joined.includes(addr)) throw new Error('addMembership EADDRINUSE');
    this.joined.push(addr);
  }
  send(msg, port, address, done) {
    assert.ok(!this.closed, 'отправка через закрытый сокет');
    setImmediate(() => { if (this.closed) return; this.sent.push(this.via); if (done) done(null); }); // закрыли — ответа не будет
  }
  close() { this.closed = true; }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Поиск на поддельных сокетах; adapters — адреса сетевых адаптеров компьютера (их можно менять по ходу). */
async function withDiscovery(t, adapters, run) {
  const sockets = [];
  t.mock.method(dgram, 'createSocket', () => { sockets.push(new SlowSocket()); return sockets.at(-1); });
  t.mock.method(os, 'networkInterfaces', () => Object.fromEntries(
    adapters.map((address, i) => [`Адаптер ${i}`, [{ family: 'IPv4', internal: false, address }]])));
  const d = new Discovery();
  d.start();
  await tick(); // сокеты открылись
  try { await run(d, sockets); } finally { d.stop(); }
}

test('поиск телефона: запрос уходит через каждый сетевой адаптер, а не несколько раз через последний', async (t) => {
  const adapters = ['192.168.1.5', '172.20.0.1', '10.8.0.2'];
  await withDiscovery(t, adapters, async (d, sockets) => {
    // Следующий запрос может начаться, пока не закончился прежний: порядок от этого не сбивается.
    await Promise.all([d._query(), d._query()]);
    assert.equal(sockets.length, 2);
    for (const s of sockets) assert.deepEqual(s.sent, adapters);
  });
});

test('поиск телефона: адаптер, включённый позже, тоже участвует', async (t) => {
  const adapters = ['172.20.0.1'];
  await withDiscovery(t, adapters, async (d, sockets) => {
    await d._query();
    adapters.push('192.168.1.5');
    await d._query();
    const all = sockets.find((s) => s.port === 5353); // на этот сокет приходят ответы, отправленные всем
    assert.deepEqual(all.joined, ['172.20.0.1', '192.168.1.5']);
    for (const s of sockets) assert.deepEqual(s.sent, ['172.20.0.1', '172.20.0.1', '192.168.1.5']);
  });
});

test('поиск телефона: остановка посреди отправки, потом поиск снова работает', async (t) => {
  const adapters = ['192.168.1.5', '172.20.0.1'];
  await withDiscovery(t, adapters, async (d, sockets) => {
    d._query();
    d.stop(); // первый пакет ещё не ушёл
    await tick();
    await tick();
    for (const s of sockets) assert.deepEqual(s.sent, []);
    d.start();
    await tick();
    await d._query();
    assert.equal(sockets.length, 4);
    for (const s of sockets.slice(2)) assert.deepEqual(s.sent, adapters);
  });
});
