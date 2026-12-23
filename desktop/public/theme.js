'use strict';
// Темы окна; сами цвета — в style.css. Подключается до отрисовки страницы: окно сразу открывается в выбранной теме, без
// вспышки другой.
const theme = (() => {
  /** bar — цвет заголовка окна Windows (панель этой темы). */
  const LIST = [
    { id: 'coffee', name: 'Кофе и терракота', kind: 'тёмная', bar: '#2C2019' },
    { id: 'spruce', name: 'Ель и янтарь', kind: 'тёмная', bar: '#172B24' },
    { id: 'midnight', name: 'Полночь и лаванда', kind: 'тёмная', bar: '#1C1B2B' },
    { id: 'claude', name: 'Крем и терракота', kind: 'светлая', bar: '#F0EEE6' },
    { id: 'paper', name: 'Бумага и чернила', kind: 'светлая', bar: '#ECEEF2' },
  ];
  let current = LIST[0];

  function apply(id) {
    current = LIST.find((t) => t.id === id) || LIST[0];
    document.documentElement.dataset.theme = current.id;
    const bar = document.querySelector('meta[name="theme-color"]');
    if (bar) bar.content = current.bar;
  }

  function choose(id) {
    apply(id);
    try { localStorage.setItem('theme', current.id); } catch { /* не запомнится — не беда */ }
  }

  let saved = '';
  try { saved = localStorage.getItem('theme'); } catch { /* хранилище недоступно */ }
  apply(saved);
  return { LIST, choose, get current() { return current.id; } };
})();
