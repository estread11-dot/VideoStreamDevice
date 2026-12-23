'use strict';
// Программа запуска CameraMonitor.exe (installer/Launcher.cs): запуск рядом с занятым сервером, остановка перед
// обновлением, «не засыпай, идёт запись». Вместо сервера — заглушка на своём порту; ни окон, ни вопросов.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');

const CSC = path.join(process.env.WINDIR || '', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const skip = fs.existsSync(CSC) ? false : 'нужен компилятор C#, встроенный в Windows';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-launcher-'));
const exe = path.join(dir, 'CameraMonitor.exe');

// Сервер, который поднимает программа запуска: записывает, с чем его запустили, и отвечает, как настоящий.
const SERVER = `
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
fs.appendFileSync(path.join(__dirname, 'started-' + port + '.txt'), JSON.stringify({
  args: process.argv.slice(2), launcher: process.env.VSD_LAUNCHER, videos: process.env.VSD_VIDEOS_DIR,
}) + '\\n');
if (process.env.VSD_STUB === 'crash') process.exit(1);
http.createServer((req, res) => {
  res.end(JSON.stringify({ app: 'vsd-monitor', recording: 'idle' }));
  if (req.url === '/api/quit') setTimeout(() => process.exit(0), 50);
}).on('error', () => process.exit(0)).listen(port, '127.0.0.1');
setTimeout(() => process.exit(0), 60000); // если тест сорвался и остановить некому
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** С чем программа запуска поднимала сервер на этом порту — по записи на каждый запуск. */
function started(port) {
  const file = path.join(dir, 'app', `started-${port}.txt`);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((s) => JSON.parse(s)) : [];
}

function run(port, args, { env, stdio = 'ignore' } = {}) {
  return spawn(exe, args, {
    windowsHide: true,
    stdio,
    env: { ...process.env, PATH: path.dirname(process.execPath), VSD_PORT: String(port), ...env },
  });
}

/** Запустить CameraMonitor.exe и дождаться конца. */
async function launch(port, args, env) {
  const p = run(port, args, { env });
  const guard = setTimeout(() => p.kill(), 40000); // зависла — тест не должен ждать вечно
  const [code] = await once(p, 'exit');
  clearTimeout(guard);
  return { code, at: Date.now() };
}

/** Уже работающий сервер: answer(req, res) отвечает на запросы, close() освобождает порт, как завершившийся процесс. */
async function running(answer) {
  const s = http.createServer(answer).listen(0, '127.0.0.1');
  await once(s, 'listening');
  const stub = {
    port: s.address().port,
    closedAt: 0,
    close() {
      if (stub.closedAt) return;
      stub.closedAt = Date.now();
      s.close();
      s.closeAllConnections();
    },
  };
  return stub;
}

const ping = (res, recording) => res.end(JSON.stringify({ app: 'vsd-monitor', version: '1.3.0', windows: 1, recording }));

async function freePort() {
  const stub = await running(() => {});
  stub.close();
  return stub.port;
}

test('программа запуска', { skip, concurrency: true, timeout: 90000 }, async (t) => {
  fs.mkdirSync(path.join(dir, 'app'));
  fs.writeFileSync(path.join(dir, 'app', 'server.js'), SERVER);
  execFileSync(CSC, ['/nologo', '/target:winexe', '/codepage:65001', `/out:${exe}`, '/r:System.Windows.Forms.dll',
    '/r:System.Drawing.dll', path.join(__dirname, '..', '..', 'installer', 'Launcher.cs')], { windowsHide: true });

  await Promise.all([
    t.test('сервер один, знает программу запуска и папку «Видео»; остановка его завершает', async () => {
      const port = await freePort();
      assert.equal((await launch(port, ['--server-only'])).code, 0);
      assert.equal((await launch(port, ['--server-only'])).code, 0);
      const [server, ...others] = started(port);
      assert.deepEqual(others, [], 'второй запуск не поднимает второй сервер');
      assert.deepEqual(server.args, ['--exit-when-idle', '--port', String(port)]);
      const [given, real] = [server.launcher, exe].map((file) => fs.realpathSync.native(file)); // путь бывает и коротким: RUNNER~1
      assert.equal(given, real);
      if (server.videos !== undefined) assert.ok(path.isAbsolute(server.videos));
      assert.equal((await launch(port, ['--stop', '--quiet'])).code, 0);
      await assert.rejects(fetch(`http://127.0.0.1:${port}/api/ping`), 'сервер завершился');
    }),

    t.test('сервер занят и отвечает не сразу: программа ждёт, а не сообщает, что он не запустился', async () => {
      const freeAt = Date.now() + 2500;
      const stub = await running((req, res) => setTimeout(ping, Math.max(1, freeAt - Date.now()), res, 'idle'));
      try {
        assert.equal((await launch(stub.port, ['--server-only'])).code, 0);
        assert.deepEqual(started(stub.port), []);
      } finally {
        stub.close();
      }
    }),

    t.test('прежний сервер ещё завершается: программа дожидается и поднимает новый', async () => {
      const stub = await running(() => { /* уже не отвечает */ });
      setTimeout(stub.close, 2000);
      assert.equal((await launch(stub.port, ['--server-only'])).code, 0);
      assert.ok(stub.closedAt);
      assert.equal(started(stub.port).length, 1);
      assert.equal((await launch(stub.port, ['--stop', '--quiet'])).code, 0);
    }),

    t.test('сервер сломался при запуске — сразу ошибка', async () => {
      const port = await freePort();
      assert.equal((await launch(port, ['--server-only'], { VSD_STUB: 'crash' })).code, 1);
      assert.equal(started(port).length, 1);
    }),

    t.test('порт занят чужой программой — сразу ошибка, а саму программу не трогаем', async () => {
      const asked = [];
      const stub = await running((req, res) => { asked.push(req.method); res.writeHead(404).end('nothing here'); });
      try {
        assert.equal((await launch(stub.port, ['--server-only'])).code, 1);
        assert.deepEqual(started(stub.port), []);
        assert.equal((await launch(stub.port, ['--stop', '--quiet'])).code, 0, 'останавливать нечего');
        assert.ok(asked.length && asked.every((method) => method === 'GET'));
      } finally {
        stub.close();
      }
    }),

    t.test('остановка: пока запись сохраняется, сервер не просят завершиться', async () => {
      const savedAt = Date.now() + 2500;
      const state = () => (Date.now() < savedAt ? 'saving' : 'idle');
      const quits = [];
      const stub = await running((req, res) => {
        if (req.method === 'POST') { quits.push(state()); setTimeout(stub.close, 100); }
        ping(res, state());
      });
      try {
        const r = await launch(stub.port, ['--stop', '--quiet']);
        assert.equal(r.code, 0);
        assert.deepEqual(quits, ['idle']);
        assert.ok(stub.closedAt && r.at >= stub.closedAt);
      } finally {
        stub.close();
      }
    }),

    t.test('остановка во время записи: ждём конца, даже если сервер какое-то время не отвечает', async () => {
      let quits = 0;
      const stub = await running((req, res) => {
        if (req.method === 'POST') { quits++; setTimeout(stub.close, 3000); }
        if (req.method === 'POST' || !quits) ping(res, 'recording'); // дальше он занят до самого завершения
      });
      try {
        const r = await launch(stub.port, ['--stop', '--quiet']);
        assert.equal(r.code, 0);
        assert.equal(quits, 1);
        assert.ok(stub.closedAt && r.at >= stub.closedAt, 'программа раньше времени решила, что сервер завершился');
      } finally {
        stub.close();
      }
    }),

    t.test('«не засыпай»: программа работает, пока идёт запись', async () => {
      const port = await freePort();
      const p = run(port, ['--keep-awake'], { stdio: ['pipe', 'ignore', 'ignore'] });
      const ended = once(p, 'exit');
      await sleep(2000);
      assert.equal(p.exitCode, null);
      p.stdin.end('ok\n');
      assert.equal((await ended)[0], 0);
      assert.deepEqual(started(port), [], 'запись закончилась — сервер запускать незачем');
    }),

    t.test('сервер пропал посреди записи — программа поднимает его снова', async () => {
      const port = await freePort();
      const p = run(port, ['--keep-awake'], { stdio: ['pipe', 'ignore', 'ignore'] });
      const ended = once(p, 'exit');
      await sleep(500);
      p.stdin.end(); // так выглядит конец процесса сервера: ввод закрылся без прощания
      assert.equal((await ended)[0], 0);
      assert.equal(started(port).length, 1);
      assert.equal((await launch(port, ['--stop', '--quiet'])).code, 0);
    }),
  ]);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
