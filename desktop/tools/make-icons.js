'use strict';
// Рисует значок программы — затвор объектива, раскрытый в виде кнопки «пуск», — и сохраняет его во всех нужных видах:
// PNG и ICO для Windows, SVG для окна программы, векторные картинки для Android. Запуск: node tools/make-icons.js

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const PUBLIC = path.join(__dirname, '..', 'public');
const ANDROID = path.join(__dirname, '..', '..', 'app', 'src', 'main', 'res');

/** Лепестки по часовой стрелке, начиная с нижнего: цвета от одного конца лепестка к другому. */
const PETALS = [['#FF4F87', '#A24BF5', '#6A4DFF'], ['#FFC45A', '#FF9A45', '#FF7140'], ['#FF7A45', '#FF5463', '#EA2F86']];
const TILE = ['#33204A', '#120B1E'];
/** Свет из отверстия затвора: [где — доля радиуса, цвет, непрозрачность]. */
const GLOW = [[0, '#FF8A5C', 0.55], [0.45, '#D6337A', 0.22], [1, '#6B4DF0', 0]];

/**
 * Размеры на поле 256 × 256: hole — вершины отверстия (расстояние от середины), outer — наружный край лепестков, edge — радиус
 * дуги, по которой изогнут их край, gap — зазор между ними, round — скругление углов; play — кнопка «пуск», playRound — её углы;
 * margin и corner — поля и скругление плитки. Мелкие значки нарисованы крупнее и проще, иначе от рисунка ничего не остаётся.
 */
const LARGE = { hole: 47, outer: 92, edge: 130, gap: 13, round: 3, play: 25, playRound: 7, margin: 8, corner: 56, glow: 118 };
const SMALL = { hole: 58, outer: 106, edge: 150, gap: 20, round: 2, play: 31, playRound: 8, margin: 2, corner: 54, glow: 0 };

// ---------------- Геометрия: середина рисунка — точка (0, 0) ----------------

const TURN = (2 * Math.PI) / 3;
const at = (radius, angle) => [radius * Math.cos(angle), radius * Math.sin(angle)];
const spin = ([x, y], angle) => [x * Math.cos(angle) - y * Math.sin(angle), x * Math.sin(angle) + y * Math.cos(angle)];
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Точка, где пересекаются две окружности; из двух — та, что ближе к near. */
function crossing(c1, r1, c2, r2, near) {
  const d = distance(c1, c2), a = (r1 * r1 - r2 * r2 + d * d) / (2 * d), h = Math.sqrt(r1 * r1 - a * a);
  const ux = (c2[0] - c1[0]) / d, uy = (c2[1] - c1[1]) / d;
  const points = [1, -1].map((s) => [c1[0] + a * ux + s * h * uy, c1[1] + a * uy - s * h * ux]);
  return points.sort((p, q) => distance(p, near) - distance(q, near))[0];
}

/** Три одинаковых лепестка: { corners: три угла, arcs: дуги между ними [радиус, середина, по часовой ли стрелке] }. */
function petals({ hole, outer, edge, gap }) {
  const [v2, v0, v1] = [at(hole, -TURN), at(hole, 0), at(hole, TURN)]; // вершины отверстия
  // Середина окружности, дуга которой проходит через две вершины отверстия.
  const bend = (a, b) => { const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], l = Math.hypot(...m), k = Math.sqrt(edge ** 2 - (distance(a, b) / 2) ** 2); return [m[0] - (m[0] / l) * k, m[1] - (m[1] / l) * k]; };
  const beyond = (a, b) => [b[0] + 9 * (b[0] - a[0]), b[1] + 9 * (b[1] - a[1])];
  const ahead = bend(v0, v1), behind = bend(v2, v0), wide = edge + gap / 2, tight = edge - gap / 2;
  const corners = [crossing(ahead, wide, behind, tight, v0), crossing(ahead, wide, [0, 0], outer, beyond(v0, v1)), crossing(behind, tight, [0, 0], outer, beyond(v2, v0))];
  const arcs = [[wide, ahead, true], [outer, [0, 0], false], [tight, behind, false]];
  return [0, 1, 2].map((i) => ({ corners: corners.map((p) => spin(p, i * TURN)), arcs: arcs.map(([r, c, cw]) => [r, spin(c, i * TURN), cw]) }));
}

const playCorners = ({ play }) => [0, TURN, 2 * TURN].map((a) => at(play, a));

// ---------------- Картинки из точек (PNG, ICO) ----------------

/** Дуги → ломаная с такими мелкими звеньями, что их не видно. */
function outline({ corners, arcs }) {
  const points = [];
  arcs.forEach(([r, c], i) => {
    const from = corners[i], to = corners[(i + 1) % 3];
    const a = Math.atan2(from[1] - c[1], from[0] - c[0]);
    let turn = Math.atan2(to[1] - c[1], to[0] - c[0]) - a;
    turn -= Math.round(turn / (2 * Math.PI)) * 2 * Math.PI;
    for (let k = 0; k < 24; k++) { const [x, y] = at(r, a + (turn * k) / 24); points.push([c[0] + x, c[1] + y]); }
  });
  return points;
}

