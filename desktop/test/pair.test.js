'use strict';
// Подключение по QR-коду: что в нём написано, правильно ли он нарисован и как компьютер отвечает телефону, который его считал.
// Запуск: node --test test/pair.test.js

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const fs = require('node:fs');
const path = require('node:path');
const pair = require('../lib/pair');
const qr = require('../public/qr');
const { FakePhone, startServer, sleep } = require('./fake-phone');

const KEY = 'K7Q2M9XB4TPA';

test('в коде — ключ, порт и адреса: сначала домашней сети, не больше четырёх', () => {
  assert.match(pair.newKey(), /^[A-Z2-9]{12}$/);
  assert.notEqual(pair.newKey(), pair.newKey());
  const code = (list, port = 52344) => pair.codeText(KEY, port, Object.entries(list).map(([name, address]) => ({ name, address })));
  assert.equal(code({ 'Wi-Fi': '192.168.1.10', Ethernet: '192.168.1.10' }), `VSD1:${KEY}:52344:192.168.1.10`);
  assert.equal(code({ 'VMware Network Adapter VMnet1': '192.168.126.1', 'VirtualBox Host-Only Network': '192.168.56.1', 'vEthernet (WSL)': '172.20.0.1',
    'VMware Network Adapter VMnet8': '192.168.33.1', 'Подключение по локальной сети': '10.0.0.5', 'Беспроводная сеть': '192.168.1.10', Bluetooth: '169.254.7.7' }),
  `VSD1:${KEY}:52344:192.168.1.10/10.0.0.5/192.168.126.1/192.168.56.1`);
  assert.equal(code({ Bluetooth: '169.254.7.7' }), '', 'сети нет');
  assert.equal(code({ 'Wi-Fi': '192.168.1.10' }, 0), '', 'поиск ещё не запущен');
});

test('приглашение с телефона: чужое и испорченное пропускаем', () => {
  assert.deepEqual(pair.parsePacket(Buffer.from(`VSDQR1 ${KEY} 8765`)), { key: KEY, port: 8765 });
  for (const text of ['', 'VSDQR1', `VSDQR1 ${KEY}`, `VSDQR1 ${KEY} 0`, `VSDQR1 ${KEY} 70000`, `VSDQR1 ${KEY} 8765 `, `VSDQR1 ${KEY.toLowerCase()} 8765`, 'x'.repeat(5000)]) {
    assert.equal(pair.parsePacket(Buffer.from(text)), null, text.slice(0, 40));
  }
});

/**
 * qr-codes.txt — коды всех шести размеров: текст и рисунок из нулей и единиц. Тот же файл читает тест Android-приложения
 * (QrScanTest) — той библиотекой, которой телефон считывает код с экрана. Изменили рисование — запустите этот файл с
 * параметром --write, а затем тест на Android.
 */
const SAMPLES = path.join(__dirname, 'qr-codes.txt');
const picture = (text) => [text, ...qr.matrix(text).map((row) => row.map((v) => (v ? 1 : 0)).join(''))].join('\n');
if (process.argv.includes('--write')) {
  const texts = ['A', `VSD1:${KEY}:52344:192.168.1.10`, `VSD1:${KEY}:52344:192.168.1.10/10.0.0.5`,
    `VSD1:${KEY}:52344:192.168.100.100/192.168.200.200/172.30.112.1/10.255.255.254`,
    '0123456789 $%*+-./:ABCDEFGHIJKLMNOPQRSTUVWXYZ'.repeat(3).slice(0, 122), 'Z'.repeat(154)];
  fs.writeFileSync(SAMPLES, texts.map(picture).join('\n\n') + '\n');
}

