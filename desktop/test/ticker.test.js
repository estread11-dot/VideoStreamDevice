'use strict';
// Бегущая строка в готовое видео: расчёт времени, граф фильтров FFmpeg, имена файлов.
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { timing, filterGraph, pngSize, outputPath } = require('../lib/ticker');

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

test('имя результата: рядом с исходным, без перезаписи', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-tk-'));
  try {
    const src = path.join(dir, 'Видео 1.mp4');
    const first = outputPath(src, '.mp4', os.tmpdir());
    assert.equal(first, path.join(dir, 'Видео 1 (бегущая строка).mp4'));
    fs.writeFileSync(first, '');
    assert.equal(outputPath(src, '.mp4', os.tmpdir()), path.join(dir, 'Видео 1 (бегущая строка 2).mp4'));
    // Недописанный файл (идёт обработка) тоже занимает имя.
    fs.writeFileSync(path.join(dir, 'Видео 1 (бегущая строка 2).mp4.part'), '');
    assert.equal(outputPath(src, '.mp4', os.tmpdir()), path.join(dir, 'Видео 1 (бегущая строка 3).mp4'));
    assert.equal(outputPath(src, '.mkv', os.tmpdir()), path.join(dir, 'Видео 1 (бегущая строка).mkv'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
