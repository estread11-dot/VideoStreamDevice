'use strict';
// QR-код без сторонних библиотек: ровно то, что нужно окну, — короткий текст из знаков 0–9 A–Z пробел $%*+-./:
// (режим «буквы и цифры»), коррекция ошибок M, размеры 1–6. Больше для адреса компьютера не требуется.

const qrCode = (() => {
  const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
  /** По размеру кода: [блоков, байтов данных в блоке, байтов коррекции в блоке]. */
  const SIZES = [null, [1, 16, 10], [1, 28, 16], [1, 44, 26], [2, 32, 18], [2, 43, 24], [4, 27, 16]];

  // Поле Галуа GF(256) с многочленом x⁸+x⁴+x³+x²+1 — в нём считаются байты коррекции.
  const EXP = [], LOG = [];
  for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x > 255) x ^= 0x11d; }
  const mul = (a, b) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);

  /** Байты коррекции Рида — Соломона: остаток от деления данных на образующий многочлен. */
  function correction(data, count) {
    let gen = [1];
    for (let i = 0; i < count; i++) {
      const next = [...gen, 0];
      gen.forEach((g, k) => { next[k + 1] ^= mul(g, EXP[i]); });
      gen = next;
    }
    const rest = [...data, ...new Array(count).fill(0)];
    for (let i = 0; i < data.length; i++) {
      const f = rest[i];
      if (f) gen.forEach((g, k) => { rest[i + k] ^= mul(g, f); });
    }
    return rest.slice(data.length);
  }

  /** Текст → байты кода: данные и коррекция, вперемешку по блокам. */
  function codewords(text, version) {
    const [blocks, size, ec] = SIZES[version];
    const total = blocks * size * 8;
    let bits = '';
    const put = (value, length) => { bits += value.toString(2).padStart(length, '0'); };
    put(0b0010, 4);
    put(text.length, 9);
    for (let i = 0; i < text.length; i += 2) {
      const a = CHARS.indexOf(text[i]);
      if (i + 1 < text.length) put(a * 45 + CHARS.indexOf(text[i + 1]), 11); else put(a, 6);
    }
    if (bits.length > total) return null;
    bits += '0'.repeat(Math.min(4, total - bits.length));
    bits += '0'.repeat((8 - bits.length % 8) % 8);
    const bytes = bits.match(/.{8}/g).map((b) => parseInt(b, 2));
    for (let i = 0; bytes.length < blocks * size; i++) bytes.push(i % 2 ? 0x11 : 0xec);
    const data = Array.from({ length: blocks }, (_, i) => bytes.slice(i * size, (i + 1) * size));
    const fix = data.map((d) => correction(d, ec));
    const out = [];
    for (let i = 0; i < size; i++) for (const d of data) out.push(d[i]);
    for (let i = 0; i < ec; i++) for (const f of fix) out.push(f[i]);
    return out;
  }

  const MASKS = [
    (r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => (r * c) % 2 + (r * c) % 3 === 0,
    (r, c) => ((r * c) % 2 + (r * c) % 3) % 2 === 0, (r, c) => ((r + c) % 2 + (r * c) % 3) % 2 === 0,
  ];

  /** Сведения о маске и уровне коррекции (M = 00) с собственной защитой BCH(15, 5). */
  function formatBits(mask) {
    let rest = mask << 10;
    for (let i = 14; i >= 10; i--) if (rest & (1 << i)) rest ^= 0x537 << (i - 10);
    return ((mask << 10) | rest) ^ 0x5412;
  }

  function build(words, version, mask) {
    const n = version * 4 + 17;
    const grid = Array.from({ length: n }, () => new Array(n).fill(null)); // null — место для данных
    const set = (r, c, v) => { if (r >= 0 && c >= 0 && r < n && c < n) grid[r][c] = v; };
    for (const [r0, c0] of [[3, 3], [3, n - 4], [n - 4, 3]]) { // три больших квадрата с белой каймой
      for (let r = -4; r <= 4; r++) for (let c = -4; c <= 4; c++) { const d = Math.max(Math.abs(r), Math.abs(c)); set(r0 + r, c0 + c, d !== 2 && d !== 4); }
    }
    if (version > 1) for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) set(n - 7 + r, n - 7 + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
    for (let i = 8; i < n - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
    const f = formatBits(mask);
    for (let i = 0; i < 15; i++) {
      const v = ((f >> i) & 1) === 1;
      if (i < 6) set(i, 8, v); else if (i < 8) set(i + 1, 8, v); else set(n - 15 + i, 8, v);
      if (i < 8) set(8, n - 1 - i, v); else if (i === 8) set(8, 7, v); else set(8, 14 - i, v);
    }
    set(n - 8, 8, true);
    let bit = 0;
    for (let right = n - 1, up = true; right > 0; right -= 2, up = !up) { // змейкой, полосами по два столбца
      if (right === 6) right = 5;
      for (let i = 0; i < n; i++) for (const c of [right, right - 1]) {
        const r = up ? n - 1 - i : i;
        if (grid[r][c] !== null) continue;
        const v = bit < words.length * 8 && ((words[bit >> 3] >> (7 - (bit & 7))) & 1) === 1;
        bit++;
        grid[r][c] = v !== MASKS[mask](r, c);
      }
    }
    return grid;
  }

  /** Насколько рисунок неудобен для чтения (правила стандарта): длинные полосы, квадраты 2×2, ложные «углы», перекос чёрного. */
  function penalty(grid) {
    const n = grid.length;
    let sum = 0;
    for (const lines of [grid, grid.map((_, c) => grid.map((row) => row[c]))]) for (const line of lines) {
      const s = line.map((v) => (v ? '1' : '0')).join('');
      for (const run of s.match(/0{5,}|1{5,}/g) || []) sum += run.length - 2;
      for (const sign of ['10111010000', '00001011101']) for (let i = s.indexOf(sign); i >= 0; i = s.indexOf(sign, i + 1)) sum += 40;
    }
    for (let r = 1; r < n; r++) for (let c = 1; c < n; c++) if (grid[r][c] === grid[r - 1][c] && grid[r][c] === grid[r][c - 1] && grid[r][c] === grid[r - 1][c - 1]) sum += 3;
    const dark = grid.flat().filter(Boolean).length / (n * n);
    return sum + Math.floor(Math.abs(dark * 20 - 10)) * 10;
  }

  /** @return строки кода (true — чёрный модуль) или null, если текст слишком длинный или в нём чужие знаки. */
  function matrix(text) {
    if (!text || [...text].some((ch) => !CHARS.includes(ch))) return null;
    for (let version = 1; version < SIZES.length; version++) {
      const words = codewords(text, version);
      if (!words) continue;
      return MASKS.map((_, mask) => build(words, version, mask)).map((g) => [penalty(g), g]).sort((a, b) => a[0] - b[0])[0][1];
    }
    return null;
  }

  /** Контур для <path>: чёрные модули; вокруг нужны ещё 4 модуля белого поля. */
  const outline = (grid) => grid.map((row, r) => row.map((v, c) => (v ? `M${c + 4} ${r + 4}h1v1h-1z` : '')).join('')).join('');

  return { matrix, outline };
})();
if (typeof module !== 'undefined') module.exports = qrCode;
