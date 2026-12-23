'use strict';
// Сам файл записи (lib/recorder.js): пропал звук, пропуски видео, цвета, нехватка места, сбой FFmpeg,
// восстановление прерванной записи. Данные подаются сразу, без телефона и сервера.
// Запуск: node --test test/recorder.test.js   (нужен FFmpeg в PATH)

const { before, after, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { PcRecorder, findFfmpegAsync, recoverFile, remuxArgs, unfinishedFiles } = require('../lib/recorder');
const {
  ff, hasEncoder, RATE, VIDEO, beep, phoneStream, testStream, tempDir, waitFor, look, decodeErrors, silentSeconds,
} = require('./fake-phone');

const skip = ff.ok && hasEncoder('libx264') ? false : 'нужен FFmpeg с libx264';
const noHevc = hasEncoder('libx265') ? false : 'в этом FFmpeg нет libx265';
const PHONE_COLOURS = 'pc bt470bg smpte170m bt470bg'; // полный диапазон, BT.601 — как отдаёт камера Android

const root = tempDir().root;
after(() => fs.rmSync(root, { recursive: true, force: true }));
const streams = {};
before(async () => {
  if (skip) return;
  const rate25 = ['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25', '-t', '2'];
  [streams.h264, streams.h264b, streams.hevc, streams.hevcb] = await Promise.all([
    testStream('h264'), phoneStream('h264', rate25), noHevc ? null : testStream('hevc'), noHevc ? null : phoneStream('hevc', rate25),
  ]);
});

let folders = 0;
const newDir = () => { const dir = path.join(root, String(++folders)); fs.mkdirSync(dir); return dir; };

/** Запись с готовыми данными: video(0, 5) — видео с 0-й по 5-ю секунду, audio(0, 5) — звук. */
function recorder(options = {}) {
  const rec = new PcRecorder({ ff, dir: newDir(), withAudio: true, mode: 'video', ...options });
  const events = { warning: [], failed: [], file: [], progress: [] };
  for (const name of Object.keys(events)) rec.on(name, (x) => events[name].push(x));
  const T0 = 5_000_000_000; // часы телефона, мкс
  const r = {
    rec, events,
    config(stream, rotation = 90) {
      const hevc = stream.codec === 'hevc' ? VIDEO.HEVC : 0;
      rec.addVideo({ rotation, ptsUs: 0, frameFlags: VIDEO.CONFIG | hevc, width: 640, height: 360, data: stream.config });
    },
    video(stream, from, to, rotation = 90) {
      const hevc = stream.codec === 'hevc' ? VIDEO.HEVC : 0;
      for (let i = Math.round(from * 30); i < Math.round(to * 30); i++) {
        const f = stream.frames[(i - Math.round(from * 30)) % stream.frames.length];
        rec.addVideo({ rotation, ptsUs: T0 + Math.round(i * 1e6 / 30), frameFlags: (f.key ? VIDEO.KEY : 0) | hevc, width: 640, height: 360, data: f.data });
      }
    },
    audio(from, to) {
      const n = RATE / 25;
      for (let c = Math.round(from * 25); c < Math.round(to * 25); c++) {
        const pcm = Buffer.alloc(n * 2);
        for (let i = 0; i < n; i++) pcm.writeInt16LE(beep(c * 0.04 + i / RATE), i * 2);
        rec.addAudio({ rate: RATE, captureUs: T0 + c * 40_000, pcm });
      }
    },
    /** Видео и звук вперемешку, как с телефона. */
    both(stream, from, to) {
      for (let s = from; s < to; s++) { r.audio(s, s + 1); r.video(stream, s, s + 1); }
    },
    onDisk: () => { try { return fs.statSync(rec.tmpPath).size; } catch { return 0; } },
  };
  return r;
}

const videoBytes = (stream, seconds) => {
  let sum = 0;
  for (let i = 0; i < seconds * 30; i++) sum += stream.frames[i % 60].data.length;
  return sum;
};

describe('файл записи', { skip, concurrency: true }, () => {
  test('звук с телефона кончился: файл пишется дальше, вместо звука тишина, предупреждение одно', async () => {
    const r = recorder();
    r.config(streams.h264);
    r.both(streams.h264, 0, 3);
    for (let s = 3; s < 60; s++) r.video(streams.h264, s, s + 1);
    // Раньше FFmpeg в этом месте ждал звук и ничего не записывал, пока запись не остановят.
    await waitFor(() => r.onDisk() > videoBytes(streams.h264, 50), 10000, 'file on disk');
    assert.equal(r.rec.stats().audio, false, 'в окне видно, что звука нет');
    r.audio(60, 62); // микрофон снова заработал
    r.video(streams.h264, 60, 62);
    assert.equal(r.rec.stats().audio, true);
    const res = await r.rec.stop();
    const f = await look(res.file);
    assert.ok(Math.abs(f.video - 62) < 0.1 && Math.abs(f.audio - 62) < 0.1, `видео ${f.video} с, звук ${f.audio} с`);
    assert.ok(Math.abs(await silentSeconds(res.file) - 57) < 0.3);
    assert.equal(r.events.warning.length, 1);
    assert.match(r.events.warning[0], /Звук с телефона перестал приходить/);
    assert.match(res.warning, /без звука 57 с\./);
  });

  test('звука нет с самого начала: дорожка в файле всё равно есть, и опоздавший звук в неё попадает', async () => {
    const late = recorder();
    const never = recorder();
    for (const r of [late, never]) { r.config(streams.h264); r.video(streams.h264, 0, 3); }
    await waitFor(() => late.rec.proc && never.rec.proc, 5000, 'ffmpeg'); // первый звук ждали и не дождались
    assert.equal(late.rec.stats().audio, false);
    late.both(streams.h264, 3, 7);
    assert.equal(late.rec.stats().audio, true);
    never.video(streams.h264, 3, 7);
    const [a, b] = await Promise.all([late.rec.stop(), never.rec.stop()]);
    for (const [res, silence, text] of [[a, 3, /^Звук с телефона пропадал: без звука 3 с\.$/], [b, 7, /^Звук с телефона так и не пришёл — видео сохранено без звука\.$/]]) {
      const f = await look(res.file);
      assert.ok(Math.abs(f.video - 7) < 0.1 && Math.abs(f.audio - 7) < 0.1, `видео ${f.video} с, звук ${f.audio} с`);
      assert.ok(Math.abs(await silentSeconds(res.file) - silence) < 0.1);
      assert.match(res.warning, text);
    }
    for (const r of [late, never]) assert.deepEqual(r.events.warning, ['Звук с телефона не пришёл — запись на компьютер пока идёт без звука.']);
  });

  test('телефон выбрасывал видео, потому что сеть не успевала: время не сдвигается, о пропуске сказано', async () => {
    const r = recorder();
    r.config(streams.h264);
    r.both(streams.h264, 0, 2);
    r.both(streams.h264, 15, 17); // 13 секунд потеряно, связь при этом не прерывалась
    r.both(streams.h264, 19, 20);
    const res = await r.rec.stop();
    const f = await look(res.file);
    assert.ok(Math.abs(f.video - 20) < 0.1 && Math.abs(f.audio - 20) < 0.1, `видео ${f.video} с, звук ${f.audio} с`);
    assert.equal(r.events.warning.length, 1, 'предупреждаем не на каждый пропуск');
    assert.match(r.events.warning[0], /^В видео с телефона пропуск: 13 с\./);
    assert.match(res.warning, /^Часть видео с телефона не пришла: пропущено 15 с\./);
    assert.equal(r.rec.stats().lostSeconds, 15);
  });

  for (const codec of ['h264', 'hevc']) {
    test(`цвета и поворот отмечены в файле (${codec})`, { skip: codec === 'hevc' && noHevc }, async () => {
      const plain = recorder();
      plain.config(streams[codec]);
      plain.both(streams[codec], 0, 2);
      const changed = recorder(); // параметры кодека поменялись посреди записи — остаются внутри видео
      changed.config(streams[codec]);
      changed.both(streams[codec], 0, 2);
      changed.config(streams[`${codec}b`]);
      changed.both(streams[`${codec}b`], 2, 4);
      const files = (await Promise.all([plain.rec.stop(), changed.rec.stop()])).map((x) => x.file);
      const [a, b] = await Promise.all(files.map(look));
      assert.deepEqual([a.colours, b.colours], [PHONE_COLOURS, PHONE_COLOURS]);
      assert.deepEqual([a.rotation, b.rotation], [270, 270]);
      assert.deepEqual([a.tag, b.tag], codec === 'hevc' ? ['hvc1', 'hev1'] : ['avc1', 'avc1']);
      assert.deepEqual([a.frames, b.frames], [60, 120]);
      for (const file of files) assert.equal(await decodeErrors(file), '');
    });
  }

  test('для MP4 не хватает места: запись остаётся целой в MKV, и об этом сказано', async () => {
    const r = recorder({ freeBytes: async () => 1000 });
    r.config(streams.h264);
    r.both(streams.h264, 0, 2);
    const res = await r.rec.stop();
    assert.ok(res.ok);
    assert.match(path.basename(res.file), /^VSD_[\d_-]+\.mkv$/);
    assert.match(res.warning, /На диске не хватает места.*MKV/);
    const f = await look(res.file);
    assert.deepEqual([f.frames, f.rotation], [60, ff.rotation ? 270 : 0]);
    assert.deepEqual(fs.readdirSync(path.dirname(res.file)), [path.basename(res.file)], 'лишних файлов не осталось');
  });

  test('FFmpeg завершился посреди записи: записанное сохраняется', async () => {
    const r = recorder();
    r.config(streams.h264);
    r.both(streams.h264, 0, 20);
    await waitFor(() => r.onDisk() > videoBytes(streams.h264, 18), 10000, 'file on disk');
    r.rec.proc.kill();
    await waitFor(() => r.events.failed.length, 3000, 'failure');
    const onDisk = path.join(newDir(), 'copy.mkv');
    fs.copyFileSync(r.rec.tmpPath, onDisk);
    assert.match(r.events.failed[0], /Неожиданно завершился FFmpeg/);
    const res = await r.rec.stop();
    assert.ok(res.ok, res.error);
    const [f, was] = await Promise.all([look(res.file), look(onDisk)]);
    assert.equal(f.frames, was.frames, 'в MP4 попало всё, что успело записаться');
    assert.ok(f.frames > 120 && f.audio > 4, JSON.stringify(f));
    assert.match(res.warning, /^Сохранено то, что успело записаться\.$/);
    assert.equal(await decodeErrors(res.file), '');
  });

  test('сборка MP4 сообщает, сколько готово', async () => {
    const r = recorder();
    r.config(streams.h264);
    r.both(streams.h264, 0, 60);
    await r.rec.stop();
    const p = r.events.progress;
    assert.ok(p.length && p.every((x, i) => x > 0 && x <= 1 && (!i || x >= p[i - 1])), JSON.stringify(p));
  });

  test('FFmpeg другой версии не знает наших необязательных параметров: запись всё равно идёт', async () => {
    const r = recorder({ ff: { ...ff, rotation: false, inputQueue: false, longGaps: false } });
    r.config(streams.h264);
    r.both(streams.h264, 0, 4);
    const res = await r.rec.stop();
    assert.ok(res.ok, res.error);
    const f = await look(res.file);
    assert.ok(Math.abs(f.video - 4) < 0.1 && Math.abs(f.audio - 4) < 0.1, `видео ${f.video} с, звук ${f.audio} с`);
    assert.equal(await decodeErrors(res.file), '');
  });

  test('подходят ли параметры, выясняем у самого FFmpeg', async () => {
    const found = await findFfmpegAsync();
    assert.deepEqual(found, ff, 'оба способа поиска отвечают одинаково');
    for (const name of ['rotation', 'inputQueue', 'longGaps']) assert.equal(typeof found[name], 'boolean', name);
    // Программа, которая не FFmpeg: ничего не находим, а не падаем.
    assert.equal((await findFfmpegAsync(process.execPath)).path === process.execPath, false);
  });

  test('новый файл нужен, только если видео стало другим', async () => {
    const r = recorder();
    const like = { rotation: 90, frameFlags: VIDEO.CONFIG, width: 640, height: 360 };
    assert.equal(r.rec.startsNewFile(like), false, 'ещё ничего не записано');
    r.config(streams.h264);
    r.both(streams.h264, 0, 1);
    assert.equal(r.rec.startsNewFile(like), false);
    assert.equal(r.rec.startsNewFile({ ...like, frameFlags: 0, width: 0, height: 0 }), false, 'у обычных кадров размер не важен');
    assert.equal(r.rec.startsNewFile({ ...like, rotation: 0 }), true);
    assert.equal(r.rec.startsNewFile({ ...like, width: 1280, height: 720 }), true);
    assert.equal(r.rec.startsNewFile({ ...like, frameFlags: VIDEO.HEVC }), true);
    await r.rec.stop();
  });

  test('параметры сборки MP4: старый FFmpeg, большая запись, запасные варианты', () => {
    const job = { mkv: 'a.mkv', mp4: 'a.mp4', mode: 'video', codec: 'h264', rotation: 90, rotated: false, keepParams: false };
    const args = (options, j = job) => remuxArgs({ path: 'ffmpeg', rotation: true, ...options.ff }, j, options.variant || 'clean', 'a.mp4.part', options.fast !== false).join(' ');
    assert.match(args({}), /-display_rotation:v:0 270 -i a\.mkv .*h264_metadata=video_full_range_flag=1.* -movflags \+faststart -f mp4 a\.mp4\.part$/);
    assert.match(args({ ff: { rotation: false } }), /-i a\.mkv .*-metadata:s:v:0 rotate=90/);
    assert.ok(!args({ ff: { rotation: false } }).includes('-display_rotation'));
    assert.ok(!args({}, { ...job, rotated: true }).includes('rotation'), 'поворот уже отмечен в MKV');
    assert.ok(!args({ fast: false }).includes('faststart'));
    assert.ok(!args({ variant: 'plain' }).includes('-bsf'));
  });
});

describe('прерванная запись', { skip, concurrency: true }, () => {
  /** Недособранная запись: такой файл остаётся, если программу выключили. */
  async function interrupted(seconds = 3, codec = 'h264') {
    const r = recorder();
    r.config(streams[codec]);
    r.both(streams[codec], 0, seconds);
    await waitFor(() => r.rec.proc, 3000, 'ffmpeg');
    const { rec } = r;
    clearInterval(rec.statsTimer);
    rec.state = 'stopping';
    rec.proc.stdin.end();
    rec.audioSock ? rec.audioSock.end() : await waitFor(() => rec.audioSock, 3000).then((s) => s.end());
    await rec.exited;
    rec.audioServer.close();
    const job = rec.job();
    // Имена этой записи программа считает занятыми, пока она идёт; здесь она «прошлая» — берём другие.
    const dir = newDir();
    const moved = { ...job, mkv: path.join(dir, 'VSD_2026-01-02_03-04-05.recording.mkv'), mp4: path.join(dir, 'VSD_2026-01-02_03-04-05.mp4') };
    fs.renameSync(job.mkv, moved.mkv);
    return { job: moved, dir, names: () => fs.readdirSync(dir).sort() };
  }

  test('собирается в MP4 — и по сохранённым сведениям, и без них', async () => {
    for (const info of [true, false]) {
      const { job, dir, names } = await interrupted();
      assert.deepEqual(await unfinishedFiles(dir), [job.mkv]);
      const res = await recoverFile(ff, info ? job : { mkv: job.mkv });
      assert.equal(res.file, job.mp4);
      assert.equal(res.note, '');
      assert.ok(Math.abs(res.seconds - 3) < 0.2);
      const f = await look(res.file);
      assert.deepEqual([f.frames, f.rotation, f.colours], [90, 270, PHONE_COLOURS]);
      assert.equal(await decodeErrors(res.file), '');
      assert.deepEqual(names(), ['VSD_2026-01-02_03-04-05.mp4']);
    }
  });

  test('рядом уже есть MP4: недописанный заменяется, готовый остаётся, чужой не трогаем', async () => {
    const broken = await interrupted();
    fs.writeFileSync(broken.job.mp4, 'не видео');
    fs.writeFileSync(`${broken.job.mp4}.part`, 'не видео');
    assert.equal((await recoverFile(ff, broken.job)).file, broken.job.mp4);
    assert.deepEqual(broken.names(), ['VSD_2026-01-02_03-04-05.mp4']);

    const done = await interrupted();
    const copy = `${done.job.mkv}.copy`;
    fs.copyFileSync(done.job.mkv, copy);
    await recoverFile(ff, done.job);
    fs.renameSync(copy, done.job.mkv); // MP4 собран, а MKV удалить не успели
    const { mtimeMs } = fs.statSync(done.job.mp4);
    assert.equal(await recoverFile(ff, done.job), null, 'сообщать не о чем');
    assert.deepEqual(done.names(), ['VSD_2026-01-02_03-04-05.mp4']);
    assert.equal(fs.statSync(done.job.mp4).mtimeMs, mtimeMs);

    const other = await interrupted(3);
    const short = await interrupted(1);
    fs.copyFileSync((await recoverFile(ff, short.job)).file, other.job.mp4);
    const res = await recoverFile(ff, other.job);
    assert.match(path.basename(res.file), /^VSD_2026-01-02_03-04-05_1\.mp4$/);
    assert.equal((await look(other.job.mp4)).frames, 30, 'чужой файл цел');
  });

  test('сведения о записи неверны: MP4 всё равно собирается', async () => {
    const { job } = await interrupted();
    const res = await recoverFile(ff, { ...job, codec: 'hevc' });
    assert.equal(res.file, job.mp4);
    assert.equal((await look(res.file)).frames, 90);
  });

  test('файл ещё пишется другой программой или пуст: не мешаем', async () => {
    const { job, names } = await interrupted();
    // По кругу: на загруженном компьютере ролик иначе кончился бы раньше, чем мы заметим, что файл занят.
    const other = spawn(ff.path, ['-v', 'error', '-re', '-stream_loop', '-1', '-i', job.mkv, '-f', 'null', '-'], { windowsHide: true, stdio: 'ignore' });
    await waitFor(() => { try { fs.renameSync(job.mkv, job.mkv); return false; } catch { return true; } }, 20000, 'file in use');
    assert.equal(await recoverFile(ff, job), null);
    assert.deepEqual(names(), ['VSD_2026-01-02_03-04-05.recording.mkv']);
    other.kill();
    await new Promise((resolve) => other.on('close', resolve));
    fs.writeFileSync(job.mkv, '');
    assert.equal(await recoverFile(ff, job), null);
    assert.deepEqual(names(), [], 'пустой файл убран');
  });

  test('в файле почти ничего нет — убираем; большой и непонятный — оставляем человеку', async () => {
    const { job, names } = await interrupted();
    const whole = fs.readFileSync(job.mkv);
    fs.writeFileSync(job.mkv, whole.subarray(0, 60)); // программу выключили в первое мгновение
    assert.equal(await recoverFile(ff, job), null);
    assert.deepEqual(names(), []);
    fs.writeFileSync(job.mkv, Buffer.alloc(300_000, 'не видео'));
    const res = await recoverFile(ff, job);
    assert.match(res.note, /Не удалось собрать MP4/);
    assert.deepEqual(names(), ['VSD_2026-01-02_03-04-05.mkv']);
  });
});
