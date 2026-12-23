'use strict';
// Остановка записи на компьютер, когда телефон ещё не всё передал: конец записи не теряется.
// Запуск: node --test test/tail.test.js   (нужен FFmpeg в PATH)

const { before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const {
  ff, hasEncoder, FakePhone, startServer, phoneStream, testStream, testPicture, sleep, waitFor, look, frameTimes, decodeErrors,
} = require('./fake-phone');

const skip = ff.ok && hasEncoder('libx264') ? false : 'нужен FFmpeg с libx264';
let h264, heavy, picture; // heavy — неподвижная картинка: ключевые кадры по 80 КБ, остальные крошечные
const STILL = ['-f', 'lavfi', '-i', 'mandelbrot=size=640x360:rate=30,loop=loop=-1:size=1:start=0', '-t', '2', '-crf', '1'];
before(async () => { if (!skip) [h264, heavy, picture] = await Promise.all([testStream(), phoneStream('h264', STILL), testPicture()]); });

const actions = (phone) => phone.requests.map((r) => r.action);

/** Идёт запись по медленной сети, и у телефона накопилось backlog миллисекунд ещё не переданного. */
async function behind(t, phoneOptions, times, backlog = 3000) {
  const phone = await new FakePhone({ stream: h264, bytesPerSec: 400_000, ...phoneOptions }).listen();
  phone.jpeg = phoneOptions.jpeg || null;
  const srv = await startServer({ times });
  t.after(async () => { phone.close(); await srv.stop(); });
  const w = await srv.window();
  await w.connect(phone);
  await w.record();
  await waitFor(() => w.pc().stats && w.pc().stats.frames > 10, 8000, 'first frames');
  phone.skip(backlog);
  return { phone, srv, w };
}

async function assertWhole(phone, file) {
  const times = await frameTimes(file);
  assert.equal(times.length, phone.captured.length, 'в файле все снятые кадры');
  const last = (phone.captured[phone.captured.length - 1] - phone.captured[0]) / 1000;
  assert.ok(Math.abs(times[times.length - 1] - last) <= 2);
  const f = await look(file);
  assert.ok(Math.abs(f.video - f.audio) < 0.2, `видео ${f.video} с, звук ${f.audio} с`);
  assert.equal(await decodeErrors(file), '');
}

describe('остаток записи', { skip, concurrency: true }, () => {
  for (const [kind, name] of [['old', 'старое'], ['new', 'новое']]) {
    test(`остановка в программе, ${name} приложение: всё снятое попадает в файл`, async (t) => {
      const { phone, w } = await behind(t, { kind });
      const { lastSaved, message } = await w.stop();
      await assertWhole(phone, lastSaved.file);
      assert.equal(message, '');
      assert.deepEqual(actions(phone), [1, 0]);
      const phases = [...new Set(w.json.filter((m) => m.type === 'pc' && m.state === 'saving').map((m) => m.phase))];
      assert.deepEqual(phases, ['receiving', 'muxing'], 'окно знает, чего мы ждём');
      const last = w.json.filter((m) => m.type === 'pc').pop();
      assert.deepEqual([last.state, last.phase], ['idle', '']);
    });
  }

  for (const kind of ['old', 'new']) {
    test(`сеть еле работает, один кадр идёт дольше обычного срока ожидания (${kind}): ждём, пока приходят его части`, async (t) => {
      const { phone, w } = await behind(t, { kind, stream: heavy, audio: false, bytesPerSec: 0 }, { tailQuiet: 1500, tailQuietMarked: 1500 }, 1000);
      phone.bytesPerSec = 35_000; // ключевой кадр — больше двух секунд
      const { lastSaved } = await w.stop();
      assert.equal((await frameTimes(lastSaved.file)).length, phone.captured.length);
    });
  }

  test('приложение присылает картинки, а «стоп» доходит с опозданием: видео и звук кончаются вместе', async (t) => {
    const { phone, w } = await behind(t, { kind: 'old', bytesPerSec: 0, jpeg: picture });
    phone.lag = 1000;
    const { lastSaved } = await w.stop();
    const f = await look(lastSaved.file);
    assert.ok(f.video > 4 && Math.abs(f.video - f.audio) < 0.3, `видео ${f.video} с, звук ${f.audio} с`);
  });

  test('телефон закончил сам: файл сохраняется сразу и целиком, причина названа', async (t) => {
    const { phone, srv, w } = await behind(t, { kind: 'new' });
    phone.notice('Телефон перегрелся — запись на компьютер остановлена.');
    phone.stop();
    const { lastSaved, message, reports } = await w.saved();
    await assertWhole(phone, lastSaved.file);
    assert.match(message, /^Телефон прекратил запись на компьютер\. Сообщение телефона: «Телефон перегрелся/);
    assert.deepEqual([reports[0].reason, reports[0].file], ['phone', lastSaved.file]);
    assert.ok(w.json.some((m) => m.type === 'notice' && /перегрелся/.test(m.text)), 'пояснение дошло до окна сразу');
    assert.ok(!/silence|time limit/.test(srv.log()), 'ждать по времени не пришлось');
    assert.deepEqual(actions(phone), [1], 'останавливать уже нечего');
  });

  test('подключаемся к другому телефону: сначала забираем остаток записи у первого', async (t) => {
    const { phone, w } = await behind(t, { kind: 'new' });
    const other = await new FakePhone({ stream: h264 }).listen();
    t.after(() => other.close());
    w.send({ cmd: 'connect', host: other.host });
    const { lastSaved, message, reports } = await w.saved();
    await assertWhole(phone, lastSaved.file);
    assert.deepEqual([message, reports], ['', []], 'остановил сам человек');
    await w.until(() => other.greeted, 3000, 'other phone');
    assert.equal(phone.sock, null, 'первый телефон отпущен');
  });

  test('пока забираем остаток, человек передумал и остался с этим телефоном', async (t) => {
    const { phone, w } = await behind(t, { kind: 'new' });
    const other = await new FakePhone({ stream: h264 }).listen();
    t.after(() => other.close());
    phone.bytesPerSec = 150_000;
    w.send({ cmd: 'connect', host: other.host });
    await w.until(() => w.pc().phase === 'receiving', 3000, 'receiving');
    w.send({ cmd: 'connect', host: phone.host });
    const { lastSaved } = await w.saved();
    await assertWhole(phone, lastSaved.file);
    await w.until(() => w.last('state').state === 'connected', 3000, 'connected');
    await sleep(200);
    assert.equal(other.connections, 0, 'к отменённому адресу не подключались');
    assert.ok(phone.sock);
  });

  test('сеть пропала незаметно, и «стоп» до телефона не дошёл: сохраняем и останавливаем телефон, когда он вернётся', async (t) => {
    const { phone, w } = await behind(t, { kind: 'new', bytesPerSec: 0 }, { silence: 1500 });
    await w.until(() => w.pc().stats.seconds > 3, 5000, 'recorded seconds');
    phone.mute();
    const { lastSaved, message } = await w.stop();
    assert.ok((await look(lastSaved.file)).video > 3);
    assert.match(message, /^Конец записи с телефона не пришёл/);
    await w.until(() => phone.state === 'idle', 6000, 'phone stopped');
    assert.deepEqual(actions(phone), [1, 0]);
  });

  test('окно закрыли во время записи: файл целый, следующее окно об этом расскажет', async (t) => {
    const { phone, srv, w } = await behind(t, { kind: 'new' }, { release: 300 });
    w.ws.close();
    await waitFor(() => phone.connections && !phone.sock, 15000, 'phone released');
    const later = await srv.window();
    const pc = await later.until(() => (later.pc().reports.length ? later.pc() : null), 15000, 'report');
    assert.equal(pc.reports[0].reason, 'window closed');
    await assertWhole(phone, pc.reports[0].file);
  });

  test('окно закрыли и открыли, пока телефон досылал остаток: телефон остаётся подключённым', async (t) => {
    const { phone, srv, w } = await behind(t, { kind: 'new' }, { release: 200 });
    phone.bytesPerSec = 120_000;
    w.ws.close();
    await waitFor(() => actions(phone).includes(0), 5000, 'stop command');
    const again = await srv.window();
    assert.equal(again.pc().phase, 'receiving');
    const { reports } = await again.until(() => (again.pc().state === 'idle' ? again.pc() : null), 15000, 'saved');
    await assertWhole(phone, reports[0].file);
    await sleep(300);
    assert.ok(phone.sock, 'связь с телефоном не разорвана');
    assert.equal(phone.connections, 1);
  });
});
