(function () {
  var SKIN_KEY = 'concierge-skin';
  var THEME_KEY = 'concierge-theme';
  var FONT_KEY = 'concierge-font';
  var SIZE_KEY = 'concierge-font-size';
  var FONT_LIST = [
    { id: 'system', name: '系统无衬线', sample: 'Inter / 系统默认' },
    { id: 'pingfang', name: '苹方 · 思源', sample: '柔和现代中文' },
    { id: 'yahei', name: '微软雅黑', sample: '清晰锐利中文' },
    { id: 'serif', name: '衬线阅读体', sample: '书卷长文排版' },
    { id: 'mono', name: '等宽代码体', sample: 'JetBrains Mono' },
  ];
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  function readSkin() {
    try {
      var q = new URLSearchParams(location.search).get('skin');
      if (q === 'amber') return 'amber';
      if (q === 'studio' || q === 'shadcn') return 'studio';
      var s = localStorage.getItem(SKIN_KEY);
      if (s === 'amber') return 'amber';
    } catch (e) {}
    return 'studio';
  }
  function readThemePref() {
    try {
      var t = localStorage.getItem(THEME_KEY);
      if (t === 'dark' || t === 'light' || t === 'auto') return t;
    } catch (e) {}
    return 'auto';
  }
  function readFont() {
    try {
      var f = localStorage.getItem(FONT_KEY);
      if (FONT_LIST.some(function (x) { return x.id === f; })) return f;
    } catch (e) {}
    return 'system';
  }
  function readFontSize() {
    try {
      var n = parseFloat(localStorage.getItem(SIZE_KEY));
      if (isFinite(n) && n >= 12 && n <= 18) return Math.round(n * 2) / 2;
    } catch (e) {}
    return 14;
  }
  function resolveTheme(pref) {
    if (pref === 'dark' || pref === 'light') return pref;
    return (mq && mq.matches) ? 'light' : 'dark';
  }
  function paintAppearance(skin, pref, font, size) {
    var f = font || readFont();
    var sz = typeof size === 'number' ? size : readFontSize();
    var resolved = resolveTheme(pref);
    document.documentElement.setAttribute('data-skin', skin);
    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.setAttribute('data-theme-pref', pref);
    document.documentElement.setAttribute('data-font', f);
    document.documentElement.style.setProperty('--font-size', sz + 'px');
    var sBtn = document.getElementById('skinToggle');
    if (sBtn) sBtn.textContent = skin === 'amber' ? '风格 · 琥珀' : '风格 · Studio';
    var tBtn = document.getElementById('railTheme');
    if (tBtn) {
      tBtn.title = '主题：' + (pref === 'auto' ? '跟随系统（' + (resolved === 'light' ? '浅色' : '深色') + '）' : (pref === 'light' ? '浅色' : '深色')) + '（点击切换）';
    }
    var skBtn = document.getElementById('railSkin');
    if (skBtn) {
      skBtn.title = '视觉风格：' + (skin === 'amber' ? 'Amber 控制台' : 'Studio 现代风') + '（点击切换）';
    }
    var tyBtn = document.getElementById('railType');
    if (tyBtn) {
      var fn = (FONT_LIST.find(function (x) { return x.id === f; }) || FONT_LIST[0]).name;
      tyBtn.title = '字体与字号：' + fn + ' · ' + sz + 'px（点击调节）';
    }
  }
  window.__FONT_OPTIONS = FONT_LIST;
  window.__getAppearance = function () {
    return { skin: readSkin(), themePref: readThemePref(), font: readFont(), fontSize: readFontSize() };
  };
  window.__setSkin = function (skin, silent) {
    var v = skin === 'amber' ? 'amber' : 'studio';
    try { localStorage.setItem(SKIN_KEY, v); } catch (e) {}
    paintAppearance(v, readThemePref(), readFont(), readFontSize());
    if (!silent && typeof savePrefsToServer === 'function') savePrefsToServer({ skin: v });
  };
  window.__setThemePref = function (pref, silent) {
    var v = (pref === 'dark' || pref === 'light') ? pref : 'auto';
    try { localStorage.setItem(THEME_KEY, v); } catch (e) {}
    paintAppearance(readSkin(), v, readFont(), readFontSize());
    if (!silent && typeof savePrefsToServer === 'function') savePrefsToServer({ themePref: v });
    return v;
  };
  window.__cycleTheme = function () {
    var cur = readThemePref();
    var next = cur === 'auto' ? 'light' : cur === 'light' ? 'dark' : 'auto';
    return window.__setThemePref(next);
  };
  window.__setFont = function (font, silent) {
    var v = FONT_LIST.some(function (x) { return x.id === font; }) ? font : 'system';
    try { localStorage.setItem(FONT_KEY, v); } catch (e) {}
    paintAppearance(readSkin(), readThemePref(), v, readFontSize());
    if (!silent && typeof savePrefsToServer === 'function') savePrefsToServer({ font: v });
    return v;
  };
  window.__setFontSize = function (size, silent) {
    var n = Math.min(18, Math.max(12, Math.round(Number(size) * 2) / 2 || 14));
    try { localStorage.setItem(SIZE_KEY, String(n)); } catch (e) {}
    paintAppearance(readSkin(), readThemePref(), readFont(), n);
    if (!silent && typeof savePrefsToServer === 'function') savePrefsToServer({ fontSize: n });
    return n;
  };
  paintAppearance(readSkin(), readThemePref(), readFont(), readFontSize());
  if (mq && mq.addEventListener) {
    mq.addEventListener('change', function () {
      if (readThemePref() === 'auto') paintAppearance(readSkin(), 'auto');
    });
  }
  addEventListener('DOMContentLoaded', function () {
    paintAppearance(readSkin(), readThemePref());
    var sBtn = document.getElementById('skinToggle');
    if (sBtn) sBtn.addEventListener('click', function () { window.__setSkin(readSkin() === 'amber' ? 'studio' : 'amber'); });
  });
})();
