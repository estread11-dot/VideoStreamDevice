'use strict';
// Окно программы (public/app.js) без браузера: что оно показывает и что отправляет серверу.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { El, Canvas } = require('./fake-page');

const PUBLIC = path.join(__dirname, '..', 'public');
const CODE = ['theme.js', 'qr.js', 'app.js'].map((name) => fs.readFileSync(path.join(PUBLIC, name), 'utf8'));
/** Элементы страницы, у которых есть имя: [имя, спрятан ли он вначале]. */
const NAMED = [...fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8').matchAll(/<\w+([^>]*\sid="(\w+)"[^>]*)>/g)]
  .map(([, attrs, id]) => [id, /\shidden(?=[\s>]|$)/.test(attrs)]);

const F = { RECORDING: 1, AUDIO: 2, HAS_FLASH: 16, REMOTE: 128, PC_RECORDING: 256, CAMERA_READY: 1024, H264: 2048, SAVING: 32768 };
const READY = F.REMOTE | F.AUDIO | F.CAMERA_READY | F.H264;
const PHONE = { battery: 64, charging: false, hot: false, freeMb: 20000, recordMinutes: 140, zoom: 100, zoomMin: 60, zoomMax: 800 };

/** Открытое окно, связь с сервером и ручные часы. saved — что окно запомнило в прошлый раз. */
function openWindow(t, { hello = {}, pc = {}, saved = {}, overlay = {} } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 23, 14, 0).getTime() });
  const doc = new El('document');
  const make = (tag) => new (tag === 'canvas' ? Canvas : El)(tag, doc);
  const ids = Object.fromEntries(NAMED.map(([id, hidden]) => [id, Object.assign(make(id === 'view' ? 'canvas' : 'div'), { hidden })]));
  ids.side.matches = () => false;
  const bar = make('meta');
  const radios = (key, values) => values.map((v) => Object.assign(make('button'), { dataset: { [key]: v } }));
  const groups = { '[data-dest]': radios('dest', ['phone', 'pc']), '[data-quality]': radios('quality', ['720', '1080']), '[data-codec]': radios('codec', ['h264', 'hevc']) };
  Object.assign(doc, {
    body: make('body'), documentElement: make('html'), visibilityState: 'visible', activeElement: null, fullscreenElement: null,
    createElement: make, createElementNS: (ns, tag) => make(tag), getElementById: (id) => ids[id], querySelectorAll: (q) => groups[q], querySelector: () => bar,
  });
  const sockets = [];
  class FakeSocket {
    constructor() { this.readyState = 0; this.sent = []; sockets.push(this); }
    send(text) { this.sent.push(JSON.parse(text)); }
  }
  const w = {
    ui: ids, doc, bar, saved, overlay, sockets, locks: [], questions: [], answer: true,
    get ws() { return sockets.at(-1); },
    /** Команды серверу, кроме подтверждений кадров. */
    commands: () => w.ws.sent.filter((m) => m.cmd !== 'ack'),
    open() { w.ws.readyState = 1; w.ws.onopen(); },
    close() { w.ws.readyState = 3; w.ws.onclose(); },
    say(m) { w.ws.onmessage({ data: JSON.stringify(m) }); },
    tick: (ms) => t.mock.timers.tick(ms),
    pc(m = {}) { w.say({ type: 'pc', state: 'idle', phase: '', progress: 0, startedAt: 0, stats: null, lastSaved: null, message: '', reports: [], linkLost: false, phoneBuffers: true, disk: { freeBytes: 1e12, minutes: 1312 }, dir: 'D:\\Видео', request: null, ffmpeg: { ok: true, version: '8' }, ...m }); },
    status(flags, more = {}) { w.say({ type: 'status', flags, recordingMs: 5000, rttMs: 40, ...more }); },
    connected(flags = READY, info = PHONE) {
      w.say({ type: 'state', state: 'connected', detail: 'Подключено', host: '192.168.1.23', met: true });
      if (info) w.say({ type: 'phoneInfo', ...info });
      w.status(flags);
    },
    key: (code, more = {}) => ids.view.fire('keydown', { code, ...more }),
    dest: (name) => groups['[data-dest]'].find((b) => b.dataset.dest === name).onclick(),
    zooms: () => w.commands().filter((m) => m.cmd === 'zoom').map((m) => m.value),
    /** Сообщения о записях: текст, время, нажатие кнопки. */
    reports: () => ids.reports.kids.map((box) => ({
      text: box.kids[0].textContent, time: box.kids[1].textContent, press: (title) => box.find((e) => e.tag === 'button' && e.textContent === title).onclick(),
    })),
  };
  const context = vm.createContext({
    document: doc, window: { addEventListener() {}, devicePixelRatio: 1 }, location: { host: '127.0.0.1:8770' }, WebSocket: FakeSocket,
    localStorage: { getItem: (k) => saved[k] ?? null, setItem: (k, v) => { saved[k] = v; } }, performance: { now: () => Date.now() - 1e6 }, Date, setTimeout, clearTimeout, setInterval, requestAnimationFrame: () => {},
    navigator: { wakeLock: { request: async () => { const lock = { released: false, addEventListener() {}, release: async () => { lock.released = true; } }; w.locks.push(lock); return lock; } } },
    AudioContext: class { constructor() { throw new Error('без звука'); } }, ResizeObserver: class { observe() {} },
    HTMLInputElement: class {}, Element: class {}, DataView, Uint8Array, Blob, createImageBitmap: async () => ({ width: 1280, height: 720, close() {} }),
    overlayPanel: Object.assign(overlay, { onReconnect() {}, onState() {}, renderButton() {}, close() { overlay.open = false; } }),
    confirm: (text) => { w.questions.push(text); return w.answer; }, prompt: () => null,
  });
  for (const code of CODE) vm.runInContext(code, context);
  w.open();
  w.say({ type: 'hello', version: '1.4.0', lastHost: '', state: 'idle', detail: '', host: '', phones: [], status: null, computer: 'ПК', ...hello });
  w.pc(pc);
  return w;
}

