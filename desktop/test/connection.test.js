'use strict';
// Связь с телефоном (lib/phone.js): молчащий телефон, «замерший» компьютер, точные числа в командах,
// сведения и пояснения с телефона, отметка конца записи.
// Запуск: node --test test/connection.test.js

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { Worker } = require('node:worker_threads');
const { PhoneLink } = require('../lib/phone');
const { MSG, FL, VIDEO, message, videoPayload, waitFor, sleep } = require('./fake-phone');

const cleanup = [];
after(() => { for (const f of cleanup) f(); });

/** Телефон, который только принимает подключения; onSocket решает, что ему отвечать. */
async function listen(onSocket) {
  const sockets = [];
  const server = net.createServer((s) => { sockets.push(s); s.on('error', () => {}).resume(); onSocket(s, sockets.length); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => { server.close(); for (const s of sockets) s.destroy(); });
  return { port: server.address().port, server, sockets };
}

function connect(port, options) {
  const link = new PhoneLink(options);
  const events = [];
  for (const type of ['state', 'status', 'video', 'info', 'notice']) link.on(type, (e) => events.push([type, e, performance.now()]));
  link.connect('127.0.0.1', port);
  cleanup.push(() => link.stop());
  return { link, events, states: () => events.filter(([t]) => t === 'state').map(([, e]) => e.state) };
}

test('телефон замолчал: связь признаётся потерянной, хотя наши собственные сообщения уходят', async () => {
  const { port, sockets } = await listen((s, n) => {
    if (n === 1) s.write(message(MSG.STATUS)); // одно слово — и тишина
  });
  const { events, states } = connect(port, { silenceMs: 400 });
  await waitFor(() => states().includes('reconnecting'), 5000, 'reconnecting');
  const at = (state) => events.find(([, e]) => e.state === state)[2];
  const took = at('reconnecting') - at('connected');
  assert.ok(took > 390, `рано: ${Math.round(took)} мс`);
  await waitFor(() => sockets[0].destroyed, 1000, 'старое соединение закрыто');
});

test('камеру на телефоне закрыли: это не «пропала связь», а закрытый экран камеры', async () => {
  const { port, server, sockets } = await listen((s) => s.write(message(MSG.STATUS)));
  const { link, events } = connect(port, { silenceMs: 400 });
  await waitFor(() => link.state === 'connected', 2000, 'connected');
  server.close(); // телефон в сети, но никто не ждёт зрителей
  sockets[0].destroy();
  await waitFor(() => link.cameraClosed, 10000, 'refused');
  const last = events.filter(([t]) => t === 'state').at(-1)[1];
  assert.match(last.detail, /экран камеры на нём закрыт/);
  assert.equal(last.closed, true);
  // По новому адресу камеру ещё не открывали.
  link.connect('127.0.0.1', port);
  assert.equal(link.cameraClosed, false);
  await waitFor(() => link.cameraClosed, 10000, 'refused again');
  assert.match(link.detail, /камера на нём не открыта.*сверьте адрес/);
});

test('компьютер «замер» сам, а телефон продолжал передавать: связь не рвётся', async () => {
  // Телефон — в отдельном потоке: он передаёт и тогда, когда этот поток занят.
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const server = require('node:net').createServer((s) => {
      s.on('error', () => {});
      const t = setInterval(() => s.write(Buffer.from(workerData)), 20);
      s.on('close', () => clearInterval(t));
    });
    server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
  `, { eval: true, workerData: message(MSG.STATUS) });
  cleanup.push(() => worker.terminate());
  const port = await new Promise((resolve) => worker.once('message', resolve));
  const { link, states } = connect(port, { silenceMs: 800 });
  await waitFor(() => link.state === 'connected', 2000, 'connected');
  for (let i = 0; i < 2; i++) {
    const until = performance.now() + 1500;
    while (performance.now() < until) { /* диск не отвечает, компьютер спал… */ }
    await sleep(250);
  }
  assert.deepEqual(states(), ['connecting', 'connected']);
});

test('числа в командах передаются точно, последняя команда успевает уйти до отключения', async () => {
  let got = Buffer.alloc(0);
  const { port } = await listen((s) => {
    s.write(message(MSG.STATUS));
    s.on('data', (d) => { got = Buffer.concat([got, d]); });
  });
  const { link } = connect(port);
  await waitFor(() => link.state === 'connected', 2000, 'connected');
  link.sendCommand(MSG.PC_RESUME, 4_398_046_511_105); // больше 32 разрядов: младшая и старшая половины
  link.sendCommand(MSG.PC_RESUME, -1);
  link.sendCommand(MSG.PC_RECORD, 0);
  link.stop();
  assert.equal(link.sendCommand(MSG.PC_RECORD, 1), false, 'после отключения команды не отправляются');
  const commands = () => {
    const list = [];
    for (let i = 0; i + 12 <= got.length; i += 12) if (got.readInt32BE(i) !== MSG.PING) list.push([got.readInt32BE(i), got.readBigInt64BE(i + 4)]);
    return list;
  };
  await waitFor(() => commands().length >= 3, 2000, 'commands');
  assert.deepEqual(commands(), [[MSG.PC_RESUME, 4_398_046_511_105n], [MSG.PC_RESUME, -1n], [MSG.PC_RECORD, 0n]]);
});

test('сведения, пояснения и отметка конца записи доходят; непонятное пропускается', async () => {
  const { port } = await listen((s) => {
    s.write(Buffer.concat([
      message(MSG.STATUS, { flags: FL.REMOTE }),
      message(MSG.INFO, { payload: Buffer.from('{"battery":57,"zoomMax":800}') }),
      message(MSG.INFO, { payload: Buffer.from('{"battery":') }), // битые данные
      message(77, { payload: Buffer.from('из будущей версии') }),
      message(MSG.NOTICE, { flags: FL.PC_STARTING, payload: Buffer.from('Микрофон занят.') }),
      message(MSG.VIDEO, { payload: videoPayload({ ptsUs: 5, frameFlags: VIDEO.KEY, data: Buffer.from([1, 2, 3]) }) }),
      message(MSG.VIDEO, { payload: videoPayload({ ptsUs: 6, frameFlags: 0 }) }), // пустой кадр — не конец записи
      message(MSG.VIDEO, { payload: videoPayload({ ptsUs: 0, frameFlags: VIDEO.END }) }),
    ]));
  });
  const { events } = connect(port);
  const of = (type) => events.filter(([t]) => t === type).map(([, e]) => e);
  await waitFor(() => of('video').some((v) => v.end), 2000, 'end mark');
  assert.deepEqual(of('info'), [{ battery: 57, zoomMax: 800 }]);
  assert.deepEqual(of('notice'), [{ text: 'Микрофон занят.', flags: FL.PC_STARTING }]);
  assert.deepEqual(of('video').map((v) => [v.ptsUs, v.end]), [[5, false], [0, true]]);
  assert.deepEqual(of('status').map((s) => s.msg).slice(0, 3), [MSG.STATUS, MSG.INFO, MSG.INFO], 'вид сообщения известен');
});