/** Расстояние от точки до многоугольника; внутри него — отрицательное. */
function toPolygon(polygon, x, y) {
  let best = Infinity, inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [ax, ay] = polygon[i], [bx, by] = polygon[j], dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    best = Math.min(best, (x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2);
    if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside ? -Math.sqrt(best) : Math.sqrt(best);
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const clamp = (v) => Math.max(0, Math.min(1, v));
/** Цвет градиента; stops — [место от 0 до 1, цвет, непрозрачность]. */
function shade(stops, t) {
  let i = 1;
  while (i < stops.length - 1 && t > stops[i][0]) i++;
  const [a, b] = [stops[i - 1], stops[i]], k = clamp((t - a[0]) / (b[0] - a[0])), mix = (p, q) => p + (q - p) * k;
  const [ca, cb] = [rgb(a[1]), rgb(b[1])];
  return [mix(ca[0], cb[0]), mix(ca[1], cb[1]), mix(ca[2], cb[2]), mix(a[2] ?? 1, b[2] ?? 1)];
}
const evenly = (colors) => colors.map((c, i) => [i / (colors.length - 1), c]);

function render(size, look) {
  const px = Buffer.alloc(size * size * 4), unit = 256 / size, half = 128 - look.margin;
  const shapes = petals(look).map((p, i) => {
    const [from, to] = [p.corners[2], p.corners[1]], d = [to[0] - from[0], to[1] - from[1]], l2 = d[0] ** 2 + d[1] ** 2;
    return { polygon: outline(p), color: (x, y) => shade(evenly(PETALS[i]), ((x - from[0]) * d[0] + (y - from[1]) * d[1]) / l2) };
  });
  const play = playCorners(look);
  for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) {
    const x = (col + 0.5) * unit - 128, y = (row + 0.5) * unit - 128;
    const out = [0, 0, 0, 0];
    /** Положить цвет поверх нарисованного; cover — какую часть точки он закрывает. */
    const put = ([r, g, b, a = 1], cover) => {
      const k = clamp(cover) * a;
      if (!k) return;
      const total = k + out[3] * (1 - k);
      [r, g, b].forEach((v, i) => { out[i] = (v * k + out[i] * out[3] * (1 - k)) / total; });
      out[3] = total;
    };
    const covers = (d) => 0.5 - d / unit;
    const qx = Math.abs(x) - half + look.corner, qy = Math.abs(y) - half + look.corner;
    const edge = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - look.corner; // край плитки
    if (covers(edge) <= 0) continue;
    const inTile = covers(edge);
    put(shade(evenly(TILE), (y + half) / (2 * half)), inTile);
    if (look.glow) put(shade(GLOW, Math.hypot(x, y) / look.glow), inTile);
    for (const s of shapes) put(s.color(x, y), covers(toPolygon(s.polygon, x, y) - look.round));
    put([255, 255, 255], covers(toPolygon(play, x, y) - look.playRound));
    if (look.glow) put([255, 255, 255, 0.1], Math.min(inTile, covers(Math.abs(edge + 1) - 1))); // светлая кромка
    const i = (row * size + col) * 4;
    for (let k = 0; k < 3; k++) px[i + k] = Math.round(out[k]);
    px[i + 3] = Math.round(out[3] * 255);
  }
  return px;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size) {
  const rgba = render(size, size < 64 ? SMALL : LARGE);
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8 бит, RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}
function ico(sizes) {
  const images = sizes.map(png);
  const header = Buffer.alloc(6); header.writeUInt16LE(1, 2); header.writeUInt16LE(sizes.length, 4);
  let offset = 6 + 16 * sizes.length;
  const dir = sizes.map((s, i) => {
    const e = Buffer.alloc(16);
    e[0] = s >= 256 ? 0 : s; e[1] = s >= 256 ? 0 : s;
    e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6);
    e.writeUInt32LE(images[i].length, 8); e.writeUInt32LE(offset, 12);
    offset += images[i].length;
    return e;
  });
  return Buffer.concat([header, ...dir, ...images]);
}

// ---------------- Векторные картинки (SVG, Android) ----------------

const num = (v) => String(Number(v.toFixed(2)));
/** Рисунок с серединой в точке (middle, middle), увеличенный в scale раз: пути, концы градиентов, скругления. */
function vector(look, middle, scale) {
  const p = ([x, y]) => [middle + x * scale, middle + y * scale].map(num);
  const xy = (point) => p(point).join(',');
  return {
    petals: petals(look).map(({ corners, arcs }, i) => ({
      d: `M${xy(corners[0])}` + arcs.map(([r, , clockwise], k) => `A${num(r * scale)},${num(r * scale)} 0 0 ${clockwise ? 1 : 0} ${xy(corners[(k + 1) % 3])}`).join('') + 'z',
      from: p(corners[2]), to: p(corners[1]), colors: PETALS[i],
    })),
    play: `M${playCorners(look).map(xy).join('L')}z`,
    round: num(look.round * 2 * scale), playRound: num(look.playRound * 2 * scale),
  };
}

