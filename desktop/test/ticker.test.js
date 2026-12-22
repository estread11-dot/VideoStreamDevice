'use strict';
// Бегущая строка в готовое видео: расчёт времени, граф фильтров FFmpeg, имена файлов, список недавних видео.
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { timing, filterGraph, pngSize, outputPath, recentVideos, probe, failureText, TickerJob } = require('../lib/ticker');
const { findFfmpeg } = require('../lib/recorder');

const layout = { speed: 100, spacing: 500, stripW: 300, frameW: 1000, textTop: 650, bandTop: 640, bandH: 60, band: true, bandColor: '#112233', bandAlpha: 0.5 };

test('время показа: в начале, в середине, в конце, с секунды', () => {
  // Один проход: (1000 + 300) / 100 = 13 с.
  assert.equal(timing(layout, 1, 60, 'start', 0).t0, 0);
  assert.equal(timing(layout, 1, 60, 'start', 0).show, 13);
  assert.equal(timing(layout, 1, 60, 'middle', 0).t0, (60 - 13) / 2);
  const end = timing(layout, 1, 60, 'end', 0);
  assert.ok(Math.abs(end.end - (60 - 0.3)) < 1e-9, 'ends just before the video end');
  assert.equal(timing(layout, 1, 60, 'at', 25).t0, 25);
  assert.equal(timing(layout, 1, 60, 'at', 500).t0, 59.5, 'not after the end');
  assert.ok(timing(layout, 1, 60, 'middle', 0).fits);
  // Видео короче строки: начинаем с 0 и честно говорим, что не поместится.
  const short = timing(layout, 1, 8, 'middle', 0);
  assert.equal(short.t0, 0);
  assert.equal(short.fits, false);
});

test('несколько проходов: копии идут друг за другом, каждая видна своё время', () => {
  const t = timing(layout, 3, 120, 'start', 0);
  assert.equal(t.show, (1000 + 2 * 500 + 300) / 100);
  assert.deepEqual(t.copies.map((c) => c.shift), [0, 500, 1000]);
  // Копия k въезжает, когда её левый край у правой границы кадра, и уходит, когда правый край у левой.
  t.copies.forEach((c, k) => {
    const xAt = (tt) => 1000 - (tt - t.t0) * 100 + k * 500;
    assert.ok(Math.abs(xAt(c.from) - 1000) < 1e-6);
    assert.ok(Math.abs(xAt(c.to) + 300) < 1e-6);
  });
  assert.equal(t.copies[2].to, t.end);
});

