'use strict';
// Панель «Надписи» (public/overlay.js) без браузера: небольшая подделка страницы и ручные часы.
// Проверяется, как правки уходят на телефон, что панель делает с настройками, которые он присылает,
// и какой длины получается бегущая строка для готового видео.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CODE = fs.readFileSync(path.join(__dirname, '..', 'public', 'overlay.js'), 'utf8');

/** Элемент страницы: дети, свойства, события. Ползунок, как в браузере, не выходит за свои пределы и шаг. */
class El {
  constructor(tag, page) {
    Object.assign(this, { tag, page, kids: [], on: {}, dataset: {}, style: {}, hidden: false, disabled: false, raw: '' });
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  append(...kids) { this.kids.push(...kids); }
  replaceChildren(...kids) { this.kids = kids; }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  removeAttribute(k) { delete this[k]; }
  addEventListener(type, fn) { (this.on[type] ??= []).push(fn); }
  contains(e) { return e === this || this.kids.some((k) => k instanceof El && k.contains(e)); }
  get textContent() { return this.kids.map((k) => (k instanceof El ? k.textContent : k)).join(''); }
  set textContent(t) { this.kids = [t]; }
  get value() { return this.raw; }
  set value(v) {
    if (this.type !== 'range') { this.raw = String(v); return; }
    const [lo, hi, step] = [this.min, this.max, this.step].map(Number);
    this.raw = String(Number(Math.min(hi, lo + Math.round((Math.max(lo, Number(v)) - lo) / step) * step).toFixed(6)));
  }
  /** Событие: сначала его видит документ, потом сам элемент. */
  fire(type) {
    for (const fn of [...(this.page.on[type] || []), ...(this.on[type] || [])]) fn({ type, target: this, currentTarget: this });
    if (this['on' + type]) this['on' + type]();
  }
  /** Первый вложенный элемент, для которого ok. */
  find(ok) {
    for (const k of this.kids) {
      const found = k instanceof El && (ok(k) ? k : k.find(ok));
      if (found) return found;
    }
    return null;
  }
}

/** Холст, на котором каждая буква шириной 0,6 размера шрифта. */
class Canvas {
  getContext() {
    this.g ??= { font: '', fillText() {}, strokeText() {}, measureText: (s) => ({ width: s.length * 0.6 * parseFloat(/([\d.]+)px/.exec(this.g.font)[1]) }) };
    return this.g;
  }
  toDataURL() { return 'data:image/png;base64,AAAA'; }
}

const STYLE = { font: 'asset:Montserrat', weight: 600, size: 5, spacing: 0, italic: false, caps: false, color: '#FFFFFFFF',
  outline: false, outlineWidth: 8, outlineColor: '#FF000000', shadow: false, plate: false, plateColor: '#80000000' };
const FONTS = [
  { id: 'asset:Montserrat', name: 'Montserrat', note: 'обычный', min: 100, max: 900, variable: true, weights: true },
  { id: 'asset:Lobster', name: 'Lobster', note: 'рукописный', min: 400, max: 400, variable: false, weights: false },
];

/** Открытая панель, «телефон» с настройками settings и ручные часы. */
function openPanel(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1e12 });
  const doc = new El('document');
  const ids = {};
  const make = (tag) => (tag === 'canvas' ? new Canvas() : new El(tag, doc));
  Object.assign(doc, { activeElement: null, body: make('body'), createElement: make, fonts: { add() {}, load: async () => [] },
    getElementById: (id) => (ids[id] ??= make('div')) });
  const p = {
    doc, sent: [], posted: [],
    settings: {
      caption: { enabled: true, text: 'Мой канал', anchor: 'BOTTOM_RIGHT', opacity: 1, style: { ...STYLE } },
      logo: { enabled: false, size: 15, anchor: 'TOP_LEFT', opacity: 1, whiteToAlpha: false },
      ticker: { enabled: true, text: 'сайт и почта', speed: 2, mode: 0, passes: 1, startSec: 0, everyMin: 5, band: true, bandColor: '#B3000000', top: false, style: { ...STYLE } },
      margin: 3,
    },
    fonts: FONTS,
    tick: (ms) => t.mock.timers.tick(ms),
    /** Телефон прислал свои настройки (в ответ на правку или потому, что их поменяли на нём). */
    phone({ live = true, locked = false } = {}) {
      p.panel.onState({ supported: true, live, logoRev: 0, font: null,
        state: JSON.parse(JSON.stringify({ settings: p.settings, fonts: p.fonts, logo: { has: false }, customFont: null, visible: true, locked })) });
    },
    section: (title) => ids.ovBody.find((e) => e.tag === 'section' && e.find((k) => k.tag === 'h3').textContent === title),
    /** Поле с подписью label (у ползунков в подписи ещё и значение: «Размер букв: 5.0 % кадра»). */
    label: (title, label) => p.section(title).find((e) => e.tag === 'label' && e.textContent.split(':')[0] === label),
    field: (title, label, tag = 'input') => p.label(title, label).find((e) => e.tag === tag),
    button: (text) => ids.ovBody.find((e) => e.tag === 'button' && e.textContent.startsWith(text)),
    settingsSent: () => p.sent.filter((m) => m.cmd === 'overlaySet').map((m) => m.settings),
  };
  const context = vm.createContext({
    document: doc, st: { link: 'connected', status: {} }, setTimeout, clearTimeout, Date, FontFace: class {}, Blob,
    send: (m) => p.sent.push(JSON.parse(JSON.stringify(m))), showToast() {}, fmt: String, storageGet: (k, def) => def, storageSet() {},
    requestAnimationFrame() {}, draw() {},
    fetch: async (url, options) => { p.posted.push(JSON.parse(options.body)); return { ok: true }; },
  });
  vm.runInContext(CODE + '\nglobalThis.panel = overlayPanel;', context);
  p.panel = context.panel;
  p.phone();
  ids.btnOverlay.onclick();
  return p;
}

