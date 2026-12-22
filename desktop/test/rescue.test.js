'use strict';
// Запись не пропадает: программу выключили посреди записи, закрыли во время сохранения, в ней случилась
// ошибка, на диске кончается место.
// Запуск: node --test test/rescue.test.js   (нужен FFmpeg в PATH)

const { before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ff, hasEncoder, FakePhone, startServer, tempDir, testStream, waitFor, look, decodeErrors,
} = require('./fake-phone');

const skip = ff.ok && hasEncoder('libx264') ? false : 'нужен FFmpeg с libx264';
let h264;
before(async () => { if (!skip) h264 = await testStream(); });

const quit = (srv) => fetch(`${srv.origin}/api/quit`, { method: 'POST', headers: { 'X-VSD-Window': '1' } });
const files = (srv) => fs.readdirSync(srv.dirs.video).sort();
const PHONE_COLOURS = 'pc bt470bg smpte170m bt470bg';

/** Идёт запись, в ней уже seconds секунд. */
async function recording(t, seconds, options) {
  const phone = await new FakePhone({ stream: h264, kind: 'new' }).listen();
  const srv = await startServer(options);
  t.after(async () => { phone.close(); await srv.stop(); });
  const w = await srv.window();
  await w.connect(phone);
  await w.record();
  phone.skip(seconds * 1000);
  await w.until(() => w.pc().stats && w.pc().stats.seconds > seconds, 10000, 'recorded seconds');
  return { phone, srv, w };
}

describe('запись не пропадает', { skip, concurrency: true }, () => {
  test('программу выключили посреди записи: следующий запуск собирает из записанного MP4 и говорит об этом', async (t) => {
    const { srv, phone } = await recording(t, 12);
    const file = await waitFor(() => { // FFmpeg начал писать на диск
      const f = path.join(srv.dirs.video, files(srv)[0]);
      return fs.statSync(f).size > 100_000 && f;
    }, 5000, 'data on disk');
    assert.match(file, /\.recording\.mkv$/);
    await srv.stop({ keep: true }); // как «Снять задачу»: сервер ничего не успевает сделать
    assert.deepEqual(files(srv), [path.basename(file)]);
    const onDisk = path.join(srv.dirs.root, 'copy.mkv');
    fs.copyFileSync(file, onDisk);
    phone.close();

    const next = await startServer({ dirs: srv.dirs });
    t.after(() => next.stop());
    const w = await next.window();
    const pc = await w.until(() => (w.pc().reports.length ? w.pc() : null), 15000, 'recovered');
    const [report] = pc.reports;
    assert.equal(report.reason, 'recovered');
    assert.match(report.text, /Прошлая запись прервалась.*сохранено: «VSD_.*\.mp4» \(\d+ с\)\.$/);
    assert.equal(report.file, file.replace('.recording.mkv', '.mp4'));
    assert.deepEqual(files(next), [path.basename(report.file)], 'временных файлов не осталось');
    const [f, was] = await Promise.all([look(report.file), look(onDisk)]);
    assert.ok(f.frames > 90);
    assert.deepEqual([f.frames, f.rotation, f.colours], [was.frames, 270, PHONE_COLOURS]);
    assert.equal(await decodeErrors(report.file), '');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(next.dirs.data, 'recording.json'), 'utf8')), []);
  });

  test('программу закрывают во время записи: она дописывает файл и только потом завершается', async (t) => {
    const { srv, phone } = await recording(t, 5);
    phone.bytesPerSec = 150_000;
    phone.skip(3000); // и ещё 3 секунды телефон не успел передать
    assert.equal((await quit(srv)).status, 200);
    assert.ok(['recording', 'saving'].includes((await srv.ping()).recording));
    assert.equal(await srv.exited, 0);
    assert.equal(files(srv).length, 1, files(srv).join());
    const f = await look(path.join(srv.dirs.video, files(srv)[0]));
    assert.equal(f.frames, phone.captured.length);
    const [report] = JSON.parse(fs.readFileSync(path.join(srv.dirs.data, 'reports.json'), 'utf8'));
    assert.equal(report.reason, 'quit');
  });

  test('программу закрывают, пока собирается MP4: он не остаётся недописанным', async (t) => {
    const { srv, w } = await recording(t, 5);
    w.send({ cmd: 'pcRecord', on: false });
    await w.until(() => w.pc().state === 'saving', 3000, 'saving');
    await quit(srv);
    assert.equal(await srv.exited, 0);
    assert.match(files(srv).join(), /^VSD_[\d_-]+\.mp4$/);
    assert.equal(await decodeErrors(path.join(srv.dirs.video, files(srv)[0])), '');
  });

  test('непредвиденная ошибка в программе: запись сохранена, сообщение ждёт следующего запуска', async (t) => {
    const dirs = tempDir();
    const trigger = path.join(dirs.root, 'crash');
    const helper = path.join(dirs.root, 'crash.js');
    fs.writeFileSync(helper, `setInterval(() => { if (require('fs').existsSync(${JSON.stringify(trigger)})) throw new Error('проверка'); }, 50).unref();`);
    const { srv } = await recording(t, 4, { dirs, node: ['-r', helper] });
    fs.writeFileSync(trigger, '');
    assert.equal(await srv.exited, 1);
    assert.match(files(srv).join(), /^VSD_[\d_-]+\.mp4$/);
    const [report] = JSON.parse(fs.readFileSync(path.join(dirs.data, 'reports.json'), 'utf8'));
    assert.equal(report.reason, 'crash');
    assert.equal(path.basename(report.file), files(srv)[0]);
  });

  test('место на диске кончается: предупреждение, потом остановка и сохранение', async (t) => {
    const dirs = tempDir();
    const free = path.join(dirs.root, 'free');
    fs.writeFileSync(free, '50e9');
    const { srv, w } = await recording(t, 2, { dirs, env: { VSD_TEST_FREE: free }, times: { disk: 100 } });
    await w.until(() => w.pc().disk && w.pc().disk.minutes > 100, 3000, 'free space');
    assert.deepEqual(w.warnings().filter((x) => /диск/.test(x)), []);
    fs.writeFileSync(free, String(300e6 + 2 * 5.5 * 76e6)); // на 5 минут: столько же места нужно ещё и для MP4
    await w.until(() => w.warnings().some((x) => /На диске осталось мало места: примерно на 5 мин/.test(x)), 4000, 'low space warning');
    fs.writeFileSync(free, '250e6');
    const { lastSaved, message, reports } = await w.saved();
    assert.match(message, /^На диске почти не осталось места — запись остановлена\./);
    assert.equal(reports[0].reason, 'disk');
    assert.match(lastSaved.file, /\.mp4$/);
    assert.equal(w.warnings().filter((x) => /мало места/.test(x)).length, 1, 'предупреждение одно');

    // Новая запись не начинается, пока места нет.
    w.json.length = 0;
    w.send({ cmd: 'pcRecord', on: true });
    await w.until(() => w.warnings().some((x) => /свободно только 250 МБ/.test(x)), 3000, 'refusal');
    assert.ok(!w.json.some((m) => m.state === 'starting'));
    assert.equal(files(srv).length, 1);
  });
});
