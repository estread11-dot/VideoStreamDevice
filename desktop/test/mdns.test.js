'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseResponse, buildQuery, encodeName, SERVICE } = require('../lib/mdns');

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