const move = (input, value) => { input.value = value; input.fire('input'); };

test('пока ползунок двигают, настройки всё время уходят на телефон, последняя — обязательно', (t) => {
  const p = openPanel(t);
  const size = p.field('Подпись', 'Размер букв');
  size.fire('pointerdown');
  for (let v = 5.5; v <= 15; v += 0.5) { move(size, v); p.tick(50); }
  const during = p.settingsSent().length;
  assert.ok(during >= 5 && during <= 8, `за секунду отправлено ${during}`);
  size.fire('pointerup');
  p.tick(1000);
  assert.equal(p.settingsSent().at(-1).caption.style.size, 15);
});

test('правки с двух сторон сразу: ни одна не теряется, а не принятая телефоном не остаётся на экране', (t) => {
  const p = openPanel(t);
  const size = p.field('Подпись', 'Размер букв');
  const margin = p.field('Общее', 'Отступ от краёв кадра');
  move(size, 7);
  p.tick(200);
  // На телефоне тем временем поменяли отступ, а новый размер букв он ещё не получил.
  p.settings.margin = 5;
  p.phone();
  assert.equal(margin.value, '5');
  assert.equal(size.value, '7', 'свою правку присланное не отменяет');
  move(p.field('Подпись', 'Непрозрачность'), 50);
  p.tick(200);
  const last = p.settingsSent().at(-1);
  assert.deepEqual([last.margin, last.caption.style.size, last.caption.opacity], [5, 7, 0.5]);
  // Телефон ответил, но размер оставил прежним: когда правки закончились, показываем то, что в нём на самом деле.
  p.settings.caption.opacity = 0.5;
  p.phone();
  p.tick(1000);
  assert.equal(size.value, '7');
  p.tick(1000);
  assert.equal(size.value, '5');
  assert.equal(p.settingsSent().length, 2);
});

test('медленная связь: запоздалые ответы на прежние правки не возвращают старое значение', (t) => {
  const p = openPanel(t);
  const size = p.field('Подпись', 'Размер букв');
  for (const v of [6, 7]) { move(size, v); p.tick(200); }
  assert.equal(p.settingsSent().length, 2);
  p.tick(3000);
  p.settings.caption.style.size = 6; // ответ на первую правку
  p.phone();
  assert.equal(size.value, '7');
  p.tick(500);
  assert.equal(size.value, '7');
  p.settings.caption.style.size = 7;
  p.phone();
  assert.equal(size.value, '7');
  // Все ответы получены: теперь изменение на телефоне видно сразу.
  p.settings.caption.style.size = 9;
  p.phone();
  assert.equal(size.value, '9');
});

test('началась запись или пропала связь: неотправленная правка отменяется, видны настройки телефона', (t) => {
  const p = openPanel(t);
  const size = p.field('Подпись', 'Размер букв');
  for (const now of [{ locked: true }, { live: false }]) {
    size.fire('pointerdown');
    move(size, 9);
    p.phone(now);
    assert.equal(size.value, '5');
    size.fire('pointerup');
    p.tick(5000);
    assert.equal(p.settingsSent().length, 0);
    p.phone();
  }
});