const report = (id, more = {}) => ({ id, at: new Date(2026, 11, 23, 13, 50).getTime() + id, reason: 'lost', text: 'Связь с телефоном потеряна — запись остановлена.', file: 'D:\\Видео\\a.mp4', name: 'a.mp4', durationSec: 5, ...more });

test('программа аварийно завершилась посреди записи: окно говорит об этом, а потом само подключается к телефону снова', (t) => {
  const w = openWindow(t, { hello: { lastHost: '192.168.1.23' } });
  assert.deepEqual(w.commands(), [{ cmd: 'connect', host: '192.168.1.23' }]);
  w.connected();
  w.pc({ state: 'recording', startedAt: Date.now() });
  w.tick(3000);
  assert.equal(w.ui.recBadge.textContent, 'Запись на компьютер 00:03');
  w.close();
  assert.equal(w.ui.recBadge.hidden, true);
  assert.equal(w.ui.recFrame.hidden, true);
  assert.equal(w.ui.connect.hidden, false);
  assert.match(w.ui.connectState.textContent, /запись на компьютер прервалась/);
  w.tick(2000);
  assert.equal(w.sockets.length, 2);
  w.open();
  w.say({ type: 'hello', version: '1.4.0', lastHost: '192.168.1.23', state: 'idle', detail: '', host: '', phones: [], status: null, computer: 'ПК' });
  w.pc();
  assert.deepEqual(w.commands(), [{ cmd: 'connect', host: '192.168.1.23' }]);
  assert.equal(w.ui.connectState.textContent, '');
});

test('телефон отключили сами: после перезапуска программы окно к нему не подключается', (t) => {
  const w = openWindow(t);
  w.connected();
  w.say({ type: 'state', state: 'idle', detail: 'Отключено.', host: '' });
  w.tick(4000);
  w.close();
  assert.match(w.ui.connectState.textContent, /^Программа перестала отвечать\. Если это не пройдёт/);
  w.tick(2000);
  w.open();
  w.say({ type: 'hello', version: '1.4.0', lastHost: '192.168.1.23', state: 'idle', detail: '', host: '', phones: [], status: null, computer: 'ПК' });
  assert.deepEqual(w.commands(), []);
});

