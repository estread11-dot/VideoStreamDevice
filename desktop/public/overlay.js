'use strict';
// Панель «Надписи на видео»: подпись автора, логотип и бегущая строка поверх видео.
// Настройки хранятся в телефоне: панель показывает то, что он прислал, и отправляет ему изменения.
// Как надписи выглядят — видно прямо на картинке с камеры: телефон рисует их сам.
// Внизу панели — «Бегущая строка в готовое видео»: строка добавляется в уже записанный файл (FFmpeg).

const overlayPanel = (() => {
  const panel = document.getElementById('ovPanel');
  const body = document.getElementById('ovBody');
  const btnOpen = document.getElementById('btnOverlay');
  const btnClose = document.getElementById('ovClose');
  const offlineBox = document.getElementById('offlineTicker');
  const btnOffline = document.getElementById('btnTickerOffline');

  const ANCHORS = [
    ['TOP_LEFT', '↖', 'вверху слева'], ['TOP_CENTER', '↑', 'вверху по центру'], ['TOP_RIGHT', '↗', 'вверху справа'],
    ['BOTTOM_LEFT', '↙', 'внизу слева'], ['BOTTOM_CENTER', '↓', 'внизу по центру'], ['BOTTOM_RIGHT', '↘', 'внизу справа'],
  ];
  const PALETTE = ['#FFFFFF', '#000000', '#FFD400', '#FF9800', '#E53935', '#EC407A', '#8E24AA', '#1E88E5', '#00ACC1', '#43A047', '#9E9E9E'];
  const SYSTEM_CSS = {
    'sans-serif': 'Roboto, "Segoe UI", Arial, sans-serif',
    'sans-serif-condensed': '"Roboto Condensed", "Arial Narrow", "Segoe UI", sans-serif',
    serif: '"Noto Serif", Georgia, "Times New Roman", serif',
    monospace: '"Roboto Mono", Consolas, "Courier New", monospace',
  };
  const WEIGHT_NAMES = [[150, 'тонкий'], [250, 'очень светлый'], [350, 'светлый'], [450, 'обычный'], [550, 'средний'],
    [650, 'полужирный'], [750, 'жирный'], [850, 'очень жирный'], [1000, 'сверхжирный']];
  const MAX_FILE = 25 * 1024 * 1024;
  // Бегущая строка — не длиннее стольких коротких сторон кадра. На телефоне то же правило: строка в готовом видео
  // должна выйти такой же, как в записанном сразу с ней.
  const MAX_STRIP = 15;

  const ov = {
    open: false,
    info: { supported: false, live: false, state: null, logoRev: 0, font: null },
    s: null,              // настройки, которые сейчас в панели
    sendTimer: null,
    editingUntil: 0,      // пока пользователь меняет настройки, присланное телефоном не перебивает его правки
    edits: new Map(),     // сами правки: путь настройки -> значение
    unanswered: 0,        // на сколько отправленных правок телефон ещё не ответил
    takeTimer: null,
    dragging: null,       // ползунок, который сейчас держат
    built: false,
    bindings: [],         // { el, update() } — обновить элемент по настройкам
    fontsKey: '',
    faces: new Set(),
    customFamily: null,
    ticker: { file: null, state: 'idle' }, // бегущая строка в готовое видео
  };

  // ---------------- Вспомогательное ----------------

  const getPath = (o, p) => p.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
  const setPath = (o, p, v) => { const ks = p.split('.'); let x = o; for (const k of ks.slice(0, -1)) x = x[k]; x[ks[ks.length - 1]] = v; };
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const weightName = (w) => (WEIGHT_NAMES.find(([lim]) => w <= lim) || WEIGHT_NAMES[WEIGHT_NAMES.length - 1])[1];

  /** Пределы ползунка насыщенности — в целых сотнях: у своего шрифта они бывают любыми (1…1000, 250…900). null — выбирать не из чего. */
  function weightSteps(f) {
    const lo = Math.max(100, Math.ceil(f.min / 100) * 100);
    const hi = Math.floor(Math.min(f.max, 900) / 100) * 100;
    return f.weights && hi > lo ? [lo, hi] : null;
  }

  /** Размер букв, при котором строка не шире limit точек. Текст не обрезаем: в конце обычно телефон или адрес сайта. */
  function fitSize(wanted, limit, widthAt) {
    let size = Math.max(8, wanted);
    for (let i = 0; i < 4; i++) {
      const w = widthAt(size);
      if (w <= limit) break;
      size = Math.max(8, Math.floor(size * limit / w));
    }
    return size;
  }

  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'text') e.textContent = v;
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) e.append(c);
    return e;
  }

  /** "#AARRGGBB" -> { a: 0…255, rgb: "#RRGGBB" } */
  function parseColor(s) {
    const t = String(s || '').replace('#', '');
    if (t.length === 8) return { a: parseInt(t.slice(0, 2), 16), rgb: '#' + t.slice(2).toUpperCase() };
    if (t.length === 6) return { a: 255, rgb: '#' + t.toUpperCase() };
    return { a: 255, rgb: '#FFFFFF' };
  }
  const colorStr = (a, rgb) => '#' + clamp(Math.round(a), 0, 255).toString(16).padStart(2, '0').toUpperCase() + rgb.replace('#', '').toUpperCase();

  function fontById(id) {
    const fonts = (ov.info.state && ov.info.state.fonts) || [];
    return fonts.find((f) => f.id === id) || fonts[0] || { id, name: id, min: 400, max: 400, weights: false };
  }

  /** CSS-семейство шрифта (встроенные шрифты лежат в fonts/, свой — присылает телефон). */
  function familyCss(f) {
    if (f.system) return SYSTEM_CSS[f.system] || 'sans-serif';
    if (f.id === 'custom') return ov.customFamily ? `"${ov.customFamily}", "Segoe UI", sans-serif` : '"Segoe UI", sans-serif';
    return `"VSD ${f.name}", "Segoe UI", sans-serif`;
  }

  function ensureFonts() {
    const st = ov.info.state;
    if (!st) return;
    for (const f of st.fonts || []) {
      if (!f.file || ov.faces.has(f.id)) continue;
      ov.faces.add(f.id);
      const weight = f.variable ? `${f.min} ${f.max}` : '400';
      try {
        document.fonts.add(new FontFace(`VSD ${f.name}`, `url("fonts/${encodeURIComponent(f.file)}")`, { weight, style: 'normal' }));
        if (f.italicFile) document.fonts.add(new FontFace(`VSD ${f.name}`, `url("fonts/${encodeURIComponent(f.italicFile)}")`, { weight, style: 'italic' }));
      } catch { /* шрифт не загрузился — будет запасной */ }
    }
    const cf = ov.info.font;
    const fam = cf && cf.rev ? `VSD Custom ${cf.rev}` : null;
    if (fam && fam !== ov.customFamily) {
      try {
        const cust = fontById('custom');
        const weight = cust.variable ? `${cust.min} ${cust.max}` : '400';
        document.fonts.add(new FontFace(fam, `url("/api/overlay/font?rev=${cf.rev}")`, { weight }));
      } catch { /* */ }
    }
    ov.customFamily = fam;
  }

  function cssFont(style, px) {
    const f = fontById(style.font);
    const w = f.weights ? clamp(style.weight, f.min, f.max) : (style.weight >= 600 ? 700 : 400);
    return `${style.italic ? 'italic ' : ''}${w} ${px}px ${familyCss(f)}`;
  }

  // ---------------- Связь ----------------

  function change(path, value) {
    if (Date.now() > ov.editingUntil && !ov.unanswered) ov.edits.clear(); // прежние правки телефон уже принял
    ov.editingUntil = Date.now() + 1500;
    ov.edits.set(path, value);
    setPath(ov.s, path, value);
    // Не ждём, пока ползунок остановится: картинка с телефона должна меняться, пока его двигают.
    if (!ov.sendTimer) {
      ov.sendTimer = setTimeout(() => {
        ov.sendTimer = null;
        ov.unanswered++;
        send({ cmd: 'overlaySet', settings: ov.s });
      }, 150);
    }
    update();
  }

  /**
   * Взять настройки, присланные телефоном. Пока пользователь меняет их сам, его правки остаются поверх присланного:
   * телефон ещё отвечает на предыдущие. Когда правки закончились и телефон на них ответил, показываем то, что есть
   * в телефоне. А если отправить их нельзя (идёт запись, связь пропала) — показываем это сразу.
   */
  function takePhoneSettings() {
    const { state, live } = ov.info;
    const until = ov.editingUntil + (ov.unanswered > 0 ? 5000 : 0);
    const editing = !!state && live && !state.locked && (Date.now() <= until || !!ov.sendTimer);
    clearTimeout(ov.takeTimer);
    if (!editing) {
      clearTimeout(ov.sendTimer);
      ov.sendTimer = null;
      ov.unanswered = 0;
      ov.edits.clear();
    }
    ov.s = state ? JSON.parse(JSON.stringify(state.settings)) : null;
    for (const [path, value] of ov.edits) setPath(ov.s, path, value);
    if (editing) ov.takeTimer = setTimeout(() => { takePhoneSettings(); update(); }, Math.max(0, until - Date.now()) + 50);
  }

  async function upload(what, file, name) {
    if (file && file.size > MAX_FILE) { showToast('Файл слишком большой (больше 25 МБ).', false, true); return false; }
    const url = what === 'font' ? `/api/overlay/font?name=${encodeURIComponent(name || '')}` : '/api/overlay/logo';
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'X-VSD-Window': '1' }, body: file || new Blob([]) });
      if (!r.ok) {
        const e = await r.json().catch(() => ({}));
        showToast(e.error || `Не получилось отправить на телефон (${r.status}).`, false, true);
        return false;
      }
      return true;
    } catch (e) {
      showToast(`Не получилось отправить на телефон: ${e.message}`, false, true);
      return false;
    }
  }

  // ---------------- Элементы панели ----------------

  function bind(el, fn) { ov.bindings.push({ el, fn }); return el; }
  function showIf(el, cond) { return bind(el, () => { el.hidden = !cond(); }); }

  // Поле, в котором пишут, и ползунок, который держат, присланное телефоном не трогает — пока правки разрешены.
  const typing = (ta) => document.activeElement === ta && !el.fields.disabled;
  const held = (input) => ov.dragging === input && !el.fields.disabled;
  const grab = (e) => { ov.dragging = e.currentTarget; };
  for (const ev of ['pointerup', 'pointercancel']) {
    document.addEventListener(ev, () => { if (ov.dragging) { ov.dragging = null; update(); } }, true);
  }

  function toggleRow(label, path, extra) {
    const input = h('input', { type: 'checkbox', onchange: () => change(path, input.checked) });
    bind(input, () => { input.checked = !!getPath(ov.s, path); });
    return h('label', { class: 'toggle ovToggle' }, input, h('span', { class: 'track' }, h('span', { class: 'thumb' })), label, extra || null);
  }

  function section(title, path, ...content) {
    const box = h('div', { class: 'ovSecBody' }, ...content);
    if (path) showIf(box, () => !!getPath(ov.s, path));
    const head = h('div', { class: 'ovSecHead' }, h('h3', { text: title }), path ? toggleRow('', path) : null);
    return h('section', { class: 'ovSection' }, head, box);
  }

  function textArea(label, path, rows, placeholder) {
    const ta = h('textarea', { rows, maxlength: 300, placeholder, spellcheck: 'false',
      oninput: () => change(path, ta.value), onblur: () => update() });
    bind(ta, () => { if (!typing(ta)) ta.value = getPath(ov.s, path) || ''; });
    return h('label', { class: 'ovField' }, h('span', { text: label }), ta);
  }

  /** Ползунок. k — множитель между настройкой и ползунком (непрозрачность 0…1 показывается в процентах). */
  function range(label, path, min, max, step, fmt, k = 1) {
    const out = h('b');
    const input = h('input', { type: 'range', min, max, step, onpointerdown: grab,
      oninput: () => { change(path, Number(input.value) / k); } });
    bind(input, () => {
      const v = Number(getPath(ov.s, path)) * k;
      if (!held(input)) input.value = String(v);
      out.textContent = fmt(Number(input.value));
    });
    return h('label', { class: 'ovField' }, h('span', {}, label + ': ', out), input);
  }

  function segmented(label, path, options) {
    const btns = options.map(([value, text]) => {
      const b = h('button', { type: 'button', role: 'radio', text, onclick: () => change(path, value) });
      bind(b, () => b.setAttribute('aria-checked', String(getPath(ov.s, path) === value)));
      return b;
    });
    return h('div', { class: 'ovField' }, label ? h('span', { text: label }) : null,
      h('div', { class: 'segmented small ovSeg', role: 'radiogroup', 'aria-label': label || '' }, btns));
  }

  function anchors(path) {
    const grid = h('div', { class: 'ovAnchors', role: 'radiogroup', 'aria-label': 'Где на кадре' },
      ANCHORS.map(([id, sym, title]) => {
        const b = h('button', { type: 'button', role: 'radio', title, 'aria-label': title, text: sym, onclick: () => change(path, id) });
        bind(b, () => b.setAttribute('aria-checked', String(getPath(ov.s, path) === id)));
        return b;
      }));
    return h('div', { class: 'ovField' }, h('span', { text: 'Где на кадре' }), grid);
  }

  /** Цвет: готовые образцы и свой цвет. keepAlpha — менять только цвет, прозрачность оставить. */
  function colorPick(label, path, keepAlpha) {
    const custom = h('input', { type: 'color', title: 'Свой цвет',
      oninput: () => {
        const c = parseColor(getPath(ov.s, path));
        change(path, colorStr(keepAlpha ? c.a : 255, custom.value));
      } });
    const sw = PALETTE.map((rgb) => {
      const b = h('button', { type: 'button', class: 'ovSwatch', title: rgb, 'aria-label': rgb, style: `background:${rgb}`,
        onclick: () => {
          const c = parseColor(getPath(ov.s, path));
          change(path, colorStr(keepAlpha ? c.a : 255, rgb));
        } });
      bind(b, () => b.setAttribute('aria-pressed', String(parseColor(getPath(ov.s, path)).rgb === rgb)));
      return b;
    });
    bind(custom, () => { custom.value = parseColor(getPath(ov.s, path)).rgb.toLowerCase(); });
    return h('div', { class: 'ovField' }, h('span', { text: label }), h('div', { class: 'ovSwatches' }, sw, custom));
  }

  function alphaRange(label, path) {
    const out = h('b');
    const input = h('input', { type: 'range', min: 10, max: 100, step: 5, onpointerdown: grab,
      oninput: () => {
        const c = parseColor(getPath(ov.s, path));
        change(path, colorStr(Number(input.value) * 2.55, c.rgb));
      } });
    bind(input, () => {
      const v = Math.round(parseColor(getPath(ov.s, path)).a / 2.55);
      if (!held(input)) input.value = String(v);
      out.textContent = `${input.value} %`;
    });
    return h('label', { class: 'ovField' }, h('span', {}, label + ': ', out), input);
  }

  /** Выбор шрифта: список с названиями, написанными самими шрифтами. */
  function fontPicker(stylePath) {
    const btn = h('button', { type: 'button', class: 'ovFontBtn', 'aria-haspopup': 'listbox' });
    const list = h('div', { class: 'ovFontList', role: 'listbox', hidden: true });
    btn.onclick = () => {
      list.hidden = !list.hidden;
      if (!list.hidden) {
        list.replaceChildren(...((ov.info.state && ov.info.state.fonts) || []).map((f) => {
          const item = h('button', { type: 'button', role: 'option', class: 'ovFontItem',
            'aria-selected': String(getPath(ov.s, stylePath + '.font') === f.id),
            onclick: () => {
              list.hidden = true;
              const [lo, hi] = weightSteps(f) || [f.min, f.max];
              const weight = clamp(getPath(ov.s, stylePath + '.weight'), lo, hi);
              change(stylePath + '.font', f.id);
              change(stylePath + '.weight', weight);
            } },
          h('span', { class: 'ovFontName', style: `font-family:${familyCss(f)};font-weight:${clamp(500, f.min, f.max)}`, text: `${f.name} — Пример` }),
          h('small', { text: f.note }));
          return item;
        }));
      }
    };
    bind(btn, () => {
      const f = fontById(getPath(ov.s, stylePath + '.font'));
      btn.textContent = `${f.name} — ${f.note}`;
      btn.style.fontFamily = familyCss(f);
    });
    document.addEventListener('pointerdown', (e) => { if (!list.hidden && !list.contains(e.target) && e.target !== btn) list.hidden = true; });
    return h('div', { class: 'ovField ovFontPick' }, h('span', { text: 'Шрифт' }), btn, list);
  }

  /** Насыщенность: плавно — у шрифтов с осью насыщенности, иначе «жирный» да/нет. */
  function weightControl(stylePath) {
    const path = stylePath + '.weight';
    const out = h('b');
    const steps = () => weightSteps(fontById(getPath(ov.s, stylePath + '.font')));
    const input = h('input', { type: 'range', min: 100, max: 900, step: 100, onpointerdown: grab,
      oninput: () => change(path, Number(input.value)) });
    bind(input, () => {
      // Сначала пределы шрифта, потом значение — иначе браузер обрежет его по старым пределам.
      const lim = steps();
      if (lim) [input.min, input.max] = lim.map(String);
      if (!held(input)) input.value = String(getPath(ov.s, path));
      const v = Number(input.value);
      out.textContent = `${weightName(v)} (${v})`;
    });
    const smooth = h('label', { class: 'ovField' }, h('span', {}, 'Насыщенность: ', out), input);
    showIf(smooth, () => !!steps());
    const bold = h('input', { type: 'checkbox', onchange: () => change(stylePath + '.weight', bold.checked ? 700 : 400) });
    bind(bold, () => { bold.checked = getPath(ov.s, stylePath + '.weight') >= 600; });
    const boldRow = h('label', { class: 'toggle ovToggle' }, bold, h('span', { class: 'track' }, h('span', { class: 'thumb' })), 'Жирный');
    showIf(boldRow, () => !steps());
    return [smooth, boldRow];
  }

  function styleEditor(p, withPlate) {
    const outlineBox = h('div', { class: 'ovSub' },
      range('Толщина обводки', p + '.outlineWidth', 2, 30, 1, (v) => `${v} %`),
      colorPick('Цвет обводки', p + '.outlineColor', false));
    showIf(outlineBox, () => getPath(ov.s, p + '.outline'));
    const plateBox = withPlate ? h('div', { class: 'ovSub' },
      colorPick('Цвет подложки', p + '.plateColor', true),
      alphaRange('Непрозрачность подложки', p + '.plateColor')) : null;
    if (plateBox) showIf(plateBox, () => getPath(ov.s, p + '.plate'));
    return [
      fontPicker(p),
      ...weightControl(p),
      h('div', { class: 'ovRow' }, toggleRow('Курсив', p + '.italic'), toggleRow('ЗАГЛАВНЫЕ', p + '.caps')),
      range('Размер букв', p + '.size', 1.5, 15, 0.5, (v) => `${v.toLocaleString('ru-RU')} % кадра`),
      range('Разрядка', p + '.spacing', 0, 40, 1, (v) => `${v} %`, 100),
      colorPick('Цвет букв', p + '.color', false),
      toggleRow('Обводка', p + '.outline'), outlineBox,
      toggleRow('Тень', p + '.shadow'),
      withPlate ? toggleRow('Подложка под текстом', p + '.plate') : null, plateBox,
    ];
  }

  // ---------------- Разметка ----------------

  const el = {};

  function build() {
    ov.bindings = [];
    el.status = h('p', { class: 'ovStatus' });
    el.locked = h('p', { class: 'ovWarn', hidden: true, text: 'Идёт запись — надписи можно поменять после её остановки.' });
    el.effect = h('p', { class: 'ovWarn', hidden: true,
      text: 'Камера этого телефона не рисует надписи при записи в телефон. При записи на компьютер и на мониторе они есть.' });

    // Логотип.
    el.logoImg = h('img', { class: 'ovLogoImg', alt: '' });
    el.logoInfo = h('span', { class: 'muted' });
    const logoFile = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/heic,image/heif,image/bmp,image/gif', hidden: true,
      onchange: async () => {
        const f = logoFile.files[0];
        logoFile.value = '';
        if (!f) return;
        if (await upload('logo', f) && !ov.s.logo.enabled) change('logo.enabled', true);
      } });
    el.logoRemove = h('button', { type: 'button', class: 'secondary', text: 'Убрать', onclick: () => upload('logo', null) });

    // Свой шрифт.
    el.fontInfo = h('span', { class: 'muted' });
    const fontFile = h('input', { type: 'file', accept: '.ttf,.otf,font/ttf,font/otf', hidden: true,
      onchange: async () => {
        const f = fontFile.files[0];
        fontFile.value = '';
        if (f) await upload('font', f, f.name);
      } });
    el.fontRemove = h('button', { type: 'button', class: 'secondary', text: 'Удалить', onclick: () => upload('font', null) });

    const fields = h('fieldset', { class: 'ovFields' },
      section('Подпись', 'caption.enabled',
        textArea('Текст подписи', 'caption.text', 2, 'например: Мой канал или @my_channel'),
        ...styleEditor('caption.style', true),
        anchors('caption.anchor'),
        range('Непрозрачность', 'caption.opacity', 10, 100, 5, (v) => `${v} %`, 100)),
      section('Логотип', 'logo.enabled',
        h('div', { class: 'ovLogoRow' }, el.logoImg,
          h('div', { class: 'ovLogoBtns' },
            h('button', { type: 'button', text: 'Выбрать картинку…', onclick: () => logoFile.click() }), el.logoRemove, logoFile)),
        el.logoInfo,
        h('p', { class: 'muted ovNote', text: 'Лучше всего — PNG с прозрачным фоном. Подойдут и JPEG, WebP (тогда с фоном).' }),
        toggleRow('Сделать белый фон прозрачным', 'logo.whiteToAlpha'),
        range('Ширина логотипа', 'logo.size', 3, 60, 1, (v) => `${v} % кадра`),
        anchors('logo.anchor'),
        range('Непрозрачность', 'logo.opacity', 10, 100, 5, (v) => `${v} %`, 100)),
      section('Бегущая строка', 'ticker.enabled',
        textArea('Текст бегущей строки', 'ticker.text', 2, 'сайт, почта, предложение…'),
        ...styleEditor('ticker.style', false),
        segmented('Где', 'ticker.top', [[false, 'Внизу кадра'], [true, 'Вверху']]),
        segmented('Скорость', 'ticker.speed', [[1, 'Медленно'], [2, 'Обычно'], [3, 'Быстро']]),
        segmented('Когда показывать (время — от начала записи)', 'ticker.mode', [[0, 'Всё время'], [1, 'Один раз'], [2, 'Повторять']]),
        range('Начать через', 'ticker.startSec', 0, 600, 5, (v) => fmt(v * 1000)),
        showIf(range('Повторять каждые', 'ticker.everyMin', 1, 60, 1, (v) => `${v} мин`), () => ov.s.ticker.mode === 2),
        showIf(range('Сколько раз подряд', 'ticker.passes', 1, 5, 1, (v) => String(v)), () => ov.s.ticker.mode !== 0),
        toggleRow('Полоса под строкой', 'ticker.band'),
        showIf(h('div', { class: 'ovSub' }, colorPick('Цвет полосы', 'ticker.bandColor', true),
          alphaRange('Непрозрачность полосы', 'ticker.bandColor')), () => ov.s.ticker.band),
        h('p', { class: 'muted ovNote', text: 'Пока эта панель открыта, бегущая строка всё время идёт на картинке, чтобы было видно, как она выглядит. В запись она попадёт по расписанию.' })),
      section('Общее', null,
        range('Отступ от краёв кадра', 'margin', 0, 10, 0.5, (v) => `${v.toLocaleString('ru-RU')} %`),
        h('div', { class: 'ovField' }, h('span', { text: 'Свой шрифт' }), el.fontInfo,
          h('div', { class: 'ovLogoBtns ovRow' },
            h('button', { type: 'button', text: 'Загрузить шрифт…', onclick: () => fontFile.click() }), el.fontRemove, fontFile))),
    );
    el.fields = fields;

    el.tickerBox = buildTickerFile();
    body.replaceChildren(el.status, el.locked, el.effect, fields, el.tickerBox,
      h('p', { class: 'muted ovNote' }, 'Встроенные шрифты — свободная лицензия SIL Open Font License 1.1 (',
        h('a', { href: 'https://github.com/estread11-dot/VideoStreamDevice/tree/main/desktop/public/fonts/licenses', target: '_blank', rel: 'noopener', text: 'тексты лицензий' }), ').'));
    ov.built = true;
  }

  // ---------------- Бегущая строка в готовое видео ----------------

  function buildTickerFile() {
    const t = ov.ticker;
    t.when = storageGet('tickerWhen', 'middle');
    t.at = Number(storageGet('tickerAt', '10')) || 0;
    el.tfFile = h('p', { class: 'ovFileName muted', text: 'Видео не выбрано.' });
    el.tfRecent = h('div', { class: 'ovRecent' });
    el.tfProgress = h('progress', { max: 1, value: 0, hidden: true });
    el.tfMsg = h('p', { class: 'muted ovNote' });
    el.tfRun = h('button', { type: 'button', text: 'Добавить бегущую строку', onclick: runTickerFile });
    el.tfCancel = h('button', { type: 'button', class: 'secondary', text: 'Отменить', hidden: true, onclick: () => send({ cmd: 'tickerCancel' }) });
    el.tfShow = h('button', { type: 'button', class: 'link', text: 'Показать в папке', hidden: true, onclick: () => send({ cmd: 'tickerShow' }) });
    const whenBtns = [['start', 'В начале'], ['middle', 'В середине'], ['end', 'В конце'], ['at', 'С секунды…']].map(([v, text]) => {
      const b = h('button', { type: 'button', role: 'radio', text, onclick: () => { t.when = v; storageSet('tickerWhen', v); renderTicker(); } });
      b.dataset.when = v;
      return b;
    });
    el.tfWhen = whenBtns;
    el.tfAt = h('input', { type: 'number', min: 0, step: 1, value: String(t.at), class: 'ovNum',
      oninput: () => { t.at = Math.max(0, Number(el.tfAt.value) || 0); storageSet('tickerAt', String(t.at)); } });
    el.tfAtRow = h('label', { class: 'ovField' }, h('span', { text: 'С какой секунды видео' }), el.tfAt);
    return h('section', { class: 'ovSection' },
      h('div', { class: 'ovSecHead' }, h('h3', { text: 'Бегущая строка в готовое видео' })),
      h('p', { class: 'muted ovNote', text: 'Добавляет бегущую строку с настройками выше в уже записанный файл — в начало, середину или конец. Получится новый файл рядом с исходным; исходный не меняется.' }),
      h('div', { class: 'ovRow' }, h('button', { type: 'button', class: 'secondary', text: 'Выбрать видео…', onclick: () => send({ cmd: 'tickerPick' }) })),
      el.tfRecent, el.tfFile,
      h('div', { class: 'ovField' }, h('span', { text: 'Где в видео' }), h('div', { class: 'segmented small ovSeg', role: 'radiogroup' }, whenBtns)),
      el.tfAtRow,
      h('div', { class: 'ovRow' }, el.tfRun, el.tfCancel, el.tfShow),
      el.tfProgress, el.tfMsg);
  }

  function renderTicker() {
    if (!ov.built) return;
    const t = ov.ticker;
    for (const b of el.tfWhen) b.setAttribute('aria-checked', String(b.dataset.when === t.when));
    el.tfAtRow.hidden = t.when !== 'at';
    const f = t.file;
    el.tfFile.textContent = f
      ? `${f.name} · ${fmt(f.duration * 1000)} · ${f.width}×${f.height}${f.codec ? ' · ' + (f.codec === 'hevc' ? 'H.265' : f.codec === 'h264' ? 'H.264' : f.codec) : ''}`
      : 'Видео не выбрано.';
    const running = t.state === 'running';
    const text = ov.s && ov.s.ticker.text.trim();
    el.tfRun.disabled = !f || running || t.state === 'probing' || !text;
    el.tfRun.title = text ? '' : 'Сначала напишите текст бегущей строки (выше).';
    el.tfCancel.hidden = !running;
    el.tfProgress.hidden = !running;
    el.tfProgress.value = t.progress || 0;
    el.tfShow.hidden = t.state !== 'done';
    el.tfMsg.textContent = t.message || '';
    // Кнопки заменяем, только когда изменился сам список: иначе щелчок, попавший на замену, пропал бы.
    const list = JSON.stringify(t.recent || []);
    if (el.tfRecent.dataset.list !== list) {
      el.tfRecent.dataset.list = list;
      el.tfRecent.replaceChildren(...(t.recent || []).map((r) => h('button', { type: 'button', class: 'link ovRecentItem',
        title: r.file, text: `${r.name}`, onclick: () => send({ cmd: 'tickerUse', file: r.file }) })));
    }
  }

  /**
   * Картинка текста бегущей строки — тем же шрифтом и оформлением, что и на телефоне.
   * @return { canvas, ts }: ts — размер букв; он меньше выбранного, если строка вышла бы слишком длинной.
   */
  async function renderStrip(text, style, short) {
    const wanted = style.size / 100 * short;
    try { await document.fonts.load(cssFont(style, wanted), text); } catch { /* запасной шрифт */ }
    const c = document.createElement('canvas');
    const g = c.getContext('2d', { willReadFrequently: true }); // рисует процессор: для видеокарты холст бывает слишком длинным
    const s = style.caps ? text.toUpperCase() : text;
    /** Размеры строки, если буквы — size точек. */
    const measure = (size) => {
      g.font = cssFont(style, size);
      g.letterSpacing = `${style.spacing * size}px`;
      const m = g.measureText(s);
      const asc = m.fontBoundingBoxAscent || size * 0.95;
      const desc = m.fontBoundingBoxDescent || size * 0.25;
      const outlinePx = style.outline ? style.outlineWidth / 100 * size : 0;
      const shadowR = style.shadow ? 0.09 * size : 0;
      const shadowD = style.shadow ? 0.05 * size : 0;
      const lean = style.italic ? 0.12 * size : 0;
      const padX = Math.ceil(outlinePx + shadowR + shadowD + lean + 2);
      const padY = Math.ceil(outlinePx + shadowR + shadowD + 2);
      return { asc, outlinePx, shadowR, shadowD, padX, padY, width: Math.ceil(m.width + 2 * padX), height: Math.ceil((asc + desc) * 1.05 + 2 * padY) };
    };
    const maxW = MAX_STRIP * short;
    const ts = fitSize(wanted, maxW, (size) => measure(size).width);
    const { asc, outlinePx, shadowR, shadowD, padX, padY, width, height } = measure(ts);
    c.width = Math.min(maxW, width);
    c.height = height; // новый размер холста сбрасывает и шрифт
    g.font = cssFont(style, ts);
    g.letterSpacing = `${style.spacing * ts}px`;
    g.textBaseline = 'alphabetic';
    const y = padY + asc;
    const shadow = () => { if (style.shadow) { g.shadowColor = 'rgba(0,0,0,0.69)'; g.shadowBlur = shadowR * 1.2 + 1; g.shadowOffsetX = shadowD; g.shadowOffsetY = shadowD; } };
    const noShadow = () => { g.shadowColor = 'transparent'; g.shadowBlur = 0; g.shadowOffsetX = 0; g.shadowOffsetY = 0; };
    const rgba = (col) => { const p = parseColor(col); return `rgba(${parseInt(p.rgb.slice(1, 3), 16)},${parseInt(p.rgb.slice(3, 5), 16)},${parseInt(p.rgb.slice(5, 7), 16)},${p.a / 255})`; };
    if (outlinePx > 0) {
      shadow();
      g.lineJoin = 'round';
      g.lineWidth = 2 * outlinePx;
      g.strokeStyle = rgba(style.outlineColor);
      g.strokeText(s, padX, y);
      noShadow();
    } else shadow();
    g.fillStyle = rgba(style.color);
    g.fillText(s, padX, y);
    return { canvas: c, ts };
  }

  async function runTickerFile() {
    const t = ov.ticker;
    const f = t.file;
    const tk = ov.s && ov.s.ticker;
    if (!f || !tk || !tk.text.trim()) return;
    const w = f.width, hgt = f.height, short = Math.min(w, hgt);
    const style = tk.style;
    const line = tk.text.split('\n').map((x) => x.trim()).filter(Boolean).join('   •   ');
    const margin = Math.round(ov.s.margin / 100 * short);
    const { canvas: strip, ts } = await renderStrip(line, style, short);
    // Расположение и скорость — как у бегущей строки на телефоне (OverlayRenderer.build).
    const pad = Math.round(0.22 * ts);
    const bandH = strip.height + 2 * pad;
    const bandTop = tk.top ? (tk.band ? 0 : margin) : (tk.band ? hgt - bandH : hgt - margin - bandH);
    const speed = [2.5, 4, 6][clamp(tk.speed, 1, 3) - 1] * ts;
    const gap = Math.max(0.3 * w, 4 * ts);
    const passes = clamp(tk.passes, 1, 5);
    const band = parseColor(tk.bandColor);
    const png = strip.toDataURL('image/png');
    try {
      const r = await fetch('/api/ticker/run', {
        method: 'POST',
        headers: { 'X-VSD-Window': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          file: f.file, when: t.when, at: t.at, passes, png,
          layout: { textTop: bandTop + pad, bandTop, bandH, band: tk.band, bandColor: band.rgb, bandAlpha: band.a / 255,
            speed, spacing: strip.width + gap, stripW: strip.width, frameW: w },
        }),
      });
      if (!r.ok) {
        const e = await r.json().catch(() => ({}));
        showToast(e.error || `Не получилось (${r.status}).`, false, true);
      }
    } catch (e) {
      showToast(`Не получилось: ${e.message}`, false, true);
    }
  }

  // ---------------- Обновление ----------------

  function update() {
    if (!ov.built) return;
    const info = ov.info;
    const os = info.state; // надписи с телефона (или последние сохранённые)
    const live = !!(os && info.live);
    const phoneOn = st.link === 'connected' && !!st.status;
    const offlineNote = os ? ' Добавить бегущую строку в готовое видео можно и сейчас — с последними настройками.' : '';
    let status = '';
    if (phoneOn && !info.supported) status = 'Чтобы настраивать надписи с компьютера, обновите приложение на телефоне до версии 0.7.' + offlineNote;
    else if (!live && os) status = 'Телефон не подключён: показаны последние настройки надписей, изменить их можно, когда телефон подключён.' + offlineNote;
    else if (!os) status = 'Подключитесь к телефону: надписи хранятся в нём.';
    else if (!os.visible) status = 'Сейчас на видео ничего не накладывается — включите подпись, логотип или бегущую строку.';
    else status = 'Надписи сразу видны на картинке и попадают в запись на телефон и на компьютер.';
    el.status.textContent = status;
    el.fields.hidden = !os || !ov.s;
    el.fields.disabled = !live || !!os.locked;
    el.locked.hidden = !(live && os.locked);
    el.effect.hidden = !(live && os.effectFailed && os.visible);
    if (ov.s) for (const b of ov.bindings) b.fn();
    // Логотип и свой шрифт.
    if (live) {
      const lg = os.logo || {};
      const src = info.logoRev ? `/api/overlay/logo?rev=${info.logoRev}` : '';
      if (el.logoImg.dataset.src !== src) { el.logoImg.dataset.src = src; if (src) el.logoImg.src = src; else el.logoImg.removeAttribute('src'); }
      el.logoImg.hidden = !src;
      el.logoInfo.textContent = lg.has ? `Картинка: ${lg.w}×${lg.h}` : 'Картинка не выбрана.';
      el.logoRemove.hidden = !lg.has;
      const cf = os.customFont;
      el.fontInfo.textContent = cf ? `Загружен: ${cf.name} — выбирается в списке шрифтов.` : 'Можно загрузить любой шрифт из файла .ttf или .otf.';
      el.fontRemove.hidden = !cf;
    }
    renderTicker();
  }

  function onState(m) {
    ov.info = { supported: m.supported, live: m.live, state: m.state, logoRev: m.logoRev, font: m.font };
    offlineBox.hidden = !m.state;
    if (!m.live) ov.lastMessageId = undefined; // у перезапущенного приложения номера сообщений начнутся заново
    if (m.message && m.messageId !== ov.lastMessageId) {
      ov.lastMessageId = m.messageId;
      showToast(m.message, false, !/загружен/.test(m.message));
    }
    if (m.live && ov.unanswered > 0) ov.unanswered--; // телефон присылает настройки в ответ на каждую правку
    takePhoneSettings();
    ensureFonts();
    if (!ov.built && ov.open) build();
    update();
    renderButton();
  }

  function onTicker(m) {
    const prev = ov.ticker.state;
    Object.assign(ov.ticker, m);
    // Сообщаем только о том, что случилось сейчас (а не при каждом обновлении списка).
    if (prev === 'running' && m.state === 'done' && m.output) showToast(`Бегущая строка добавлена: ${m.output}`, false, false);
    if ((prev === 'running' || prev === 'probing') && m.state === 'error' && m.message) showToast(m.message, false, true);
    renderTicker();
  }

  function renderButton() {
    btnOpen.hidden = st.link !== 'connected';
    btnOpen.classList.toggle('on', !!(ov.info.state && ov.info.state.visible));
  }

  function setOpen(open) {
    ov.open = open;
    panel.hidden = !open;
    document.body.classList.toggle('ov-open', open);
    if (open && !ov.built) build();
    if (open) { update(); send({ cmd: 'tickerRecent' }); }
    send({ cmd: 'overlayPanel', open });
    if (typeof draw === 'function') requestAnimationFrame(draw);
  }

  btnOpen.onclick = () => setOpen(!ov.open);
  btnOffline.onclick = () => setOpen(true);
  btnClose.onclick = () => setOpen(false);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && ov.open && panel.contains(document.activeElement)) setOpen(false); });

  return {
    onState, onTicker, renderButton,
    onReconnect() {
      if (!ov.open) return;
      send({ cmd: 'overlayPanel', open: true });
      send({ cmd: 'tickerRecent' }); // ответ заодно покажет, что стало с обработкой видео
    },
    get open() { return ov.open; },
    close() { if (ov.open) setOpen(false); },
  };
})();
