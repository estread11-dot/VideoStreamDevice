'use strict';
// Сервер и посторонние: странные запросы, чужие страницы, внезапно оборванные соединения, завершение без окон.
// Запуск: node --test test/http.test.js

const { before, after, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { startServer, sleep, waitFor } = require('./fake-phone');

/** Запрос «как есть», без исправлений, которые сделал бы браузер. @return { status, text, socket } */
function raw(port, head, { keep = false } = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`${head.join('\r\n')}\r\n\r\n`));
    let text = '';
    const done = () => { if (!keep) s.destroy(); resolve({ status: Number((/^HTTP\/1\.1 (\d+)/.exec(text) || [])[1] || 0), text, socket: s }); };
    s.on('data', (d) => { text += d; if (text.includes('\r\n\r\n')) done(); });
    s.on('close', done);
    s.on('error', reject);
    s.setTimeout(5000, () => { s.destroy(); });
  });
}

const upgrade = (srv, { url = '/ws', host = `127.0.0.1:${srv.port}`, origin = srv.origin } = {}) => [
  `GET ${url} HTTP/1.1`, `Host: ${host}`, 'Connection: Upgrade', 'Upgrade: websocket', `Origin: ${origin}`,
  'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
];

describe('запросы к серверу', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());
  const get = (url, host = `127.0.0.1:${srv.port}`) => raw(srv.port, [`GET ${url} HTTP/1.1`, `Host: ${host}`]);

  test('бессмысленные адреса не роняют сервер', async () => {
    const answers = {};
    for (const url of ['//', '///', 'http://', 'http://[', '/%00', '/%', '/%E0%A4%A', '/..%2f..%2fserver.js', '*']) answers[url] = (await get(url)).status;
    assert.deepEqual(answers, {
      '//': 404, '///': 404, 'http://': 200, 'http://[': 200, '/%00': 400, '/%': 400, '/%E0%A4%A': 400, '/..%2f..%2fserver.js': 403, '*': 200,
    });
    for (const url of ['//', 'http://', '/%00']) assert.equal((await raw(srv.port, upgrade(srv, { url }))).status, 403, url);
    assert.equal((await srv.ping()).app, 'vsd-monitor');
  });

  test('чужое имя, направленное на этот компьютер, не обслуживается', async () => {
    for (const url of ['/', '/api/ping', '/app.js']) assert.equal((await get(url, `evil.example:${srv.port}`)).status, 403, url);
    assert.equal((await get('/', '127.0.0.1')).status, 403, 'и адрес без порта');
    assert.equal((await get('/', `LOCALHOST:${srv.port}`)).status, 200);
    const evil = `evil.example:${srv.port}`;
    assert.equal((await raw(srv.port, upgrade(srv, { host: evil, origin: `http://${evil}` }))).status, 403);
    assert.equal((await raw(srv.port, upgrade(srv, { host: evil }))).status, 403);
    assert.equal((await raw(srv.port, upgrade(srv, { origin: 'http://evil.example' }))).status, 403);
  });

  test('окно нельзя показать внутри чужой страницы', async () => {
    const r = await fetch(`${srv.origin}/`);
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    await r.body.cancel();
  });

  test('соединение, оборванное сразу после отказа, не роняет сервер', async () => {
    for (let i = 0; i < 20; i++) {
      const { status, socket } = await raw(srv.port, upgrade(srv, { origin: 'http://evil.example' }), { keep: true });
      assert.equal(status, 403);
      socket.on('error', () => {});
      socket.write('ещё данные');
      socket.resetAndDestroy();
    }
    // И до ответа: запрос отправлен, соединение уже сброшено.
    for (let i = 0; i < 20; i++) {
      const s = net.connect(srv.port, '127.0.0.1');
      s.on('error', () => {});
      await new Promise((resolve) => s.once('connect', resolve));
      s.write(`${upgrade(srv, { origin: i % 2 ? srv.origin : 'http://evil.example' }).join('\r\n')}\r\n\r\n`);
      s.resetAndDestroy();
    }
    await sleep(200);
    assert.equal((await srv.ping()).windows, 0);
  });

  test('окно, закрывшее только свою сторону соединения, не считается открытым', async () => {
    const { status, socket } = await raw(srv.port, upgrade(srv), { keep: true });
    assert.equal(status, 101);
    assert.equal((await srv.ping()).windows, 1);
    socket.on('error', () => {});
    socket.end();
    let ping;
    await waitFor(() => { srv.ping().then((p) => { ping = p; }); return ping && ping.windows === 0; }, 3000, 'window gone');
  });
});

describe('завершение без окон', { concurrency: true }, () => {
  const idle = (times) => startServer({ args: ['--exit-when-idle'], times });

  test('окно так и не открылось', async (t) => {
    const srv = await idle({ firstWindow: 300 });
    t.after(() => srv.stop());
    assert.equal(await srv.exited, 0);
  });

  test('программу запустили снова, когда сервер собирался завершиться: окно успевает открыться', async (t) => {
    const srv = await idle({ exitIdle: 2000, firstWindow: 60000 });
    t.after(() => srv.stop());
    const w = await srv.window();
    w.ws.close();
    await sleep(500);
    assert.ok(await srv.ping()); // программа запуска спрашивает, работает ли сервер, и открывает окно
    await sleep(2000);           // Windows открывает его не мгновенно
    const again = await srv.window();
    assert.equal(again.last('hello').version, '1.5.0');
    again.ws.close();
    assert.equal(await srv.exited, 0, 'без окон сервер завершается');
  });
});