test('сообщение о прерванной записи остаётся, пока его не закроют, и не повторяется второй раз', (t) => {
  const w = openWindow(t, { pc: { reports: [report(1, { at: new Date(2026, 11, 22, 23, 15).getTime() })] } });
  assert.equal(w.ui.messages.parentNode, w.ui.messagesHome, 'телефона нет — сообщение на экране подключения');
  assert.match(w.reports()[0].text, /запись остановлена\.$/);
  assert.equal(w.reports()[0].time, '22 декабря в 23:15');
  w.connected();
  assert.equal(w.ui.messages.parentNode, w.doc.body);
  w.pc({ state: 'recording' });
  w.pc({ message: 'Связь с телефоном потеряна — запись остановлена.', lastSaved: { file: 'D:\\Видео\\b.mp4', durationSec: 5, at: 7 },
    reports: [report(1), report(2)] });
  assert.equal(w.ui.toast.hidden, true, 'всплывающее сообщение не повторяет то же самое');
  assert.deepEqual(w.reports().map((r) => r.time), ['в 13:50', 'в 13:50']);
  w.tick(60000);
  assert.equal(w.reports().length, 2);
  w.reports()[0].press('Показать в папке');
  w.reports()[0].press('✕');
  assert.deepEqual(w.commands().slice(-2), [{ cmd: 'showSaved', id: 2 }, { cmd: 'closeReport', id: 2 }]);
  w.pc({ reports: [report(1)] });
  assert.equal(w.reports().length, 1);
});

test('обычная остановка: короткое сообщение о файле, которое уходит само', (t) => {
  const w = openWindow(t);
  w.connected();
  w.pc({ state: 'recording' });
  w.pc({ lastSaved: { file: 'D:\\Видео\\b.mp4', durationSec: 65, at: 7 } });
  assert.equal(w.ui.toastText.textContent, 'Сохранено на компьютере: b.mp4 (01:05)');
  w.tick(20000);
  assert.equal(w.ui.toast.hidden, true);
});

test('увеличение: шаги, пределы, обычный вид не проскакиваем, команд не больше десяти в секунду', (t) => {
  const w = openWindow(t);
  w.connected(READY, null);
  assert.equal(w.ui.zoomGroup.hidden, true, 'телефон со старым приложением увеличивать не умеет');
  w.say({ type: 'phoneInfo', ...PHONE });
  assert.equal(w.ui.zoomGroup.hidden, false);
  assert.equal(w.ui.zoomValue.textContent, '1×');
  w.ui.zoomIn.onclick(); w.tick(0);
  assert.deepEqual(w.zooms(), [125]);
  assert.equal(w.ui.zoomValue.textContent, '1,3×');
  // Телефон ответил; дальше — клавишами.
  w.say({ type: 'phoneInfo', ...PHONE, zoom: 125 }); w.tick(1000);
  w.key('Minus'); w.tick(100); w.key('NumpadSubtract'); w.tick(100);
  assert.deepEqual(w.zooms(), [125, 100, 80]);
  w.key('Equal'); w.tick(100);
  assert.equal(w.zooms().at(-1), 100, 'из 0,8× приближаем не дальше 1×');
  // Клавишу держат три секунды.
  const before = w.zooms().length;
  for (let i = 0; i < 100; i++) { w.key('Equal', { repeat: i > 0 }); w.tick(30); }
  const sent = w.zooms().length - before;
  assert.ok(sent >= 25 && sent <= 31, `за 3 с отправлено ${sent}`);
  assert.equal(w.zooms().at(-1), 800);
  assert.equal(w.ui.zoomIn.disabled, true);
  w.key('Digit0'); w.tick(100);
  assert.equal(w.zooms().at(-1), 100);
  // Колесо — только вместе с Ctrl.
  const wheel = (more) => w.ui.view.fire('wheel', { deltaY: -100, ctrlKey: false, ...more });
  assert.ok(!wheel().defaultPrevented);
  assert.ok(wheel({ ctrlKey: true }).defaultPrevented); w.tick(100);
  assert.equal(w.zooms().at(-1), 126);
});

