'use strict';
// Телефон 0.9+ пускает только знакомые мониторы: компьютер представляется, ждёт разрешения и объясняет, что происходит.
// Запуск: node --test test/access.test.js

const { before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ff, hasEncoder, FakePhone, startServer, tempDir, testStream, sleep, look } = require('./fake-phone');

const skip = ff.ok && hasEncoder('libx264') ? false : 'нужен FFmpeg с libx264';
let h264;
before(async () => { if (!skip) h264 = await testStream(); });

const states = (w) => w.json.filter((m) => m.type === 'state' || m.type === 'hello').map((m) => m.state);

/** Телефон, который ещё никого не знает, и окно, подключающееся к нему. */
async function meet(t, known = []) {
  const phone = await new FakePhone({ stream: h264 }).listen();
  phone.known = new Set(known);
  const dirs = tempDir();
  const servers = [];
  // Сначала останавливаем серверы, потом убираем их папку: иначе она занята, и уборка срывается на полпути.
  t.after(async () => {
    phone.close();
    for (const srv of servers) await srv.stop({ keep: srv !== servers.at(-1) });
  });
  const open = async () => {
    const srv = await startServer({ dirs });
    servers.push(srv);
    const w = await srv.window();
    w.send({ cmd: 'connect', host: phone.host });
    return { srv, w };
  };
  return { phone, dirs, open, ...await open() };
}

describe('новый монитор', { skip, concurrency: true }, () => {
  test('телефон спрашивает один раз, а потом узнаёт компьютер и после перезапуска программы', async (t) => {
    const { phone, dirs, srv, w, open } = await meet(t);
    const asked = await w.until(() => w.json.find((m) => m.type === 'state' && m.state === 'approval'), 5000, 'approval');
    assert.match(asked.detail, /^Разрешите подключение на телефоне/);
    assert.match(phone.hello.name, /^Компьютер ./);
    assert.ok(asked.detail.includes(`«${phone.hello.name}»`), 'по этому названию человек узнаёт компьютер в вопросе на телефоне');
    // Пока не разрешили, окно ничего не получает и ничем не управляет.
    w.send({ cmd: 'torch', on: true });
    w.send({ cmd: 'pcRecord', on: true });
    await sleep(400);
    assert.deepEqual(phone.commands, []);
    assert.ok(!w.json.some((m) => m.type === 'status'));
    phone.allow();
    await w.until(() => w.last('status'), 5000, 'connected');
    assert.deepEqual(states(w).slice(-2), ['approval', 'connected']);
    const { id } = phone.hello;
    assert.equal(JSON.parse(fs.readFileSync(path.join(dirs.data, 'config.json'), 'utf8')).monitorId, id);

    await srv.stop({ keep: true });
    const next = await open();
    await next.w.until(() => next.w.last('status'), 5000, 'connected again');
    assert.ok(!states(next.w).includes('approval'), 'второй раз не спрашивает');
    assert.equal(phone.hello.id, id);
  });

  test('на телефоне отказали: понятно, что случилось и что делать', async (t) => {
    const { phone, w } = await meet(t);
    await w.until(() => states(w).includes('approval'), 5000, 'approval');
    phone.deny();
    const m = await w.until(() => w.json.find((x) => x.type === 'state' && /отклонили/.test(x.detail)), 5000, 'denied');
    assert.equal(m.state, 'refused');
    assert.match(m.detail, /закройте на нём камеру и откройте её ещё раз/);
  });

  test('обрыв связи во время записи: телефон узнаёт компьютер сам, и в видео нет пропуска', async (t) => {
    const { phone, w } = await meet(t);
    await w.until(() => states(w).includes('approval'), 5000, 'approval');
    phone.allow();
    await w.until(() => w.last('status'), 5000, 'connected');
    w.send({ cmd: 'pcRecord', on: true });
    await w.until(() => w.pc().stats && w.pc().stats.frames > 20, 10000, 'frames');
    phone.cut();
    phone.skip(4000);
    await w.until(() => states(w).at(-1) === 'reconnecting', 5000, 'lost');
    await w.until(() => states(w).at(-1) === 'connected', 5000, 'back');
    await sleep(500);
    w.send({ cmd: 'pcRecord', on: false });
    const pc = await w.until(() => (w.pc().state === 'idle' && w.pc().lastSaved ? w.pc() : null), 20000, 'saved');
    assert.equal((await look(pc.lastSaved.file)).frames, phone.captured.length);
    assert.equal(pc.message, '');
  });
});
