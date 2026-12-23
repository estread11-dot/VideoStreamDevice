'use strict';
// Начало записи, отказы телефона, пропавшее видео, сведения о телефоне, увеличение, выбор папки.
// Запуск: node --test test/recording.test.js   (нужен FFmpeg в PATH)

const { before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ff, hasEncoder, FL, MSG, FakePhone, startServer, tempDir, testStream, sleep, waitFor, look, decodeErrors, silentSeconds,
} = require('./fake-phone');

const skip = ff.ok && hasEncoder('libx264') ? false : 'нужен FFmpeg с libx264';
let h264;
before(async () => { if (!skip) h264 = await testStream(); });

const actions = (phone) => phone.requests.map((r) => r.action);

/** Телефон, сервер и подключённое окно. */
async function connected(t, phoneOptions, serverOptions) {
  const phone = await new FakePhone({ stream: h264, ...phoneOptions }).listen();
  const srv = await startServer(serverOptions);
  t.after(async () => { phone.close(); await srv.stop(); });
  const w = await srv.window();
  await w.connect(phone);
  return { phone, srv, w };
}

describe('запись на компьютер', { skip, concurrency: true }, () => {
  test('первые кадры пришли раньше, чем телефон сообщил о записи: в файле они есть', async (t) => {
    const { phone, w } = await connected(t, { kind: 'old' });
    phone.beforeFlag = true;
    phone.startDelay = 300;
    await w.record();
    await sleep(700);
    const { lastSaved } = await w.stop();
    const f = await look(lastSaved.file);
    assert.equal(f.frames, phone.captured.length);
    assert.ok(Math.abs(f.video - f.audio) < 0.2, `видео ${f.video} с, звук ${f.audio} с`);
    assert.equal(await decodeErrors(lastSaved.file), '');
  });

  test('телефон отказался: причина видна сразу, ждать конца срока не нужно', async (t) => {
    const { phone, w } = await connected(t, {}, { times: { pcStart: 60000 } });
    phone.refuse = 'Идёт проверка подсветки — запись на компьютер можно начать после неё.';
    w.send({ cmd: 'pcRecord', on: true });
    await w.until(() => w.json.some((m) => m.state === 'starting'), 3000, 'starting');
    await w.until(() => w.pc().state === 'idle' && w.pc().message === phone.refuse, 3000, 'refusal');
    assert.deepEqual(w.pc().reports, []);
    phone.refuse = '';
    await w.record(); // и начать снова можно тут же
    await w.stop();
  });

  test('пояснение во время подготовки — ещё не отказ', async (t) => {
    const { phone, w } = await connected(t, {}, { times: { pcStart: 60000 } });
    phone.startDelay = 60000;
    w.send({ cmd: 'pcRecord', on: true });
    await waitFor(() => phone.state === 'starting', 3000, 'starting');
    phone.notice('Микрофон занят другим приложением.');
    await w.until(() => w.last('notice'), 2000, 'notice');
    assert.equal(w.pc().state, 'starting');
    phone.begin();
    await w.until(() => w.pc().state === 'recording', 3000, 'recording');
    await w.stop();
  });

  test('телефон уже записывает для другого компьютера или ещё сохраняет своё видео: не вмешиваемся', async (t) => {
    const busy = [
      [FL.PC_RECORDING, /передаёт запись на другой компьютер/], [FL.PC_STARTING, /передаёт запись на другой компьютер/],
      [FL.RECORDING | FL.SAVING, /ещё сохраняет своё видео/],
    ];
    await Promise.all(busy.map(async ([flags, why]) => {
      const { phone, w } = await connected(t, { flags });
      w.send({ cmd: 'pcRecord', on: true });
      await w.until(() => w.warnings().some((x) => why.test(x)), 3000, 'refusal');
      assert.deepEqual(phone.requests, []);
      assert.equal(w.pc().state, 'idle');
    }));
  });

  test('микрофон на телефоне был занят и освободился посреди записи: звук в ней появляется', async (t) => {
    const { phone, w } = await connected(t, { audio: false });
    await w.record();
    await w.until(() => w.warnings().some((x) => /пока идёт без звука/.test(x)), 5000, 'warning');
    phone.skip(6000);
    await w.until(() => w.pc().stats.seconds > 7, 5000, 'recorded seconds');
    assert.equal(w.pc().stats.audio, false);
    phone.audio = true;
    phone.skip(2000);
    await w.until(() => w.pc().stats.audio, 5000, 'sound');
    const { lastSaved, message } = await w.stop();
    const f = await look(lastSaved.file);
    assert.ok(Math.abs(f.video - f.audio) < 0.2, `видео ${f.video} с, звук ${f.audio} с`);
    const quiet = await silentSeconds(lastSaved.file);
    assert.ok(quiet > 7 && f.audio - quiet > 1.8, `тишины ${quiet} с из ${f.audio}`);
    assert.match(message, /^Звук с телефона пропадал: без звука \d+ с\.$/);
  });

  test('запись отменили, пока проверялась папка: окно не застревает на «Запуск…»', async (t) => {
    const { w } = await connected(t);
    w.json.length = 0;
    w.send({ cmd: 'pcRecord', on: true });
    w.send({ cmd: 'pcRecord', on: false });
    await w.until(() => w.json.some((m) => m.type === 'pc' && m.preparing), 3000, 'preparing');
    await w.until(() => w.pc() && !w.pc().preparing, 3000, 'cancelled');
    await sleep(300);
    assert.deepEqual([w.pc().state, w.pc().preparing], ['idle', false]);
  });

  test('телефон не ответил, а потом «стоп» во время подготовки: запись не начинается, телефон остановлен', async (t) => {
    const { phone, w } = await connected(t, {}, { times: { pcStart: 400 } });
    phone.startDelay = 60000;
    w.send({ cmd: 'pcRecord', on: true });
    await w.until(() => /Телефон не ответил/.test(w.pc().message), 3000, 'no answer');
    await waitFor(() => phone.state === 'idle', 1000);
    w.send({ cmd: 'pcRecord', on: true });
    w.send({ cmd: 'pcRecord', on: false }); // пока ещё проверяем папку и диск
    await sleep(300);
    w.send({ cmd: 'pcRecord', on: true });
    await waitFor(() => phone.state === 'starting', 2000, 'starting');
    w.send({ cmd: 'pcRecord', on: false });
    await waitFor(() => phone.state === 'idle', 2000, 'phone stopped');
    await w.until(() => w.pc().state === 'idle', 2000, 'idle');
    assert.deepEqual(actions(phone), [1, 0, 1, 0]);
  });

  test('видео так и не пришло: запись останавливается с объяснением', async (t) => {
    const { phone, w } = await connected(t, {}, { times: { pcNoVideo: 300, pcNeverVideo: 1500 } });
    phone.blind = true;
    await w.record();
    phone.notice('Камера занята другим приложением.');
    const { message, reports, lastSaved } = await w.saved();
    assert.match(message, /^Видео с телефона не приходит — запись остановлена\. Сообщение телефона: «Камера занята другим приложением\.» .*ни одного кадра/);
    assert.deepEqual([lastSaved, reports[0].reason, reports[0].file], [null, 'novideo', '']);
    assert.equal(phone.state, 'idle');
  });

  test('видео перестало приходить посреди записи: предупреждаем один раз, запись продолжается', async (t) => {
    const { phone, w } = await connected(t, {}, { times: { pcNoVideo: 2500 } });
    await w.record();
    await w.until(() => w.pc().stats && w.pc().stats.frames > 10, 5000, 'frames');
    phone.blind = true;
    const warned = () => w.warnings().filter((x) => /Видео с телефона не приходит/.test(x)).length;
    await w.until(warned, 5000, 'warning');
    await sleep(1500);
    assert.equal(warned(), 1);
    const { frames } = w.pc().stats;
    phone.blind = false;
    await w.until(() => w.pc().stats.frames > frames, 3000, 'frames again');
    const { lastSaved, message } = await w.stop();
    assert.match(message, /^Часть видео с телефона не пришла: пропущено \d+ с\./);
    const f = await look(lastSaved.file);
    assert.equal(f.frames, phone.captured.length);
    assert.ok(Math.abs(f.video - f.audio) < 0.2, `видео ${f.video} с, звук ${f.audio} с`);
  });

  test('сведения о телефоне и увеличение', async (t) => {
    const phone = await new FakePhone({ stream: h264 }).listen();
    phone.info = { app: '0.8', battery: 81, charging: false, zoom: 100, zoomMin: 60, zoomMax: 800 };
    const srv = await startServer();
    t.after(async () => { phone.close(); await srv.stop(); });
    const w = await srv.window();
    await w.connect(phone);
    await w.until(() => w.last('phoneInfo'), 2000, 'phone info');
    assert.deepEqual(w.last('phoneInfo'), { ...phone.info, type: 'phoneInfo' });
    const later = await srv.window();
    await later.until(() => later.last('phoneInfo'), 2000, 'info for a new window');
    for (const value of [250, 99999, 1, 'x', null]) w.send({ cmd: 'zoom', value });
    const zooms = () => phone.commands.filter((c) => c.type === MSG.ZOOM).map((c) => c.value);
    await waitFor(() => zooms().length >= 4, 2000, 'zoom commands');
    assert.deepEqual(zooms(), [250, 800, 60, 60]);

    phone.info = null; // приложение постарше: ни сведений, ни увеличения
    phone.cut();
    await w.until(() => !('battery' in w.last('phoneInfo')), 2000, 'info forgotten');
    await w.until(() => w.last('state').state === 'connected', 3000, 'connected again');
    w.send({ cmd: 'zoom', value: 300 });
    await sleep(200);
    assert.equal(zooms().length, 4, 'команда, которой телефон не знает, не отправляется');
  });

  test('папку записей можно выбрать в окне Windows; негодную не принимаем', async (t) => {
    const dirs = tempDir();
    const chosen = path.join(dirs.root, 'Мои записи');
    const { srv, w } = await connected(t, {}, { dirs, env: { VSD_TEST_PICK: chosen } });
    w.send({ cmd: 'pickRecordDir' });
    await w.until(() => w.pc().dir === chosen, 3000, 'chosen folder');
    assert.ok(fs.existsSync(chosen));
    assert.deepEqual(fs.readdirSync(chosen), [], 'пробный файл убран');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dirs.data, 'config.json'), 'utf8')).recordDir, chosen);

    const file = path.join(dirs.root, 'файл.txt');
    fs.writeFileSync(file, '');
    w.send({ cmd: 'setRecordDir', dir: file });
    await w.until(() => w.warnings().some((x) => /Нельзя использовать папку «.*файл\.txt»: по этому адресу не папка/.test(x)), 3000, 'refusal');
    assert.equal(w.pc().dir, chosen);
    await w.record();
    await sleep(300);
    const { lastSaved } = await w.stop();
    assert.equal(path.dirname(lastSaved.file), chosen);
    assert.ok((await srv.ping()).recording === 'idle');
  });

  test('пока идёт запись, компьютер просят не засыпать; если не вышло — запись не страдает', async (t) => {
    // Вместо программы запуска — node: параметр --keep-awake ему незнаком, он сразу завершится с кодом 9.
    const { srv, w } = await connected(t, {}, { env: { VSD_KEEP_AWAKE: '', VSD_LAUNCHER: process.execPath } });
    await w.record();
    await waitFor(() => /keep awake helper ended by itself, code 9/.test(srv.log()), 3000, 'helper');
    const { lastSaved } = await w.stop();
    assert.ok((await look(lastSaved.file)).frames > 0);
  });
});
