'use strict';
// Темы окна (public/style.css, theme.js) и приложения для Android (res/values/themes.xml, AppTheme.kt) — одни и те же.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8').replaceAll('\r', '');
const ANDROID = ['..', 'app', 'src', 'main'];

/** { тема: { цвет: '#RRGGBB' } }: имена цветов в приложении начинаются с vsd — vsdAccentText вместо accent-text. */
const css = Object.fromEntries([...read('public', 'style.css').matchAll(/\[data-theme="(\w+)"\] \{([^}]*)\}/g)].map(([, name, body]) =>
  [name, Object.fromEntries([...body.matchAll(/--([\w-]+): (#[0-9A-F]{6})/gi)].map(([, k, v]) => [k.replaceAll('-', ''), v.toUpperCase()]))]));
const xml = Object.fromEntries([...read(...ANDROID, 'res', 'values', 'themes.xml').matchAll(/<style name="Theme\.Vsd\.(\w+)" parent="Base\.Vsd\.(\w+)">([\s\S]*?)<\/style>/g)]
  .map(([, name, , body]) => [name.toLowerCase(), Object.fromEntries([...body.matchAll(/<item name="vsd(\w+)">(#[0-9A-F]{6})</gi)].map(([, k, v]) => [k.toLowerCase(), v.toUpperCase()]))]));

test('цвета тем в приложении те же, что в окне', () => {
  assert.deepEqual(Object.keys(xml), Object.keys(css));
  for (const [name, colors] of Object.entries(xml)) {
    assert.equal(Object.keys(colors).length, 16, name);
    for (const [k, v] of Object.entries(colors)) assert.equal(v, css[name][k], `${name}: ${k}`);
  }
});

test('названия тем и порядок — тоже', () => {
  const window = [...read('public', 'theme.js').matchAll(/id: '(\w+)', name: '([^']+)', kind: '([^']+)'/g)].map(([, ...t]) => t);
  const app = [...read(...ANDROID, 'java', 'com', 'example', 'videostreamdevice', 'AppTheme.kt').matchAll(/^ {4}([A-Z]+)\("([^"]+)", "([^"]+)", R\.style\.Theme_Vsd_(\w+)\)/gm)]
    .map(([, id, name, kind, style]) => { assert.equal(style.toUpperCase(), id); return [id.toLowerCase(), name, kind]; });
  assert.equal(app.length, 5);
  assert.deepEqual(app, window);
});

/** Мелкий текст должен читаться: контраст с фоном не ниже 4,5 (правило доступности WCAG). */
test('текст во всех темах читается', () => {
  const light = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  for (const [name, c] of Object.entries(css)) {
    for (const [ink, back] of [['text', 'bg'], ['text', 'panel'], ['text', 'alt'], ['dim', 'panel'], ['dim', 'bg'], ['dim', 'input'], ['link', 'panel'], ['link', 'bg'], ['warn', 'panel'],
      ['ok', 'panel'], ['recink', 'panel']]) {
      assert.ok(contrast(c[ink], c[back]) >= 4.5, `${name}: ${ink} на ${back} — ${contrast(c[ink], c[back]).toFixed(2)}`);
    }
    assert.ok(contrast('#FFFFFF', c.rec) >= 4.5, `${name}: белое на красной кнопке`);
    assert.ok(contrast(c.accenttext, c.button) >= 3.9, `${name}: главная кнопка`);
  }
});