test('заряд и место в телефоне: когда мало, отметка жёлтая', (t) => {
  const w = openWindow(t);
  w.connected();
  assert.deepEqual([w.ui.phoneCharge.textContent, w.ui.phoneChargeBar.style.width, w.ui.phoneMinutes.textContent], ['64 %', '64%', '≈\u00a02\u00a0ч']);
  /** Какие отметки видны; жёлтые — со знаком «!». */
  const chips = (info) => {
    w.say({ type: 'phoneInfo', ...PHONE, ...info });
    return ['phoneBattery', 'phoneSpace', 'phoneHot'].filter((id) => !w.ui[id].hidden).map((id) => id.slice(5) + (w.ui[id].classList.contains('low') ? '!' : ''));
  };
  assert.deepEqual(chips({}), ['Battery', 'Space']);
  assert.deepEqual(chips({ battery: 12 }), ['Battery!', 'Space']);
  assert.deepEqual(chips({ battery: 12, charging: true }), ['Battery', 'Space']);
  assert.deepEqual(chips({ recordMinutes: 5 }), ['Battery', 'Space!']);
  assert.deepEqual(chips({ battery: -1, recordMinutes: -1 }), []);
  assert.equal(w.ui.phoneInfo.hidden, true);
  assert.deepEqual(chips({ hot: true }), ['Battery', 'Space', 'Hot']);
  w.connected(READY, null);
  w.say({ type: 'state', state: 'reconnecting', met: true, detail: 'Нет связи', host: '192.168.1.23' });
  assert.equal(w.ui.phoneInfo.hidden, true, 'без связи прежние сведения не показываем');
});

test('темы: выбранная сразу видна, запоминается и действует при следующем запуске', (t) => {
  const w = openWindow(t);
  const look = (x) => [x.doc.documentElement.dataset.theme, x.bar.content];
  const checked = (x) => x.ui.themeMenu.children.filter((b) => b['aria-checked'] === 'true').map((b) => b.dataset.theme);
  assert.deepEqual(look(w), ['coffee', '#2C2019']);
  w.ui.btnTheme.onclick();
  assert.equal(w.ui.themeMenu.hidden, false);
  assert.deepEqual([w.ui.themeMenu.children.length, checked(w)], [5, ['coffee']]);
  w.ui.themeMenu.children.find((b) => b.dataset.theme === 'paper').onclick();
  assert.deepEqual([look(w), checked(w), w.saved.theme], [['paper', '#ECEEF2'], ['paper'], 'paper']);
  w.key('Escape');
  assert.equal(w.ui.themeMenu.hidden, true);
  t.mock.timers.reset();
  assert.deepEqual(look(openWindow(t, { saved: { theme: 'midnight' } })), ['midnight', '#1C1B2B']);
  t.mock.timers.reset();
  assert.deepEqual(look(openWindow(t, { saved: { theme: 'такой темы нет' } })), ['coffee', '#2C2019']);
});

test('панель управления прячется кнопкой и клавишей P и остаётся такой в следующий раз', (t) => {
  const w = openWindow(t);
  w.connected();
  const wide = () => w.doc.body.classList.contains('wide');
  assert.equal(wide(), false);
  // Открыты надписи — на их место возвращается управление; во весь экран панель прячется сама.
  w.overlay.open = true;
  w.key('KeyP');
  assert.deepEqual([wide(), w.overlay.open], [false, false]);
  w.doc.fullscreenElement = w.doc.body;
  w.key('KeyP');
  assert.equal(wide(), false);
  w.doc.fullscreenElement = null;
  w.key('KeyP');
  assert.deepEqual([wide(), w.saved.wide], [true, '1']);
  w.ui.btnSide.onclick();
  assert.deepEqual([wide(), w.saved.wide], [false, '0']);
  w.say({ type: 'state', state: 'idle', detail: 'Отключено.', host: '' });
  w.key('KeyP');
  assert.equal(wide(), false, 'на экране подключения панели нет');
  t.mock.timers.reset();
  assert.equal(openWindow(t, { saved: { wide: '1' } }).doc.body.classList.contains('wide'), true);
});

