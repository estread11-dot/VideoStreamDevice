'use strict';
// Запись на компьютер при обрывах связи: старое приложение на телефоне (съёмка прерывается) и новое
// (снимает дальше и досылает), перезапуск приложения посреди записи, связь не вернулась.
// Запуск: node --test test/resume.test.js   (нужен FFmpeg в PATH)

const { before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const {
  ff, hasEncoder, MSG, FakePhone, startServer, testStream, testPicture, sleep, waitFor, look, frameTimes, decodeErrors, silentSeconds,
} = require('./fake-phone');

const skip = ff.ok && hasEncoder('libx264') ? false : 'нужен FFmpeg с libx264';
let h264, small, picture;
before(async () => { if (!skip) [h264, small, picture] = await Promise.all([testStream(), testStream('h264', '480x270'), testPicture()]); });

/** Телефон, сервер и окно, в котором уже идёт запись. */
async function recording(t, phoneOptions, times) {
  const phone = await new FakePhone({ stream: h264, ...phoneOptions }).listen();
  const srv = await startServer({ times });
  t.after(async () => { phone.close(); await srv.stop(); });
  const w = await srv.window();
  await w.connect(phone);
  await w.record();
  await waitFor(() => w.pc().stats && w.pc().stats.frames > 10, 5000, 'first frames');
  return { phone, srv, w };
}

/** Связь пропала на ms миллисекунд (по часам телефона), потом телефон снова в сети. */
async function lineBreak(phone, w, ms) {
  phone.reachable = false;
  phone.cut();
  await w.until(() => w.last('state').state === 'reconnecting', 3000, 'link lost');
  phone.skip(ms);
  phone.reachable = true;
  await w.until(() => w.last('state').state === 'connected', 5000, 'reconnected');
}

const actions = (phone) => phone.requests.map((r) => r.action);

/** Сколько длится снятое телефоном и какой в нём самый большой пропуск, с. */
function filmed(phone) {
  const c = phone.captured;
  return { length: (c[c.length - 1] - c[0]) / 1e6, gap: Math.max(...c.map((at, i) => (i ? at - c[i - 1] : 0))) / 1e6 };
}

/** «…пропущено N с» в сообщении о записи: N — как в действительности (с точностью до секунды). */
function assertLost(message, seconds) {
  const m = /Из-за обрыва связи пропущено (\d+) с\./.exec(message);
  assert.ok(m && Math.abs(Number(m[1]) - seconds) <= 1, `пропуск ${seconds} с, сообщение: «${message}»`);
}

describe('обрыв связи во время записи', { skip, concurrency: true }, () => {
  test('старое приложение, 11 секунд без связи: видео и звук одной длины, про пропуск сказано', async (t) => {
    const { phone, w } = await recording(t, { kind: 'old' });
    await lineBreak(phone, w, 11000);
    await sleep(1200);
    const { lastSaved, message } = await w.stop();
    const f = await look(lastSaved.file);
    const { length, gap } = filmed(phone);
    assert.ok(gap > 11);
    assert.ok(Math.abs(f.video - length) < 0.2, `длина видео ${f.video} с вместо ${length}`);
    assert.ok(Math.abs(f.video - f.audio) < 0.3, `видео ${f.video} с, звук ${f.audio} с`);
    const quiet = await silentSeconds(lastSaved.file);
    assert.ok(Math.abs(quiet - gap) < 0.3, `тишина вместо пропавшего звука: ${quiet} с вместо ${gap}`);
    assertLost(message, gap);
    assert.equal(await decodeErrors(lastSaved.file), '');
    assert.deepEqual(actions(phone), [1, 2, 0]);
    assert.ok(!phone.commands.some((c) => c.type === MSG.PC_RESUME), 'старому приложению незнакомая команда не отправляется');
  });

  test('новое приложение: после обрыва в файле все кадры, ни одного лишнего', async (t) => {
    const { phone, w } = await recording(t, { kind: 'new' });
    phone.lose = 7; // последние кадры перед обрывом телефон отправил, но до компьютера они не дошли
    await waitFor(() => !phone.reachable, 2000);
    await lineBreak(phone, w, 8000);
    await sleep(500);
    phone.lose = 3;
    await waitFor(() => !phone.reachable, 2000);
    await lineBreak(phone, w, 2000);
    await sleep(500);
    const { lastSaved, message } = await w.stop();
    const { file } = lastSaved;
    const times = await frameTimes(file);
    assert.equal(times.length, phone.captured.length, 'кадров в файле столько же, сколько снял телефон');
    times.forEach((ms, i) => {
      const at = (phone.captured[i] - phone.captured[0]) / 1000;
      assert.ok(Math.abs(ms - at) <= 2, `кадр ${i}: ${ms} мс вместо ${at}`);
    });
    const f = await look(file);
    assert.ok(Math.abs(f.video - f.audio) < 0.15, `видео ${f.video} с, звук ${f.audio} с`);
    assert.equal(await silentSeconds(file), 0, 'звук тоже без пропусков');
    assert.equal(await decodeErrors(file), '');
    assert.equal(message, '', 'ничего не потеряно — и сообщать не о чем');
    assert.deepEqual(w.warnings().filter((x) => /не прих|перестал/.test(x)), []);
    assert.deepEqual(actions(phone), [1, 2, 2, 0]);
  });

  test('связь пропала раньше, чем дошёл первый кадр: телефон досылает запись с самого начала', async (t) => {
    const phone = await new FakePhone({ stream: h264, kind: 'new' }).listen();
    const srv = await startServer();
    t.after(async () => { phone.close(); await srv.stop(); });
    const w = await srv.window();
    await w.connect(phone);
    phone.lose = 5; // в том числе параметры кодека
    await w.record();
    await waitFor(() => !phone.reachable, 2000);
    await lineBreak(phone, w, 15000); // звука за это время накопится много, и придёт он раньше видео
    await w.until(() => w.pc().stats.seconds > 15, 8000, 'everything received');
    const { lastSaved, message } = await w.stop();
    const f = await look(lastSaved.file);
    assert.equal(f.frames, phone.captured.length);
    assert.ok(Math.abs(f.video - f.audio) < 0.15, `видео ${f.video} с, звук ${f.audio} с`);
    assert.equal(await silentSeconds(lastSaved.file), 0);
    assert.equal(message, '');
    assert.deepEqual(phone.commands.filter((c) => c.type === MSG.PC_RESUME).map((c) => c.value), [-1]);
  });

  test('приложение на телефоне перезапустили, видео то же: запись продолжается в том же файле', async (t) => {
    const { phone, w } = await recording(t, { kind: 'new' });
    phone.reachable = false;
    const first = phone.captured;
    phone.restart();
    phone.skip(4000);
    phone.reachable = true;
    await w.until(() => actions(phone).includes(2) && phone.captured.length > 15, 5000, 'filming again');
    const { lastSaved, message } = await w.stop();
    const f = await look(lastSaved.file);
    assert.equal(lastSaved.files.length, 1);
    assert.ok(f.frames > phone.captured.length + 10 && f.frames <= phone.captured.length + first.length, `кадров ${f.frames}`);
    assert.ok(Math.abs(f.video - f.audio) < 0.3, `видео ${f.video} с, звук ${f.audio} с`);
    assertLost(message, (phone.captured[0] - first[first.length - 1]) / 1e6);
    assert.equal(await decodeErrors(lastSaved.file), '');
  });

  test('после перезапуска приложения видео стало другим: продолжение — в новом файле, телефон не останавливаем', async (t) => {
    const { phone, w } = await recording(t, { kind: 'new' });
    phone.reachable = false;
    phone.restart();
    phone.stream = small;
    phone.reachable = true;
    await w.until(() => actions(phone).includes(2) && phone.captured.length > 15, 5000, 'filming again');
    const { lastSaved, message } = await w.stop();
    assert.equal(lastSaved.files.length, 2);
    const [a, b] = await Promise.all(lastSaved.files.map(look));
    assert.deepEqual([a.size, b.size], ['640x360', '480x270']);
    assert.equal(b.frames, phone.captured.length);
    assert.ok(b.audio > 0.3 && Math.abs(b.video - b.audio) < 0.3, 'звук есть и во втором файле');
    for (const file of lastSaved.files) assert.equal(await decodeErrors(file), '');
    assert.match(message, /из нескольких файлов: «VSD_.*\.mp4», «VSD_.*\.mp4»/);
    assert.ok(w.warnings().some((x) => /продолжается в новом файле/.test(x)));
    assert.deepEqual(actions(phone), [1, 2, 0]);
  });

  test('старое приложение после перезапуска присылает только картинки: пишем их в новый файл', async (t) => {
    const { phone, w } = await recording(t, { kind: 'old' }, { pcOtherMode: 500 });
    phone.reachable = false;
    phone.restart();
    phone.jpeg = picture;
    phone.reachable = true;
    await w.until(() => w.pc().stats.mode === 'jpeg' && w.pc().stats.seconds > 1, 8000, 'recording pictures');
    const { lastSaved } = await w.stop();
    assert.equal(lastSaved.files.length, 2);
    const [a, b] = await Promise.all(lastSaved.files.map(look));
    assert.equal(a.rotation, 270);
    assert.equal(b.size, '360x640', 'кадры JPEG сервер поворачивает сам');
    assert.ok(b.video > 1 && Math.abs(b.video - b.audio) < 0.3, `видео ${b.video} с, звук ${b.audio} с`);
    assert.ok(w.warnings().some((x) => /картинками/.test(x)));
  });

  test('связь не вернулась: файл сохранён, сообщение ждёт человека, вернувшийся телефон перестаёт снимать', async (t) => {
    const { phone, srv, w } = await recording(t, { kind: 'new' }, { pcLost: 700 });
    phone.reachable = false;
    phone.cut();
    const { lastSaved, message } = await w.saved();
    assert.ok(w.json.some((m) => m.linkLost && m.phoneBuffers), 'окно знает, что связь пропала, а телефон снимает дальше');
    assert.match(message, /^Связь с телефоном потеряна/);
    assert.ok((await look(lastSaved.file)).frames > 10);
    assert.equal(phone.state, 'suspended');
    phone.reachable = true;
    await w.until(() => phone.state === 'idle', 6000, 'phone stopped');
    assert.deepEqual(actions(phone), [1, 0]);
    await sleep(300);
    assert.deepEqual(actions(phone), [1, 0], '«стоп» отправляется один раз');

    // Сообщение увидит и окно, открытое позже, — пока его не закроют.
    const later = await srv.window();
    const [report] = await later.until(() => later.pc().reports, 2000, 'reports');
    assert.deepEqual([report.reason, report.file], ['lost', lastSaved.file]);
    assert.match(report.text, /Связь с телефоном потеряна.*Сохранено: «VSD_/);
    later.send({ cmd: 'closeReport', id: report.id });
    await w.until(() => !w.pc().reports.length, 2000, 'report closed');
  });
});