function svg() {
  const v = vector(LARGE, 128, 1), side = 256 - 2 * LARGE.margin;
  const stops = (list) => list.map(([o, c, a = 1]) => `<stop offset="${num(o)}" stop-color="${c}"${a < 1 ? ` stop-opacity="${a}"` : ''}/>`).join('');
  const tile = (fill) => `  <rect x="${LARGE.margin}" y="${LARGE.margin}" width="${side}" height="${side}" rx="${LARGE.corner}" fill="url(#${fill})"/>`;
  return [
    '<!-- Нарисовано программой desktop/tools/make-icons.js -->',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" stroke-linejoin="round">',
    `  <linearGradient id="tile" x2="0" y2="1">${stops(evenly(TILE))}</linearGradient>`,
    `  <radialGradient id="glow" gradientUnits="userSpaceOnUse" cx="128" cy="128" r="${LARGE.glow}">${stops(GLOW)}</radialGradient>`,
    ...v.petals.map((b, i) => `  <linearGradient id="p${i}" gradientUnits="userSpaceOnUse" x1="${b.from[0]}" y1="${b.from[1]}" x2="${b.to[0]}" y2="${b.to[1]}">${stops(evenly(b.colors))}</linearGradient>`),
    tile('tile'), tile('glow'),
    ...v.petals.map((b, i) => `  <path d="${b.d}" fill="url(#p${i})" stroke="url(#p${i})" stroke-width="${v.round}"/>`),
    `  <path d="${v.play}" fill="#fff" stroke="#fff" stroke-width="${v.playRound}"/>`,
    '</svg>', ''].join('\n');
}

/** Android: телефон сам вырезает из поля 108 × 108 круг или квадрат, поэтому фон и рисунок лежат отдельно. */
function android() {
  const scale = 0.325; // рисунок целиком помещается в круг, который телефон оставит видимым
  const v = vector(LARGE, 54, scale);
  const file = (body, ns = '') => ['<?xml version="1.0" encoding="utf-8"?>', '<!-- Нарисовано программой desktop/tools/make-icons.js -->',
    `<vector xmlns:android="http://schemas.android.com/apk/res/android"${ns}`,
    '    android:width="108dp" android:height="108dp" android:viewportWidth="108" android:viewportHeight="108">', ...body, '</vector>', ''].join('\n');
  const aapt = '\n    xmlns:aapt="http://schemas.android.com/aapt"';
  const hex = (c, a = 1) => `#${Math.round(a * 255).toString(16).padStart(2, '0').toUpperCase()}${c.slice(1)}`;
  const gradient = (name, attrs, stops) => [`        <aapt:attr name="android:${name}">`, `            <gradient ${attrs}>`,
    ...stops.map(([o, c, a]) => `                <item android:offset="${num(o)}" android:color="${hex(c, a)}" />`), '            </gradient>', '        </aapt:attr>'];
  const whole = 'android:pathData="M0,0h108v108h-108z"';
  const line = (b) => `android:startX="${b.from[0]}" android:startY="${b.from[1]}" android:endX="${b.to[0]}" android:endY="${b.to[1]}"`;
  const plain = (d, width) => `    <path android:pathData="${d}" android:fillColor="#FFFFFFFF" android:strokeColor="#FFFFFFFF" android:strokeWidth="${width}" android:strokeLineJoin="round" />`;
  return {
    'drawable/ic_launcher_background.xml': file([
      `    <path ${whole}>`, ...gradient('fillColor', 'android:startX="0" android:startY="18" android:endX="0" android:endY="90"', evenly(TILE)), '    </path>',
      `    <path ${whole}>`, ...gradient('fillColor', `android:type="radial" android:centerX="54" android:centerY="54" android:gradientRadius="${num(LARGE.glow * scale)}"`, GLOW), '    </path>'], aapt),
    'drawable/ic_launcher_foreground.xml': file([
      ...v.petals.flatMap((b) => [`    <path android:pathData="${b.d}" android:strokeWidth="${v.round}" android:strokeLineJoin="round">`,
        ...gradient('fillColor', line(b), evenly(b.colors)), ...gradient('strokeColor', line(b), evenly(b.colors)), '    </path>']),
      plain(v.play, v.playRound)], aapt),
    // Одноцветный значок: его показывают телефоны, на которых значки окрашены под обои.
    'drawable/ic_launcher_monochrome.xml': file([...v.petals.map((b) => plain(b.d, v.round)), plain(v.play, v.playRound)]),
  };
}

fs.writeFileSync(path.join(PUBLIC, 'icon.svg'), svg());
fs.writeFileSync(path.join(PUBLIC, 'icon-192.png'), png(192));
fs.writeFileSync(path.join(PUBLIC, 'icon-512.png'), png(512));
fs.writeFileSync(path.join(PUBLIC, 'icon.ico'), ico([16, 20, 24, 32, 40, 48, 64, 128, 256]));
for (const [name, text] of Object.entries(android())) fs.writeFileSync(path.join(ANDROID, name), text);
console.log('Значки сохранены:', PUBLIC, 'и', ANDROID);