test('QR-код виден, пока компьютер в сети, и меняется вместе с ключом', (t) => {
  const w = openWindow(t);
  assert.equal(w.ui.pairBox.hidden, true);
  w.say({ type: 'pair', text: 'VSD1:ABCDEFGHJKLM:50000:192.168.1.10' });
  const first = w.ui.pairPath.d;
  assert.equal(w.ui.pairBox.hidden, false);
  assert.match(first, /^M4 4h1v1h-1z/, 'вокруг кода — белое поле в четыре клетки');
  assert.match(w.ui.pairCode.viewBox, /^0 0 (\d+) \1$/);
  w.say({ type: 'pair', text: 'VSD1:NPQRSTUVWXYZ:50000:192.168.1.10' });
  assert.notEqual(w.ui.pairPath.d, first);
  w.say({ type: 'pair', text: '' });
  assert.equal(w.ui.pairBox.hidden, true);
  w.say({ type: 'pair', text: 'VSD1:ABCDEFGHJKLM:50000:192.168.1.10' });
  w.close();
  assert.equal(w.ui.pairBox.hidden, true, 'программа не отвечает — звать некого');
});

test('телефон позвал по QR-коду: в поле — его адрес, а не прежний', (t) => {
  const w = openWindow(t, { hello: { lastHost: '192.168.1.40' } });
  assert.equal(w.ui.host.value, '192.168.1.40');
  w.say({ type: 'state', state: 'connecting', detail: 'Подключение к 192.168.1.23…', host: '192.168.1.23', address: '192.168.1.23' });
  assert.equal(w.ui.host.value, '192.168.1.23');
});

test('запись началась, пока открыты надписи: на экран возвращается кнопка «Остановить»', (t) => {
  const w = openWindow(t);
  w.connected();
  w.overlay.open = true;
  w.status(READY | F.RECORDING);
  assert.deepEqual([w.overlay.open, w.ui.btnRec.textContent], [false, 'Остановить запись']);
  w.overlay.open = true; // открыли сами, чтобы посмотреть, — не закрываем
  w.tick(1000);
  assert.equal(w.overlay.open, true);
});

test('во весь экран: на экране подключения вид обычный', (t) => {
  const w = openWindow(t);
  const full = () => ['full', 'fs'].filter((c) => w.doc.body.classList.contains(c));
  w.doc.fullscreenElement = w.doc.documentElement;
  w.tick(250);
  assert.deepEqual(full(), ['full']);
  w.connected();
  assert.deepEqual(full(), ['full', 'fs']);
  w.doc.fullscreenElement = null;
  w.tick(250);
  assert.deepEqual(full(), []);
});

