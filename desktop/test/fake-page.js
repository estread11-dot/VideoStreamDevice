'use strict';
// Небольшая подделка страницы: окно программы (public/*.js) проверяется в тестах без браузера.

/** Элемент страницы: дети, свойства, события. Ползунок, как в браузере, не выходит за свои пределы и шаг. */
class El {
  constructor(tag, page) {
    Object.assign(this, { tag, page, kids: [], on: {}, dataset: {}, hidden: false, disabled: false, raw: '', parentNode: null });
    this.style = { setProperty: (name, value) => { this.style[name] = value; } };
    const names = new Set();
    this.classList = {
      add: (n) => { names.add(n); }, remove: (n) => { names.delete(n); }, contains: (n) => names.has(n),
      toggle: (n, on = !names.has(n)) => { if (on) names.add(n); else names.delete(n); return on; },
    };
  }
  append(...kids) {
    for (const k of kids) {
      if (k instanceof El) {
        if (k.parentNode) k.parentNode.kids = k.parentNode.kids.filter((x) => x !== k);
        k.parentNode = this;
      }
      this.kids.push(k);
    }
  }
  replaceChildren(...kids) {
    for (const k of this.kids) if (k instanceof El) k.parentNode = null;
    this.kids = [];
    this.append(...kids);
  }
  setAttribute(k, v) { this[k] = k === 'hidden' ? true : v; }
  removeAttribute(k) { delete this[k]; }
  addEventListener(type, fn) { (this.on[type] ??= []).push(fn); }
  contains(e) { return e === this || this.kids.some((k) => k instanceof El && k.contains(e)); }
  get children() { return this.kids.filter((k) => k instanceof El); }
  get textContent() { return this.kids.map((k) => (k instanceof El ? k.textContent : k)).join(''); }
  set textContent(t) { this.replaceChildren(t); }
  get value() { return this.raw; }
  set value(v) {
    if (this.type !== 'range') { this.raw = String(v); return; }
    const [lo, hi, step] = [this.min, this.max, this.step].map(Number);
    this.raw = String(Number(Math.min(hi, lo + Math.round((Math.max(lo, Number(v)) - lo) / step) * step).toFixed(6)));
  }
  /** Событие: сначала его видит документ, потом сам элемент. */
  fire(type, details) {
    const event = { type, target: this, currentTarget: this, preventDefault() { this.defaultPrevented = true; }, ...details };
    for (const fn of [...((this.page && this.page.on[type]) || []), ...(this.on[type] || [])]) fn(event);
    if (this['on' + type]) this['on' + type](event);
    return event;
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
class Canvas extends El {
  getContext() {
    this.g ??= { font: '', measureText: (s) => ({ width: s.length * 0.6 * parseFloat(/([\d.]+)px/.exec(this.g.font)[1]) }) };
    for (const f of ['fillText', 'strokeText', 'setTransform', 'fillRect', 'clearRect', 'translate', 'scale', 'rotate', 'drawImage', 'save', 'restore',
      'beginPath', 'roundRect', 'clip']) this.g[f] ??= () => {};
    return this.g;
  }
  toDataURL() { return 'data:image/png;base64,AAAA'; }
}

module.exports = { El, Canvas };