test('рисунок кода: все размеры, которые могут понадобиться', () => {
  const samples = fs.readFileSync(SAMPLES, 'utf8').replaceAll('\r', '').trimEnd().split('\n\n');
  assert.deepEqual(samples.map((s) => s.split('\n').length - 1), [21, 25, 29, 33, 37, 41]);
  for (const s of samples) assert.equal(picture(s.slice(0, s.indexOf('\n'))), s);
  assert.equal(qr.matrix('Z'.repeat(155)), null, 'слишком длинный');
  assert.equal(qr.matrix('привет'), null, 'такие знаки код не вмещает');
  assert.equal(qr.outline([[true, false], [false, true]]), 'M4 4h1v1h-1zM5 5h1v1h-1z');
});

describe('телефон считал код', { concurrency: true }, () => {
  /** Компьютер, окно которого показывает код, и телефон рядом. */
  async function meet(t) {
    const phone = await new FakePhone().listen();
    phone.known = new Set();
    const srv = await startServer({ env: { VSD_TEST_PAIR: '1' } });
    const socket = dgram.createSocket('udp4');
    t.after(async () => { socket.close(); phone.close(); await srv.stop(); });
    const w = await srv.window();
    const code = () => { const m = w.last('pair'); return m && m.text ? m.text.split(':') : null; };
    await w.until(code, 5000, 'QR code');
    const invite = (key, port = phone.port) => new Promise((done) => socket.send(`VSDQR1 ${key} ${port}`, Number(code()[2]), '127.0.0.1', done));
    return { phone, srv, w, code, invite };
  }
  const connected = (w) => w.json.some((m) => m.type === 'state' && m.state === 'connected');

  test('компьютер сам подключается к нему и предъявляет ключ, а код в окне меняется', async (t) => {
    const { phone, w, code, invite } = await meet(t);
    const [name, key, , addresses] = code();
    assert.equal(name, 'VSD1');
    assert.match(addresses, /^\d+\.\d+\.\d+\.\d+(\/\d+\.\d+\.\d+\.\d+)*$/);
    for (let i = 0; i < 3; i++) { await invite(key); await sleep(30); } // телефон повторяет приглашение
    await w.until(() => phone.hello, 5000, 'hello');
    assert.equal(phone.hello.key, key);
    phone.allow();
    await w.until(() => connected(w), 5000, 'connected');
    assert.equal(w.json.filter((m) => m.type === 'state' && m.state === 'connecting').length, 1, 'повторы не начинают всё сначала');
    await w.until(() => code()[1] !== key, 5000, 'новый ключ');
    // Старым ключом больше никуда не позвать.
    await invite(key, 1);
    await sleep(300);
    assert.equal(w.last('state').state, 'connected');
  });

  test('телефон зовёт с двух адресов, а отвечает только один: попытки не перебивают друг друга', async (t) => {
    const { phone, w, code, invite } = await meet(t);
    phone.known = null; // пускает всех
    const [, key] = code();
    let stop = false;
    t.after(() => { stop = true; });
    (async () => { while (!stop) { await invite(key, 1); await invite(key); await sleep(100); } })();
    await w.until(() => connected(w), 8000, 'connected');
    stop = true;
    const tries = w.json.filter((m) => m.type === 'state' && m.state === 'connecting').length;
    assert.equal(tries, 2);
    assert.equal(w.last('state').address, phone.host);
  });

  test('чужой ключ не действует, а при подключении по адресу ключ не рассказываем', async (t) => {
    const { phone, w, code, invite } = await meet(t);
    await invite('A'.repeat(12));
    await sleep(300);
    assert.equal(w.last('state'), undefined);
    w.send({ cmd: 'connect', host: phone.host });
    await w.until(() => phone.hello, 5000, 'hello');
    assert.equal(phone.hello.key, undefined);
    // Телефон спрашивает разрешения, а человек навёл его на код: подключаемся заново, уже с ключом.
    await w.until(() => w.last('state').state === 'approval', 5000, 'approval');
    await invite(code()[1]);
    await w.until(() => phone.hello.key === code()[1], 5000, 'key');
  });
});