test('граф фильтров FFmpeg: полоса, копии текста, выход [vout]', () => {
  const g = filterGraph(layout, timing(layout, 2, 60, 'at', 10));
  assert.match(g, /drawbox=x=0:y=640:w=iw:h=60:color=0x112233@0\.500:t=fill:enable='between\(t,10\.000,/);
  assert.match(g, /\[1:v\]format=rgba,split=2\[s0\]\[s1\]/);
  assert.match(g, /overlay=x='W-\(t-10\.000\)\*100\.000\+500\.000':y=650/);
  assert.match(g, /\[vout\]$/);
  const noBand = filterGraph({ ...layout, band: false }, timing(layout, 1, 60, 'start', 0));
  assert.ok(!noBand.includes('drawbox'));
  assert.ok(noBand.startsWith('[1:v]format=rgba[s0];[0:v][s0]overlay'));
});

test('размер PNG из заголовка, не-PNG отклоняется', () => {
  const png = Buffer.from('89504E470D0A1A0A0000000D4948445200000280000000200806000000', 'hex');
  assert.deepEqual(pngSize(png), { width: 640, height: 32 });
  assert.equal(pngSize(Buffer.from('GIF89a........................')), null);
  assert.equal(pngSize(Buffer.alloc(3)), null);
});

test('имя результата: рядом с исходным, без перезаписи', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-tk-'));
  try {
    const src = path.join(dir, 'Видео 1.mp4');
    const first = await outputPath(src, '.mp4', os.tmpdir());
    assert.equal(first, path.join(dir, 'Видео 1 (бегущая строка).mp4'));
    fs.writeFileSync(first, '');
    assert.equal(await outputPath(src, '.mp4', os.tmpdir()), path.join(dir, 'Видео 1 (бегущая строка 2).mp4'));
    // Недописанный файл (идёт обработка) тоже занимает имя.
    fs.writeFileSync(path.join(dir, 'Видео 1 (бегущая строка 2).mp4.part'), '');
    assert.equal(await outputPath(src, '.mp4', os.tmpdir()), path.join(dir, 'Видео 1 (бегущая строка 3).mp4'));
    assert.equal(await outputPath(src, '.mkv', os.tmpdir()), path.join(dir, 'Видео 1 (бегущая строка).mkv'));
    assert.equal(fs.readdirSync(dir).length, 2, 'проверка папки не оставляет лишних файлов');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Запретить (или снова разрешить) создавать файлы в папке. */
function protect(dir, on) {
  if (process.platform === 'win32') {
    execFileSync('icacls', on ? [dir, '/deny', '*S-1-1-0:(WD)'] : [dir, '/remove:d', '*S-1-1-0'], { windowsHide: true, stdio: 'ignore' });
  } else {
    fs.chmodSync(dir, on ? 0o555 : 0o755);
  }
}

test('в папку видео записывать нельзя — результат попадает в запасную папку', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-tk-'));
  const locked = path.join(dir, 'Только чтение');
  const spare = path.join(dir, 'Записи', 'новая папка');
  fs.mkdirSync(locked);
  protect(locked, true);
  try {
    assert.equal(await outputPath(path.join(locked, 'Видео.mp4'), '.mp4', spare), path.join(spare, 'Видео (бегущая строка).mp4'));
    assert.deepEqual(fs.readdirSync(spare), []);
    // Некуда совсем — понятное сообщение, а не ошибка FFmpeg.
    await assert.rejects(outputPath(path.join(locked, 'Видео.mp4'), '.mp4', locked), /Некуда сохранить результат/);
  } finally {
    protect(locked, false);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('недавние видео: новые первыми, без повторов и недописанных записей', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-tk-'));
  try {
    const put = (name, age) => {
      const f = path.join(dir, name);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, '');
      fs.utimesSync(f, Date.now() / 1000 - age, Date.now() / 1000 - age);
      return f;
    };
    const rec = path.join(dir, 'записи');
    const a = put('записи/a.mp4', 30);
    const b = put('записи/b.MKV', 10);
    put('записи/VSD_2026-01-01.recording.mkv', 1);
    put('записи/заметки.txt', 1);
    const far = put('другая папка/c.mov', 20);
    const same = process.platform === 'win32' ? a.toUpperCase() : a; // Windows не различает регистр букв в путях
    assert.deepEqual(await recentVideos(rec, [far, same, path.join(dir, 'удалён.mp4'), null], 6), [b, far, same]);
    assert.deepEqual(await recentVideos(rec, [far], 2), [b, far]);
    assert.deepEqual(await recentVideos(path.join(dir, 'нет такой'), [], 6), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('недавние видео: молчащий диск не задерживает остальные, к нему не стучатся повторно', { skip: process.platform !== 'win32' && 'пути Windows' }, async () => {
  const asked = [];
  let wake; // «сетевой диск» Z: ответит, когда его включат
  const disk = {
    readdir: async () => [],
    stat: (f) => {
      asked.push(f);
      return f.startsWith('Z:') ? new Promise((resolve) => { wake = () => resolve({ mtimeMs: 5 }); }) : Promise.resolve({ mtimeMs: 1 });
    },
  };
  let awake = 0;
  const chosen = ['Z:\\видео\\1.mp4', 'Z:\\видео\\2.mp4', 'z:\\видео\\3.mp4', 'C:\\видео\\4.mp4'];
  const t0 = Date.now();
  assert.deepEqual(await recentVideos('C:\\записи', chosen, 6, () => { awake++; }, disk), ['C:\\видео\\4.mp4']);
  assert.ok(Date.now() - t0 >= 900, 'диску дают секунду на ответ');
  assert.deepEqual(asked, ['Z:\\видео\\1.mp4', 'C:\\видео\\4.mp4'], 'молчащий диск спрашивают один раз');
  // Пока он молчит, следующий список не ждёт его совсем.
  asked.length = 0;
  assert.deepEqual(await recentVideos('Z:\\записи', chosen, 6, null, disk), ['C:\\видео\\4.mp4']);
  assert.deepEqual(asked, ['C:\\видео\\4.mp4']);
  // Диск ответил — об этом сообщают, и он снова участвует.
  assert.equal(awake, 0);
  const again = wake;
  again();
  await new Promise((r) => setImmediate(r));
  assert.equal(awake, 1);
  const list = recentVideos('C:\\записи', [chosen[0]], 6, null, disk);
  while (wake === again) await new Promise((r) => setImmediate(r));
  wake();
  assert.deepEqual(await list, [chosen[0]]);
});

/** Задание для настоящего FFmpeg: видео 321×241 (1 с, без прореживания цвета) в отдельной папке. */
async function withJob(t, options, check) {
  const ff = await findFfmpeg();
  if (!ff.ok) return t.skip('FFmpeg не найден');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-tk-'));
  const make = (...args) => execFileSync(ff.path, ['-hide_banner', '-loglevel', 'error', ...args], { windowsHide: true });
  try {
    const src = path.join(dir, 'Видео.mkv');
    const pngFile = path.join(dir, 'Строка.png');
    make('-f', 'lavfi', '-i', 'testsrc=s=321x241:r=10', '-t', '1', '-c:v', 'ffv1', '-pix_fmt', 'yuv444p', src);
    make('-f', 'lavfi', '-i', 'color=c=red:s=60x10', '-frames:v', '1', pngFile);
    const logged = [];
    const job = new TickerJob({
      ff, info: await probe(ff.path, src), pngFile, passes: 1, when: 'start', at: 0, fallbackDir: dir, log: (what) => logged.push(what),
      layout: { textTop: 200, bandTop: 190, bandH: 30, band: true, bandColor: '#000000', bandAlpha: 0.7, speed: 160, spacing: 200, stripW: 60, frameW: 321 },
      ...options,
    });
    const end = new Promise((resolve) => { for (const e of ['done', 'error', 'cancelled']) job.on(e, (x) => resolve([e, x])); });
    await check({ job, end, logged, files: () => fs.readdirSync(dir).sort(), ff });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('видео с нечётным размером кадра обрабатывается', (t) => withJob(t, {}, async ({ job, end, ff }) => {
  await job.start();
  const [what, out] = await end;
  assert.equal(what, 'done', out);
  const { width, height } = await probe(ff.path, out);
  assert.deepEqual([width, height], [320, 240]);
}));

test('отмена раньше, чем запустился FFmpeg: он и не запускается', (t) => withJob(t, {}, async ({ job, end, logged, files }) => {
  const started = job.start();
  job.cancel();
  await started;
  assert.deepEqual(await end, ['cancelled', undefined]);
  assert.deepEqual(logged, []);
  assert.deepEqual(files(), ['Видео.mkv', 'Строка.png']);
}));

test('готовый файл на миг занят (антивирус, облако): видео всё равно сохраняется', (t) => withJob(t, {}, async ({ job, end, files }) => {
  await job.start();
  // Вместо антивируса мешает папка с таким же именем: первая попытка назвать файл не удаётся.
  fs.mkdirSync(job.output);
  const { rename } = fs.promises;
  t.mock.method(fs.promises, 'rename', (...args) => rename(...args).catch((e) => { fs.rmSync(job.output, { recursive: true, force: true }); throw e; }));
  assert.deepEqual(await end, ['done', job.output]);
  assert.ok(fs.statSync(job.output).isFile());
  assert.deepEqual(files(), ['Видео (бегущая строка).mkv', 'Видео.mkv', 'Строка.png']);
}));

test('отмена, пока готовый файл занят: больше не ждём, лишнего не остаётся', (t) => withJob(t, {}, async ({ job, end, files }) => {
  await job.start();
  fs.mkdirSync(job.output);
  const { rename } = fs.promises;
  t.mock.method(fs.promises, 'rename', (...args) => rename(...args).catch((e) => { job.cancel(); throw e; }));
  assert.deepEqual(await end, ['cancelled', undefined]);
  for (let i = 0; i < 100 && files().includes('Видео (бегущая строка).mkv.part'); i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(files(), ['Видео (бегущая строка).mkv', 'Видео.mkv', 'Строка.png']);
}));

test('ошибка FFmpeg — понятными словами', () => {
  assert.match(failureText('av_interleaved_write_frame(): No space left on device\nConversion failed!\n', 1, 'D:\\Видео'), /не хватает места.*«D:\\Видео»/i);
  assert.equal(failureText('первая строка\r\nInvalid data\r\n', 1, 'D:\\'), 'FFmpeg не смог обработать видео: Invalid data');
  assert.equal(failureText('', 3, 'D:\\'), 'FFmpeg не смог обработать видео: код 3');
});

test('FFmpeg не ответил: понятная ошибка, и неудачный ответ не запоминается', async (t) => {
  // Вместо FFmpeg — программа, которая не знает его параметров.
  await withJob(t, { ff: { path: process.execPath } }, async ({ job, logged }) => {
    await assert.rejects(job.start(), /FFmpeg не ответил/);
    await assert.rejects(job.start(), /FFmpeg не ответил/);
    assert.deepEqual(logged, []);
  });
});