test('связь пропала во время записи на компьютер: видно, что запись продолжается', (t) => {
  const w = openWindow(t);
  w.connected();
  w.pc({ state: 'recording', startedAt: Date.now() });
  w.say({ type: 'state', state: 'reconnecting', met: true, detail: 'Нет связи с телефоном. Переподключение (попытка 1)…', host: '192.168.1.23' });
  w.pc({ state: 'recording', startedAt: Date.now(), linkLost: true });
  assert.equal(w.ui.recBadge.textContent, 'Нет связи с телефоном 00:00');
  assert.equal(w.ui.recBadge.classList.contains('lost'), true);
  assert.match(w.ui.notice.textContent, /Телефон продолжает снимать/);
  // «Стоп» сейчас оставил бы снятое после обрыва на телефоне — спрашиваем.
  w.answer = false;
  w.key('KeyR');
  assert.match(w.questions[0], /не попадёт то, что снято после обрыва/);
  assert.deepEqual(w.commands(), []);
  w.answer = true;
  w.key('KeyR');
  assert.deepEqual(w.commands(), [{ cmd: 'pcRecord', on: false }]);
  // Камеру на телефоне закрыли: он уже не снимает.
  w.say({ type: 'state', state: 'reconnecting', met: true, detail: 'Телефон в сети, но экран камеры на нём закрыт.', host: '192.168.1.23', closed: true });
  assert.match(w.ui.notice.textContent, /Если камеру не откроют снова, запись на компьютер остановится/);
  assert.doesNotMatch(w.ui.notice.textContent, /продолжает снимать/);
  w.say({ type: 'state', state: 'reconnecting', met: true, detail: 'Нет связи с телефоном.', host: '192.168.1.23', closed: false });
  w.pc({ state: 'recording', startedAt: Date.now(), linkLost: true, phoneBuffers: false }); // приложение 0.7
  assert.match(w.ui.notice.textContent, /остаётся последний кадр/);
  w.pc({ state: 'saving', phase: 'receiving' });
  assert.equal(w.ui.recBadge.textContent, 'Принимаю остаток с телефона…');
  w.pc({ state: 'saving', phase: 'muxing', progress: 0.456 });
  assert.equal(w.ui.recBadge.textContent, 'Сохранение файла… 45 %');
});

test('телефон ещё не разрешил подключение или отказал: окно объясняет, а кнопок управления нет', (t) => {
  const w = openWindow(t);
  const say = (state, detail) => w.say({ type: 'state', state, detail, host: '192.168.1.23' });
  say('approval', 'Разрешите подключение на телефоне: на его экране появился вопрос.');
  assert.equal(w.ui.connect.hidden, true);
  assert.match(w.ui.notice.textContent, /^Разрешите подключение на телефоне/);
  assert.match(w.ui.statusText.textContent, /Ждёт разрешения на телефоне: 192\.168\.1\.23/);
  assert.deepEqual([w.ui.btnTorch.hidden, w.ui.recGroup.hidden, w.ui.zoomGroup.hidden, w.ui.oldPhone.hidden], [true, true, true, true]);
  w.key('KeyR'); w.key('KeyL');
  assert.deepEqual(w.commands(), []);
  say('refused', 'На телефоне отклонили подключение этого компьютера.');
  assert.match(w.ui.notice.textContent, /отклонили/);
  assert.match(w.ui.statusText.textContent, /Подключение отклонено/);
  w.connected();
  assert.equal(w.ui.recGroup.hidden, false);
});

test('пока телефон ни разу не ответил, список телефонов и QR-код на виду', (t) => {
  const w = openWindow(t, { hello: { lastHost: '192.168.1.23' } });
  const say = (state, detail, met = false) => w.say({ type: 'state', state, detail, host: '192.168.1.23', met });
  const shown = () => [w.ui.connect.hidden, w.ui.stage.hidden, w.ui.connectState.classList.contains('busy')];
  say('connecting', 'Подключение к 192.168.1.23…');
  assert.deepEqual([shown(), w.ui.connectState.textContent], [[false, true, true], 'Подключение к 192.168.1.23…']);
  say('reconnecting', 'Телефон 192.168.1.23 не отвечает. Откройте на нём «Телефон — камера»… (попытка 3)…');
  assert.deepEqual(shown(), [false, true, true]);
  assert.match(w.ui.connectState.textContent, /не отвечает/);
  assert.match(w.ui.statusText.textContent, /Переподключение: 192\.168\.1\.23/);
  // Прошлая запись ещё сохраняется — это видно и здесь; от попыток можно отказаться.
  w.pc({ state: 'saving', phase: 'muxing', progress: 0.3 });
  assert.match(w.ui.connectState.textContent, /^Сохранение файла… 30 %\nТелефон/);
  w.pc();
  assert.equal(w.ui.btnStopSeek.hidden, false);
  w.ui.btnStopSeek.onclick();
  assert.deepEqual(w.commands().at(-1), { cmd: 'disconnect' });
  say('connected', 'Подключено', true);
  assert.deepEqual(shown(), [true, false, false]);
  say('reconnecting', 'Нет связи с телефоном. Переподключение (попытка 1)…', true);
  assert.deepEqual(shown(), [true, false, false], 'связь уже была — на экране последний кадр');
});