test('ползунок следует за телефоном, если его не держат, даже когда он в фокусе', (t) => {
  const p = openPanel(t);
  const size = p.field('Подпись', 'Размер букв');
  p.doc.activeElement = size; // после перетаскивания фокус остаётся на ползунке
  p.settings.caption.style.size = 6;
  p.phone();
  assert.equal(size.value, '6');
  size.fire('pointerdown');
  p.settings.caption.style.size = 8;
  p.phone();
  assert.equal(size.value, '6', 'из-под руки ползунок не выдёргивается');
  size.fire('pointerup');
  assert.equal(size.value, '8');
});

test('текст, который сейчас пишут, присланное телефоном не меняет; потом показывается текст из телефона', (t) => {
  const p = openPanel(t);
  const text = p.field('Подпись', 'Текст подписи', 'textarea');
  p.doc.activeElement = text;
  p.settings.caption.text = 'С телефона';
  p.phone();
  assert.equal(text.value, 'Мой канал');
  p.doc.activeElement = null;
  text.fire('blur');
  assert.equal(text.value, 'С телефона');
  // Началась запись: телефон правки не принимает, и поле показывает то, что в нём есть.
  p.doc.activeElement = text;
  move(text, 'Не успел');
  p.phone({ locked: true });
  assert.equal(text.value, 'С телефона');
});

test('насыщенность: ползунок — только целые сотни в пределах шрифта', (t) => {
  const p = openPanel(t);
  const own = { id: 'custom', name: 'Свой', note: 'свой шрифт', variable: true, weights: true };
  for (const [min, max, lo, hi] of [[1, 1000, 100, 900], [250, 900, 300, 900], [300, 850, 300, 800]]) {
    p.settings.caption.style.font = 'asset:Montserrat';
    p.settings.caption.style.weight = 100;
    p.fonts = [...FONTS, { ...own, min, max }];
    p.phone();
    p.button('Montserrat').fire('click');
    p.button('Свой').fire('click');
    const weight = p.field('Подпись', 'Насыщенность');
    assert.deepEqual([Number(weight.min), Number(weight.max)], [lo, hi]);
    p.tick(200);
    const { style } = p.settingsSent().at(-1).caption;
    assert.deepEqual([style.font, style.weight], ['custom', lo]);
    p.tick(10000);
  }
  // Целых сотен меньше двух — выбирать не из чего, остаётся «Жирный».
  p.settings.caption.style.font = 'custom';
  p.fonts = [...FONTS, { ...own, min: 320, max: 480 }];
  p.phone();
  assert.deepEqual([p.label('Подпись', 'Насыщенность').hidden, p.label('Подпись', 'Жирный').hidden], [true, false]);
});

test('бегущая строка для видео: длинный текст не обрезается, а уменьшается вместе со скоростью и отступами', async (t) => {
  const p = openPanel(t);
  const run = async (size, chars) => {
    p.settings.ticker.style.size = size;
    p.settings.ticker.text = 'щ'.repeat(chars);
    p.phone();
    p.panel.onTicker({ state: 'idle', file: { file: 'C:\\Видео.mp4', name: 'Видео.mp4', duration: 60, width: 1080, height: 1920 }, recent: [] });
    p.button('Добавить бегущую строку').fire('click');
    while (!p.posted.length) await new Promise((r) => setImmediate(r));
    return p.posted.pop().layout;
  };
  // Помещается: 100 букв по 0,6 × 54 точки и поля по 2 точки; скорость — 4 размера букв в секунду.
  const short = await run(5, 100);
  assert.deepEqual([short.stripW, short.speed], [3244, 216]);
  // 300 букв по 0,6 × 162 — это 29160 точек, а можно 15 × 1080 = 16200: буквы становятся 89 точек вместо 162.
  const long = await run(15, 300);
  assert.deepEqual([long.stripW, long.speed], [16024, 356]);
  assert.equal(long.spacing - long.stripW, 356, 'промежуток между копиями — тоже от уменьшенных букв');
  assert.equal(long.textTop - long.bandTop, Math.round(0.22 * 89));
});

test('список недавних видео перерисовывается, только когда изменился', (t) => {
  const p = openPanel(t);
  const recent = [{ file: 'C:\\1.mp4', name: '1.mp4' }];
  p.panel.onTicker({ state: 'idle', recent });
  const first = p.button('1.mp4');
  p.panel.onTicker({ state: 'idle', recent: [...recent] });
  p.phone();
  assert.equal(p.button('1.mp4'), first, 'кнопка та же: щелчок по ней не пропадёт');
  p.panel.onTicker({ state: 'idle', recent: [{ file: 'C:\\2.mp4', name: '2.mp4' }, ...recent] });
  assert.ok(p.button('2.mp4'));
});