test('связь пропала, пока телефон записывал в свою память', (t) => {
  const w = openWindow(t);
  w.connected(READY | F.RECORDING);
  w.say({ type: 'state', state: 'reconnecting', met: true, detail: 'Нет связи.', host: '192.168.1.23' });
  assert.match(w.ui.notice.textContent, /Запись на телефоне от связи не зависит/);
  w.connected(READY | F.RECORDING | F.SAVING);
  w.say({ type: 'state', state: 'reconnecting', met: true, detail: 'Нет связи.', host: '192.168.1.23' });
  assert.doesNotMatch(w.ui.notice.textContent, /не зависит/, 'та запись уже сохранялась');
});

test('кнопка записи не обещает того, что сейчас невозможно', (t) => {
  const w = openWindow(t);
  w.connected();
  assert.deepEqual([w.ui.btnRec.textContent, w.ui.btnRec.disabled], ['Записать на телефон', false]);
  w.status(READY | F.RECORDING | F.SAVING);
  assert.deepEqual([w.ui.btnRec.textContent, w.ui.btnRec.disabled], ['Сохранение…', true]);
  w.key('KeyR');
  assert.deepEqual(w.commands(), []);
  // Записывает другой компьютер.
  w.status(READY | F.PC_RECORDING); w.tick(1000);
  assert.equal(w.ui.btnRec.disabled, false, 'возможно, это ещё наша прошлая запись');
  w.status(READY | F.PC_RECORDING); w.tick(1000);
  assert.deepEqual([w.ui.btnRec.textContent, w.ui.btnRec.disabled], ['Пишет другой компьютер', true]);
  assert.match(w.ui.destInfo.textContent, /на другой компьютер/);
  w.status(READY);
  assert.equal(w.ui.btnRec.disabled, false);
  // Наша запись: телефон сообщает о ней тем же флагом.
  w.dest('pc');
  w.pc({ state: 'recording', startedAt: Date.now() });
  w.status(READY | F.PC_RECORDING); w.tick(5000);
  assert.equal(w.ui.btnRec.textContent, 'Остановить запись');
});

test('пояснение с телефона видно 12 секунд', (t) => {
  const w = openWindow(t);
  w.connected();
  w.say({ type: 'notice', text: 'Камера ещё не готова.' });
  w.tick(11000);
  assert.match(w.ui.notice.textContent, /^Камера ещё не готова\./);
  w.tick(1500);
  assert.doesNotMatch(w.ui.notice.textContent, /не готова/);
});

test('папку выбирают в окне Windows или вписывают путь; ссылка на новые версии', (t) => {
  const w = openWindow(t);
  w.ui.btnChangeDir.onclick();
  w.ui.btnReleases.onclick();
  assert.deepEqual(w.commands(), [{ cmd: 'pickRecordDir' }, { cmd: 'openReleases' }]);
});

test('пока видна картинка, экран компьютера не гаснет', async (t) => {
  const w = openWindow(t);
  w.connected();
  assert.equal(w.locks.length, 0);
  await w.ws.onmessage({ data: new ArrayBuffer(100) });
  await new Promise((r) => setImmediate(r));
  w.tick(250);
  await new Promise((r) => setImmediate(r));
  assert.equal(w.locks.length, 1);
  w.tick(5000);
  assert.equal(w.locks.length, 1);
  assert.equal(w.locks[0].released, false);
  w.tick(5 * 60000); // телефон выключили, а окно осталось открытым
  assert.equal(w.locks[0].released, true);
});
