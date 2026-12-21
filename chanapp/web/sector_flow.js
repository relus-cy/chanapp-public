/* A 股板块盘中实时资金流向前端模块（独立视图：东方财富 / 新浪财经双源隔离切换）。
 *
 * - 纯计算、降采样、Y 轴刻度与右侧标签防重叠布局在 core 中，可直接由 Node.js 单测导入；
 * - 浏览器端暴露 window.ChanSectorFlow，供 app.js / market_volume.js 协同三视图切换、会话同步与主题重绘；
 * - demo 模式下不发任何 /api/sector-flow 请求；real 模式下仅在当前视图可见且 A 股开市时自动轮询。
 */
(function (root) {
  'use strict';

  var SLOTS = [];
  for (var m = 9 * 60 + 30; m <= 11 * 60 + 30; m++) {
    SLOTS.push(String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'));
  }
  for (var m2 = 13 * 60 + 1; m2 <= 15 * 60; m2++) {
    SLOTS.push(String(Math.floor(m2 / 60)).padStart(2, '0') + ':' + String(m2 % 60).padStart(2, '0'));
  }

  var PREFS_STORAGE_KEY = 'chanapp-sf-prefs';
  var STOCKS_CACHE_MS = 60000;
  var SOURCE_CATEGORIES = {
    eastmoney: [
      { id: 'industry', label: '全部行业' },
      { id: 'industry_l1', label: '一级行业' },
      { id: 'concept', label: '概念板块' },
    ],
    sina: [
      { id: 'industry', label: '新浪行业' },
      { id: 'concept', label: '概念板块' },
      { id: 'zjh', label: '证监会行业' },
    ],
  };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function fmtSignedYi(v, dec) {
    if (v == null || !isFinite(v)) return '--';
    var d = dec == null ? 2 : dec;
    var sign = v > 0 ? '+' : (v < 0 ? '-' : '');
    return sign + Math.abs(v).toFixed(d) + '亿';
  }

  function fmtValNum(v) {
    if (v == null || !isFinite(v)) return '--';
    return v.toFixed(2);
  }

  function fmtPct(v) {
    if (v == null || !isFinite(v)) return '--';
    return (v > 0 ? '+' : (v < 0 ? '-' : '')) + Math.abs(v).toFixed(2) + '%';
  }

  function formatChartTitle(tradeDate) {
    if (typeof tradeDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
      var mm = parseInt(tradeDate.slice(5, 7), 10);
      var dd = parseInt(tradeDate.slice(8, 10), 10);
      return mm + '月' + dd + '日盘中资金流向';
    }
    return '盘中资金流向';
  }

  function downsamplePoints(points, stepMinutes) {
    if (!Array.isArray(points) || !points.length) return [];
    var clean = points
      .filter(function (p) { return Array.isArray(p) && p.length >= 2 && isFinite(p[0]) && isFinite(p[1]); })
      .map(function (p) { return [Math.round(p[0]), Number(p[1])]; })
      .sort(function (a, b) { return a[0] - b[0]; });
    if (!clean.length) return [];
    if (!stepMinutes || stepMinutes <= 1 || clean.length <= 2) return clean;
    var out = [];
    var lastIdx = clean[clean.length - 1][0];
    for (var i = 0; i < clean.length; i++) {
      var pt = clean[i];
      if (i === 0 || pt[0] === lastIdx || pt[0] % stepMinutes === 0) {
        out.push(pt);
      }
    }
    return out;
  }

  function valueAtSlot(points, slotIdx) {
    if (!Array.isArray(points) || !points.length || slotIdx == null) return null;
    if (slotIdx < points[0][0]) return null;
    var val = points[0][1];
    for (var i = 0; i < points.length; i++) {
      if (points[i][0] <= slotIdx) val = points[i][1];
      else break;
    }
    return val;
  }

  function niceStep(span) {
    var rough = Math.max(span, 0.5) / 6;
    var mag = Math.pow(10, Math.floor(Math.log10(rough)));
    var norm = rough / mag;
    var step = norm <= 1 ? 1 : (norm <= 2 ? 2 : (norm <= 5 ? 5 : 10));
    return step * mag;
  }

  function computeYBounds(seriesList) {
    var minV = 0;
    var maxV = 0;
    (seriesList || []).forEach(function (s) {
      (s.points || []).forEach(function (pt) {
        if (pt[1] < minV) minV = pt[1];
        if (pt[1] > maxV) maxV = pt[1];
      });
    });
    if (minV === 0 && maxV === 0) {
      return { min: -10, max: 10, step: 5, ticks: [-10, -5, 0, 5, 10] };
    }
    var padTop = Math.max((maxV - minV) * 0.08, 0.5);
    var padBot = Math.max((maxV - minV) * 0.08, 0.5);
    var step = niceStep((maxV + padTop) - (minV - padBot));
    var niceMax = Math.max(step, Math.ceil((maxV + padTop * 0.5) / step) * step);
    var niceMin = Math.min(-step, Math.floor((minV - padBot * 0.5) / step) * step);
    // 防止单侧几乎没有数据时另一侧浪费过多空间
    if (maxV <= 0) niceMax = step;
    if (minV >= 0) niceMin = -step;
    var ticks = [];
    for (var v = niceMin; v <= niceMax + step * 0.001; v += step) {
      ticks.push(Number(v.toFixed(4)));
    }
    return { min: niceMin, max: niceMax, step: step, ticks: ticks };
  }

  function layoutRightLabels(items, minY, maxY, minGap) {
    if (!Array.isArray(items) || !items.length) return [];
    var gap = minGap || 21;
    // 先按净流入从高到低排（即 Y 从上到下），保持榜单顺序与视觉一致
    var sorted = items.slice().sort(function (a, b) {
      if (b.val !== a.val) return b.val - a.val;
      return String(a.code).localeCompare(String(b.code));
    });
    var usable = Math.max(1, maxY - minY);
    var effGap = sorted.length > 1 ? Math.min(gap, usable / (sorted.length - 1)) : gap;
    var placed = sorted.map(function (it) {
      return Object.assign({}, it, { y: Math.max(minY, Math.min(maxY, it.rawY)) });
    });
    // 正向推开重叠
    for (var i = 1; i < placed.length; i++) {
      if (placed[i].y - placed[i - 1].y < effGap) {
        placed[i].y = placed[i - 1].y + effGap;
      }
    }
    // 底部回拉防出界
    if (placed[placed.length - 1].y > maxY) {
      placed[placed.length - 1].y = maxY;
      for (var j = placed.length - 2; j >= 0; j--) {
        if (placed[j + 1].y - placed[j].y < effGap) {
          placed[j].y = placed[j + 1].y - effGap;
        }
      }
    }
    // 顶部二次兜底
    if (placed[0].y < minY) {
      placed[0].y = minY;
      for (var k = 1; k < placed.length; k++) {
        if (placed[k].y - placed[k - 1].y < effGap) {
          placed[k].y = placed[k - 1].y + effGap;
        }
      }
    }
    return placed;
  }

  function pickLineColor(val, rankIdx, isDark) {
    var posLight = ['#d63f33', '#c8553d', '#d97736', '#c96a2b', '#b85042', '#cc7a40', '#b8623b', '#c4833b'];
    var posDark = ['#df4b3e', '#e0674c', '#e5884a', '#d87d42', '#cc5d51', '#d98e52', '#cf744c', '#d89b4f'];
    var negLight = ['#2e8ca3', '#2d8a7e', '#3a7ca5', '#3e8e7e', '#468299', '#388e6c', '#4c7c9e', '#518c7d'];
    var negDark = ['#3aa6b9', '#3ea698', '#4d98c4', '#4ead9b', '#5b9db5', '#4cb088', '#6396ba', '#67aa98'];
    var pal = val >= 0 ? (isDark ? posDark : posLight) : (isDark ? negDark : negLight);
    return pal[Math.abs(rankIdx || 0) % pal.length];
  }

  function sortTableRows(rows, sortBy, sortDir) {
    var dir = sortDir === 'asc' ? 1 : -1;
    var key = sortBy || 'net';
    return (rows || []).slice().sort(function (a, b) {
      var va = a && a[key];
      var vb = b && b[key];
      if (va == null && vb == null) return String(a.code).localeCompare(String(b.code));
      if (va == null) return 1;
      if (vb == null) return -1;
      if (va !== vb) return (va - vb) * dir;
      return String(a.code).localeCompare(String(b.code));
    });
  }

  function filterTableRows(data, tab, query, pinnedList) {
    if (!data) return [];
    var pinnedSet = {};
    (pinnedList || []).forEach(function (c) { pinnedSet[c] = true; });
    var map = {};
    function addAll(arr) {
      (arr || []).forEach(function (r) { if (r && r.code && !map[r.code]) map[r.code] = r; });
    }
    var list = [];
    if (tab === 'inflow') {
      list = (data.top_inflow || []).slice();
    } else if (tab === 'outflow') {
      list = (data.top_outflow || []).slice();
    } else if (tab === 'pinned') {
      addAll(data.pinned_rows);
      addAll(data.top_inflow);
      addAll(data.top_outflow);
      addAll(data.catalog);
      Object.keys(pinnedSet).forEach(function (c) {
        if (map[c]) list.push(map[c]);
      });
    } else {
      addAll(data.top_inflow);
      addAll(data.top_outflow);
      addAll(data.pinned_rows);
      addAll(data.catalog);
      list = Object.keys(map).map(function (c) { return map[c]; });
    }
    var q = String(query || '').trim().toLowerCase();
    if (q) {
      list = list.filter(function (r) {
        return String(r.name || '').toLowerCase().indexOf(q) >= 0 ||
          String(r.code || '').toLowerCase().indexOf(q) >= 0;
      });
    }
    return list;
  }

  var core = {
    SLOTS: SLOTS,
    SOURCE_CATEGORIES: SOURCE_CATEGORIES,
    fmtSignedYi: fmtSignedYi,
    fmtValNum: fmtValNum,
    fmtPct: fmtPct,
    formatChartTitle: formatChartTitle,
    downsamplePoints: downsamplePoints,
    valueAtSlot: valueAtSlot,
    computeYBounds: computeYBounds,
    layoutRightLabels: layoutRightLabels,
    pickLineColor: pickLineColor,
    sortTableRows: sortTableRows,
    filterTableRows: filterTableRows,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = core;
    return;
  }

  // ---------- Browser UI Controller ----------

  var st = {
    initialized: false,
    view: 'stock',          // 'stock' | 'sector-flow'
    sessionKnown: false,
    demo: false,
    cnOpen: false,
    source: 'eastmoney',    // 'eastmoney' | 'sina'
    category: 'industry',
    topN: 5,                // 5 | 10
    pinnedByScope: {},      // 'source:category' -> [code, ...]
    dataByScope: {},        // 'source:category' -> payload
    stocksByKey: {},        // 'source:category:code' -> { ts, loading, error, data }
    expandedCode: null,     // 明细表中当前展开个股前 3 的板块代码
    loading: false,
    error: null,
    selectedCode: null,     // 点击锁定的板块代码
    hoverCode: null,        // 悬停高亮的板块代码
    hoverSlot: null,        // 悬停时间槽位
    tableTab: 'all',        // 'all' | 'inflow' | 'outflow' | 'pinned'
    tableQuery: '',
    sortBy: 'net',
    sortDir: 'desc',
    countdown: 60,
    backfillTimer: null,
    hooks: {},
  };

  function el(id) { return document.getElementById(id); }

  function scopeKey(src, cat) {
    return (src || st.source) + ':' + (cat || st.category);
  }

  function currentPinned() {
    var arr = st.pinnedByScope[scopeKey()];
    return Array.isArray(arr) ? arr : [];
  }

  function isPinned(code) {
    return currentPinned().indexOf(code) >= 0;
  }

  function currentData() {
    return st.dataByScope[scopeKey()] || null;
  }

  function pollSeconds() {
    return st.source === 'sina' ? 30 : 60;
  }

  function loadStorage(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) { return fallback; }
  }

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({
        source: st.source,
        category: st.category,
        topN: st.topN,
        pinnedByScope: st.pinnedByScope,
      }));
    } catch (_) {}
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function ensureValidCategory() {
    var cats = SOURCE_CATEGORIES[st.source] || SOURCE_CATEGORIES.eastmoney;
    if (!cats.some(function (c) { return c.id === st.category; })) {
      st.category = cats[0].id;
    }
  }

  function syncNavAndBody() {
    var isActive = st.view === 'sector-flow';
    document.body.classList.toggle('view-sector-flow', isActive);
    var header = el('sfHeader');
    var view = el('sectorFlowView');
    if (header) header.hidden = !isActive;
    if (view) view.hidden = !isActive;
    var navSf = el('navSectorFlow');
    if (navSf) {
      navSf.classList.toggle('active', isActive);
      navSf.setAttribute('aria-current', isActive ? 'page' : 'false');
    }
    var navStock = el('navStock');
    var isMarket = document.body.classList.contains('view-market');
    if (navStock) {
      var stockOn = !isActive && !isMarket;
      navStock.classList.toggle('active', stockOn);
      navStock.setAttribute('aria-current', stockOn ? 'page' : 'false');
    }
  }

  function leave() {
    if (st.view !== 'sector-flow') return;
    st.view = 'stock';
    if (st.backfillTimer) { clearTimeout(st.backfillTimer); st.backfillTimer = null; }
    syncNavAndBody();
  }

  function setView(view, opts) {
    if (view !== 'stock' && view !== 'sector-flow') return;
    if (view === 'sector-flow' && typeof root.ChanMarketVolume !== 'undefined' && root.ChanMarketVolume && root.ChanMarketVolume.leave) {
      root.ChanMarketVolume.leave();
    }
    st.view = view;
    if (!(opts && opts.skipHash)) {
      try {
        if (view === 'sector-flow') {
          if (location.hash !== '#sector-flow') history.replaceState(null, '', '#sector-flow');
        } else if (location.hash === '#sector-flow') {
          history.replaceState(null, '', location.pathname + location.search);
        }
      } catch (_) {}
    }
    syncNavAndBody();
    if (view === 'sector-flow') {
      syncHeaderControls();
      if (st.sessionKnown && !st.demo && !currentData() && !st.loading) {
        fetchData(false);
      } else {
        render();
      }
    } else if (st.hooks.onReturnStock) {
      st.hooks.onReturnStock();
    }
  }

  function syncHeaderControls() {
    ensureValidCategory();
    var srcSeg = el('sfSourceSeg');
    if (srcSeg) {
      srcSeg.querySelectorAll('button').forEach(function (b) {
        b.classList.toggle('active', b.dataset.source === st.source);
      });
    }
    var catSeg = el('sfCategorySeg');
    if (catSeg) {
      var cats = SOURCE_CATEGORIES[st.source] || [];
      catSeg.innerHTML = cats.map(function (c) {
        return '<button type="button" data-category="' + esc(c.id) + '"' +
          (c.id === st.category ? ' class="active"' : '') + '>' + esc(c.label) + '</button>';
      }).join('');
    }
    var topSeg = el('sfTopSeg');
    if (topSeg) {
      topSeg.querySelectorAll('button').forEach(function (b) {
        b.classList.toggle('active', Number(b.dataset.top) === st.topN);
      });
    }
  }

  function scheduleBackfillPoll(body) {
    if (st.backfillTimer) { clearTimeout(st.backfillTimer); st.backfillTimer = null; }
    if (!body || !body.backfill_pending || st.view !== 'sector-flow' || st.demo) return;
    st.backfillTimer = setTimeout(function () {
      st.backfillTimer = null;
      if (st.view === 'sector-flow' && !document.hidden && !st.loading) {
        fetchData(false);
      }
    }, 5000);
  }

  function fetchData(force) {
    if (st.demo || st.loading) return Promise.resolve();
    ensureValidCategory();
    st.loading = true;
    var reqSource = st.source;
    var reqCat = st.category;
    var reqKey = scopeKey(reqSource, reqCat);
    var refreshBtn = el('sfRefreshBtn');
    if (refreshBtn) refreshBtn.disabled = true;

    var params = new URLSearchParams({
      source: reqSource,
      category: reqCat,
      top: String(st.topN),
    });
    var pinned = st.pinnedByScope[reqKey];
    if (Array.isArray(pinned) && pinned.length) {
      params.set('pinned', pinned.join(','));
    }
    if (force) params.set('force', '1');

    return fetch('/api/sector-flow?' + params.toString(), { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (body) {
        if (body && body.mode === 'demo') {
          st.demo = true;
          st.error = null;
          return;
        }
        st.dataByScope[reqKey] = body;
        st.error = null;
        st.countdown = pollSeconds();
        if (reqKey === scopeKey()) {
          scheduleBackfillPoll(body);
        }
      })
      .catch(function (err) {
        st.error = err && err.message ? err.message : '拉取失败';
      })
      .then(function () {
        st.loading = false;
        if (refreshBtn) refreshBtn.disabled = false;
        render();
      });
  }

  function togglePin(code) {
    if (!code) return;
    var key = scopeKey();
    var arr = currentPinned().slice();
    var idx = arr.indexOf(code);
    var added = false;
    if (idx >= 0) {
      arr.splice(idx, 1);
    } else {
      if (arr.length >= 10) arr.shift();
      arr.push(code);
      added = true;
    }
    st.pinnedByScope[key] = arr;
    savePrefs();
    var data = currentData();
    var needFetch = added && data && (!data.series || !data.series[code]);
    render();
    if (needFetch && !st.demo) {
      fetchData(false);
    }
  }

  function buildPlottedSeries(data) {
    if (!data || !data.series) return [];
    var rowMap = {};
    (data.top_inflow || []).forEach(function (r) { rowMap[r.code] = r; });
    (data.top_outflow || []).forEach(function (r) { rowMap[r.code] = r; });
    (data.pinned_rows || []).forEach(function (r) { rowMap[r.code] = r; });
    var pinned = currentPinned();
    var list = [];
    var posRank = 0;
    var negRank = 0;
    var isDark = document.documentElement.dataset.theme === 'dark';

    // 按当前净流入从高到低排，使颜色阶梯与榜单层次一致
    var codes = Object.keys(data.series);
    codes.sort(function (a, b) {
      var ra = rowMap[a], rb = rowMap[b];
      var va = ra ? ra.net : 0, vb = rb ? rb.net : 0;
      if (vb !== va) return vb - va;
      return a.localeCompare(b);
    });

    codes.forEach(function (code) {
      var s = data.series[code];
      var row = rowMap[code];
      if (!s || !s.points || !s.points.length) return;
      var pts = downsamplePoints(s.points, 1);
      if (!pts.length) return;
      var latestVal = row ? row.net : pts[pts.length - 1][1];
      var rankIdx = latestVal >= 0 ? posRank++ : negRank++;
      list.push({
        code: code,
        name: s.name || (row && row.name) || code,
        row: row || null,
        points: pts,
        rawPoints: s.points,
        latestVal: latestVal,
        lastSlot: pts[pts.length - 1][0],
        pinned: pinned.indexOf(code) >= 0,
        backfilled: !!s.backfilled,
        color: pickLineColor(latestVal, rankIdx, isDark),
      });
    });
    return list;
  }

  function resolveFocusCode(seriesList) {
    if (!seriesList.length) return null;
    var codes = {};
    seriesList.forEach(function (s) { codes[s.code] = true; });
    if (st.hoverCode && codes[st.hoverCode]) return st.hoverCode;
    if (st.selectedCode && codes[st.selectedCode]) return st.selectedCode;
    // 默认聚焦第一个星标板块，否则净流入第一名
    for (var i = 0; i < seriesList.length; i++) {
      if (seriesList[i].pinned) return seriesList[i].code;
    }
    return seriesList[0].code;
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    var rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function drawChart(data, seriesList) {
    var canvas = el('sfCanvas');
    if (!canvas || !data) return;
    var rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    var dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    var W = rect.width;
    var H = rect.height;
    var isDark = document.documentElement.dataset.theme === 'dark';
    var cPanel = cssVar('--panel') || (isDark ? '#111318' : '#ffffff');
    var cFg = cssVar('--fg') || (isDark ? '#d7d9dd' : '#20242b');
    var cDim = cssVar('--dim') || (isDark ? '#959aa1' : '#565c66');
    var cFaint = cssVar('--faint') || (isDark ? '#7d8289' : '#6a7079');
    var cLine = cssVar('--line') || 'rgba(0,0,12,.09)';
    var cLine2 = cssVar('--line2') || 'rgba(0,0,12,.18)';
    var cUp = cssVar('--up') || '#d63f33';
    var cDown = cssVar('--down') || '#2e8ca3';
    var cGold = cssVar('--gold') || '#7d5f0c';
    var cMono = cssVar('--mono') || 'monospace';

    ctx.clearRect(0, 0, W, H);

    var rightMargin = W < 640 ? 156 : 216;
    var pad = { left: 74, right: rightMargin, top: 18, bottom: 34 };
    var pw = Math.max(120, W - pad.left - pad.right);
    var ph = Math.max(120, H - pad.top - pad.bottom);

    var bounds = computeYBounds(seriesList);
    var totalSlots = SLOTS.length;

    // 动态 X 轴视口：早盘/午盘前曲线自然占满画布主体（短引导线贴近末点，复刻参考图比例），午后自然延展至 15:00
    var maxSlot = Math.max(data.minute_idx || 0, 1);
    seriesList.forEach(function (s) {
      if (s.lastSlot > maxSlot) maxSlot = s.lastSlot;
    });
    var xSpanSlots = maxSlot < 120
      ? Math.min(130, Math.max(60, maxSlot + 16))
      : (maxSlot < 210 ? Math.min(totalSlots - 1, maxSlot + 24) : (totalSlots - 1));
    function xOf(idx) {
      return pad.left + (Math.max(0, Math.min(xSpanSlots, idx)) / xSpanSlots) * pw;
    }
    function yOf(val) {
      var ratio = (val - bounds.min) / Math.max(1e-6, bounds.max - bounds.min);
      return pad.top + ph - ratio * ph;
    }

    var yZero = yOf(0);

    // 1) 正负区域淡底色（复刻参考图红绿半区视觉锚定）
    ctx.save();
    ctx.fillStyle = isDark ? 'rgba(223, 75, 62, 0.065)' : 'rgba(214, 63, 51, 0.042)';
    ctx.fillRect(pad.left, pad.top, pw, Math.max(0, yZero - pad.top));
    ctx.fillStyle = isDark ? 'rgba(58, 166, 185, 0.065)' : 'rgba(46, 140, 163, 0.045)';
    ctx.fillRect(pad.left, yZero, pw, Math.max(0, (pad.top + ph) - yZero));
    ctx.restore();

    // 2) 水平与垂直网格线
    ctx.font = '11px ' + cMono;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    bounds.ticks.forEach(function (tv) {
      var yy = yOf(tv);
      var isZero = Math.abs(tv) < 1e-6;
      ctx.save();
      ctx.strokeStyle = isZero ? cDim : cLine;
      ctx.lineWidth = isZero ? 1.15 : 1;
      if (isZero) ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(pad.left, yy);
      ctx.lineTo(pad.left + pw, yy);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = isZero ? cFg : cFaint;
      var lbl = (Math.abs(tv) < 1e-6 ? '0' : (Math.abs(tv - Math.round(tv)) < 1e-4 ? String(Math.round(tv)) : tv.toFixed(1))) + '亿';
      ctx.fillText(lbl, pad.left - 8, yy);
    });

    var allXTicks = [
      { idx: 0, label: '09:30' },
      { idx: 30, label: '10:00' },
      { idx: 60, label: '10:30' },
      { idx: 90, label: '11:00' },
      { idx: 120, label: '11:30/13:00' },
      { idx: 180, label: '14:00' },
      { idx: 240, label: '15:00' },
    ];
    var xTicks = allXTicks.filter(function (tk) {
      if (tk.idx > xSpanSlots) return false;
      if (xSpanSlots > 150 && (tk.idx === 30 || tk.idx === 90)) return false;
      return true;
    });
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    xTicks.forEach(function (tk) {
      var xx = xOf(tk.idx);
      ctx.strokeStyle = cLine;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(xx, pad.top);
      ctx.lineTo(xx, pad.top + ph);
      ctx.stroke();
      ctx.fillStyle = cFaint;
      ctx.fillText(tk.label, xx, pad.top + ph + 8);
    });

    // 3) 确定聚焦板块与悬停时刻
    var focusCode = resolveFocusCode(seriesList);
    var focusSeries = null;
    seriesList.forEach(function (s) { if (s.code === focusCode) focusSeries = s; });

    // 4) Pass 1: 背景非聚焦曲线（纤细半透，避免 Spaghetti 杂乱）
    seriesList.forEach(function (s) {
      if (s.code === focusCode) return;
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.fillStyle = s.color;
      ctx.globalAlpha = s.pinned ? (isDark ? 0.56 : 0.48) : (isDark ? 0.34 : 0.28);
      ctx.lineWidth = s.pinned ? 1.5 : 1.15;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      if (s.points.length === 1) {
        ctx.beginPath();
        ctx.arc(xOf(s.points[0][0]), yOf(s.points[0][1]), 3, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        for (var i = 0; i < s.points.length; i++) {
          var px = xOf(s.points[i][0]);
          var py = yOf(s.points[i][1]);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }
      ctx.restore();
    });

    // 5) Pass 2: 聚焦曲线（高饱和粗线 + 端点高亮）
    if (focusSeries) {
      var fColor = focusSeries.latestVal >= 0 ? cUp : cDown;
      ctx.save();
      ctx.strokeStyle = fColor;
      ctx.fillStyle = fColor;
      ctx.lineWidth = 2.6;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      if (focusSeries.points.length === 1) {
        ctx.beginPath();
        ctx.arc(xOf(focusSeries.points[0][0]), yOf(focusSeries.points[0][1]), 4.5, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        for (var fi = 0; fi < focusSeries.points.length; fi++) {
          var fx = xOf(focusSeries.points[fi][0]);
          var fy = yOf(focusSeries.points[fi][1]);
          if (fi === 0) ctx.moveTo(fx, fy);
          else ctx.lineTo(fx, fy);
        }
        ctx.stroke();
        var fLast = focusSeries.points[focusSeries.points.length - 1];
        ctx.beginPath();
        ctx.arc(xOf(fLast[0]), yOf(fLast[1]), 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // 6) 右侧防重叠标签胶囊 + 虚线引导线 + ★ 星标（始终锚定最新末点，悬停时间由左侧胶囊与浮卡读出，避免引导线交叉）
    var activeSlot = st.hoverSlot != null ? st.hoverSlot : null;
    var labelInputs = seriesList.map(function (s) {
      var lastPt = s.points[s.points.length - 1];
      return {
        code: s.code,
        name: s.name,
        val: s.latestVal,
        latestVal: s.latestVal,
        endX: xOf(lastPt[0]),
        endY: yOf(lastPt[1]),
        rawY: yOf(lastPt[1]),
        pinned: s.pinned,
        color: s.color,
        isFocus: s.code === focusCode,
      };
    });
    var placedLabels = layoutRightLabels(labelInputs, pad.top + 8, pad.top + ph - 8, 22);
    var labelX = pad.left + pw + 18;
    var labelHits = [];

    placedLabels.forEach(function (lb) {
      var isF = lb.isFocus;
      var accent = lb.val >= 0 ? cUp : cDown;
      var lineCol = isF ? accent : lb.color;

      // 连接线：末点 -> 右侧标签左缘
      ctx.save();
      ctx.strokeStyle = lineCol;
      ctx.globalAlpha = isF ? 0.9 : (isDark ? 0.36 : 0.32);
      ctx.lineWidth = isF ? 1.5 : 1;
      ctx.setLineDash(isF ? [5, 3] : [3, 3]);
      ctx.beginPath();
      ctx.moveTo(lb.endX, lb.endY);
      ctx.lineTo(labelX - 2, lb.y);
      ctx.stroke();
      ctx.restore();

      // 标签文字与胶囊宽度
      var maxNameChars = W < 640 ? 6 : 10;
      var shortName = lb.name.length > maxNameChars ? lb.name.slice(0, maxNameChars - 1) + '…' : lb.name;
      var valText = fmtValNum(lb.val);
      ctx.font = (isF ? '600 ' : '500 ') + '11.5px -apple-system, "PingFang SC", "Noto Sans SC", sans-serif';
      var nameW = ctx.measureText(shortName).width;
      ctx.font = (isF ? '600 ' : '500 ') + '11.5px ' + cMono;
      var valW = ctx.measureText(valText).width;
      var pillW = Math.min(rightMargin - 36, Math.ceil(nameW + valW + 18));
      var pillH = 20;
      var pillY = lb.y - pillH / 2;

      ctx.save();
      drawRoundedRect(ctx, labelX, pillY, pillW, pillH, 4);
      ctx.fillStyle = isF ? cPanel : (isDark ? 'rgba(17,19,24,0.82)' : 'rgba(255,255,255,0.86)');
      ctx.fill();
      ctx.strokeStyle = lineCol;
      ctx.globalAlpha = isF ? 0.95 : (isDark ? 0.45 : 0.42);
      ctx.lineWidth = isF ? 1.5 : 1;
      ctx.stroke();
      ctx.restore();

      ctx.save();
      ctx.globalAlpha = isF ? 1 : (isDark ? 0.8 : 0.72);
      ctx.fillStyle = isF ? accent : (isDark ? cFg : lineCol);
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.font = (isF ? '600 ' : '500 ') + '11.5px -apple-system, "PingFang SC", "Noto Sans SC", sans-serif';
      ctx.fillText(shortName, labelX + 6, lb.y + 0.5);
      ctx.textAlign = 'right';
      ctx.font = (isF ? '600 ' : '500 ') + '11.5px ' + cMono;
      ctx.fillText(valText, labelX + pillW - 6, lb.y + 0.5);
      ctx.restore();

      // 星标图标（已星标实心金星，悬停/聚焦显示淡星提示可点）
      var starX = labelX + pillW + 4;
      var starBox = { x: starX, y: pillY, w: 18, h: pillH };
      if (lb.pinned || isF) {
        ctx.save();
        ctx.font = '12px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = lb.pinned ? cGold : cFaint;
        ctx.globalAlpha = lb.pinned ? 1 : 0.45;
        ctx.fillText(lb.pinned ? '★' : '☆', starX + 8, lb.y + 0.5);
        ctx.restore();
      }

      labelHits.push({
        code: lb.code,
        x: labelX,
        y: pillY,
        w: pillW,
        h: pillH,
        star: starBox,
      });
    });

    // 7) 聚焦线水平参考虚线 + 左侧深色 Y 轴读数胶囊（静息态与悬停态均可见，复刻参考图）
    if (focusSeries) {
      var refSlot = activeSlot != null ? activeSlot : focusSeries.lastSlot;
      var refVal = activeSlot != null ? valueAtSlot(focusSeries.rawPoints, activeSlot) : focusSeries.latestVal;
      if (refVal != null) {
        var refY = yOf(refVal);
        var refAccent = refVal >= 0 ? cUp : cDown;
        ctx.save();
        ctx.strokeStyle = cDim;
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(pad.left, refY);
        ctx.lineTo(pad.left + pw, refY);
        ctx.stroke();
        ctx.restore();

        // 左侧深色读数胶囊（如 +20.28亿）
        var badgeTxt = fmtSignedYi(refVal, 2);
        ctx.font = '600 11px ' + cMono;
        var bw = Math.max(60, Math.ceil(ctx.measureText(badgeTxt).width + 12));
        var bh = 20;
        var bx = Math.max(2, pad.left - bw - 4);
        var by = Math.max(pad.top, Math.min(pad.top + ph - bh, refY - bh / 2));
        ctx.save();
        drawRoundedRect(ctx, bx, by, bw, bh, 4);
        ctx.fillStyle = isDark ? '#272b33' : '#253142';
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(badgeTxt, bx + bw / 2, by + bh / 2 + 0.5);
        ctx.restore();

        if (activeSlot != null) {
          var hx = xOf(refSlot);
          ctx.save();
          ctx.beginPath();
          ctx.arc(hx, refY, 4.5, 0, Math.PI * 2);
          ctx.fillStyle = refAccent;
          ctx.fill();
          ctx.lineWidth = 1.6;
          ctx.strokeStyle = cPanel;
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    // 8) 悬停垂直十字线 + 底部深色时间胶囊
    if (activeSlot != null) {
      var cx = xOf(activeSlot);
      ctx.save();
      ctx.strokeStyle = cDim;
      ctx.globalAlpha = 0.7;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, pad.top);
      ctx.lineTo(cx, pad.top + ph);
      ctx.stroke();
      ctx.restore();

      var timeStr = (data.trade_date ? data.trade_date + ' ' : '') + (SLOTS[activeSlot] || '');
      ctx.font = '600 11px ' + cMono;
      var tw = Math.ceil(ctx.measureText(timeStr).width + 14);
      var th = 22;
      var tx = Math.max(pad.left, Math.min(pad.left + pw - tw, cx - tw / 2));
      var ty = pad.top + ph + 5;
      ctx.save();
      drawRoundedRect(ctx, tx, ty, tw, th, 4);
      ctx.fillStyle = isDark ? '#272b33' : '#253142';
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(timeStr, tx + tw / 2, ty + th / 2 + 0.5);
      ctx.restore();
    }

    canvas._meta = {
      pad: pad,
      pw: pw,
      ph: ph,
      xSpanSlots: xSpanSlots,
      bounds: bounds,
      seriesList: seriesList,
      labels: labelHits,
      focusCode: focusCode,
      data: data,
      xOf: xOf,
      yOf: yOf,
    };
  }

  function renderKpis(data) {
    var topIn = (data.top_inflow && data.top_inflow[0]) || null;
    var topOut = (data.top_outflow && data.top_outflow[0]) || null;
    if (el('sfKpiInName')) el('sfKpiInName').textContent = topIn ? topIn.name : '--';
    if (el('sfKpiInVal')) {
      el('sfKpiInVal').textContent = topIn ? fmtSignedYi(topIn.net, 2) : '--';
      el('sfKpiInVal').className = topIn && topIn.net >= 0 ? 'up' : 'down';
    }
    if (el('sfKpiInSub')) {
      el('sfKpiInSub').textContent = topIn
        ? ('涨跌 ' + fmtPct(topIn.pct) + (topIn.net_pct != null ? ' · 占比 ' + fmtPct(topIn.net_pct) : ''))
        : '暂无净流入板块';
    }

    if (el('sfKpiOutName')) el('sfKpiOutName').textContent = topOut ? topOut.name : '--';
    if (el('sfKpiOutVal')) {
      el('sfKpiOutVal').textContent = topOut ? fmtSignedYi(topOut.net, 2) : '--';
      el('sfKpiOutVal').className = topOut && topOut.net < 0 ? 'down' : 'up';
    }
    if (el('sfKpiOutSub')) {
      el('sfKpiOutSub').textContent = topOut
        ? ('涨跌 ' + fmtPct(topOut.pct) + (topOut.net_pct != null ? ' · 占比 ' + fmtPct(topOut.net_pct) : ''))
        : '暂无净流出板块';
    }

    var inSum = (data.top_inflow || []).reduce(function (s, r) { return s + (r.net || 0); }, 0);
    var outSum = (data.top_outflow || []).reduce(function (s, r) { return s + (r.net || 0); }, 0);
    if (el('sfKpiSpreadVal')) {
      el('sfKpiSpreadVal').textContent = (data.top_inflow || []).length + ' 进 / ' + (data.top_outflow || []).length + ' 出';
    }
    if (el('sfKpiSpreadSub')) {
      el('sfKpiSpreadSub').textContent = '前榜净入 ' + fmtSignedYi(inSum, 1) + ' · 净出 ' + fmtSignedYi(outSum, 1);
    }

    if (el('sfKpiMetaLabel')) el('sfKpiMetaLabel').textContent = data.source_label + ' · ' + data.category_label;
    if (el('sfKpiMetaVal')) {
      el('sfKpiMetaVal').textContent = data.caliber_short || '--';
    }
    if (el('sfKpiMetaSub')) {
      var extra = data.supports_backfill
        ? (data.backfill_pending > 0 ? ('分时回补中（余 ' + data.backfill_pending + '）') : ('已覆盖 ' + (data.total_sectors || 0) + ' 个板块'))
        : ('已采样 ' + (data.sample_count || 0) + ' 个时点 · 覆盖 ' + (data.total_sectors || 0) + ' 个板块');
      el('sfKpiMetaSub').textContent = extra;
    }
    if (el('sfCaliberHelp')) {
      el('sfCaliberHelp').textContent = data.source === 'eastmoney'
        ? '东方财富口径：主力净流入 = 超大单 + 大单净流入（1 分钟原始曲线）；全部行业已自动合并同名 Ⅱ/Ⅲ 独生子并清理后缀，一级行业覆盖 31 大类，概念板块已过滤非题材大池子。'
        : '新浪财经口径：全资金净流入 = 主动买入 − 主动卖出（无大单拆分）；新浪无早盘历史接口，服务运行期间盘中每分钟自动累积采样曲线。';
    }
  }

  function stocksScopeKey(code) {
    return st.source + ':' + st.category + ':' + code;
  }

  function fetchSectorStocks(code) {
    if (st.demo || !code) return;
    var key = stocksScopeKey(code);
    var cur = st.stocksByKey[key];
    var now = Date.now();
    if (cur && (cur.loading || (cur.data && (now - cur.ts) < STOCKS_CACHE_MS))) return;
    var reqSource = st.source;
    var reqCat = st.category;
    st.stocksByKey[key] = { ts: now, loading: true, error: null, data: cur ? cur.data : null };
    render();
    var params = new URLSearchParams({
      source: reqSource,
      category: reqCat,
      code: code,
      limit: '3',
    });
    fetch('/api/sector-flow/stocks?' + params.toString(), { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (body) {
        st.stocksByKey[key] = { ts: Date.now(), loading: false, error: null, data: body };
      })
      .catch(function (err) {
        st.stocksByKey[key] = {
          ts: Date.now(),
          loading: false,
          error: (err && err.message) ? err.message : '拉取失败',
          data: null,
        };
      })
      .then(function () {
        if (st.view === 'sector-flow' && st.expandedCode === code) render();
      });
  }

  function renderStockItemHtml(stock) {
    var netCls = (stock.net || 0) >= 0 ? 'up' : 'down';
    var pctCls = (stock.pct || 0) > 0 ? 'up' : ((stock.pct || 0) < 0 ? 'down' : 'dim');
    var canOpen = !!(stock.can_kline && stock.code);
    return '<button type="button" class="sf-stock-btn"' +
      (canOpen ? (' data-open-stock="' + esc(stock.code) + '" data-open-name="' + esc(stock.name) + '" title="点击跳转到个股分析查看 K 线"') : ' disabled') + '>' +
      '<span class="sf-stock-nm">' + esc(stock.name) + '</span>' +
      '<span class="sf-stock-cd mono">' + esc(stock.code || '') + '</span>' +
      '<span class="sf-stock-metrics">' +
        '<span class="' + pctCls + '">' + esc(fmtPct(stock.pct)) + '</span>' +
        '<b class="' + netCls + '">' + esc(fmtSignedYi(stock.net, 2)) + '</b>' +
        (canOpen ? '<span class="sf-stock-go" aria-hidden="true">›</span>' : '') +
      '</span>' +
    '</button>';
  }

  function renderDetailRowHtml(code) {
    var entry = st.stocksByKey[stocksScopeKey(code)];
    if (!entry || entry.loading) {
      return '<tr class="sf-detail-row"><td colspan="6"><div class="sf-stocks-note">正在加载该板块净流入 / 净流出前 3 个股…</div></td></tr>';
    }
    if (entry.error || !entry.data) {
      return '<tr class="sf-detail-row"><td colspan="6"><div class="sf-stocks-note">成分股资金明细加载失败（' + esc(entry.error || '未知错误') + '）。</div></td></tr>';
    }
    var d = entry.data;
    if (d.degraded) {
      var leaderHtml = '';
      if (d.fallback_leader && d.fallback_leader.name) {
        var ld = d.fallback_leader;
        var canOpen = !!(ld.can_kline && ld.code);
        leaderHtml = '<div style="margin-top:6px;max-width:340px">' +
          '<button type="button" class="sf-stock-btn"' +
            (canOpen ? (' data-open-stock="' + esc(ld.code) + '" data-open-name="' + esc(ld.name) + '"') : ' disabled') + '>' +
            '<span class="sf-stock-nm">' + esc(ld.name) + '</span>' +
            '<span class="sf-stock-cd mono">' + esc(ld.code || '') + '</span>' +
            '<span class="sf-stock-metrics"><span class="' + ((ld.pct || 0) >= 0 ? 'up' : 'down') + '">' + esc(fmtPct(ld.pct)) + '</span>' +
            (canOpen ? '<span class="sf-stock-go">›</span>' : '') + '</span>' +
          '</button></div>';
      }
      return '<tr class="sf-detail-row"><td colspan="6"><div class="sf-stocks-note">' + esc(d.note || '成分股明细暂不可用') + '</div>' + leaderHtml + '</td></tr>';
    }
    var inList = (d.top_inflow || []).map(renderStockItemHtml).join('') || '<div class="sf-stocks-note">暂无净流入个股</div>';
    var outList = (d.top_outflow || []).map(renderStockItemHtml).join('') || '<div class="sf-stocks-note">暂无净流出个股</div>';
    return '<tr class="sf-detail-row"><td colspan="6">' +
      '<div class="sf-stocks-grid">' +
        '<div class="sf-stocks-col"><div class="sf-stocks-head in"><span>净流入前 3 个股</span><span class="faint">点击看 K 线</span></div>' + inList + '</div>' +
        '<div class="sf-stocks-col"><div class="sf-stocks-head out"><span>净流出前 3 个股</span><span class="faint">点击看 K 线</span></div>' + outList + '</div>' +
      '</div>' +
    '</td></tr>';
  }

  function renderTable(data, focusCode) {
    var tbody = el('sfTbody');
    var extraTh = el('sfThExtra');
    if (extraTh) {
      extraTh.textContent = data.source === 'eastmoney' ? '超大单 / 大单' : '流入 / 流出 · 领涨股';
    }
    if (!tbody) return;
    var rows = filterTableRows(data, st.tableTab, st.tableQuery, currentPinned());
    rows = sortTableRows(rows, st.sortBy, st.sortDir);
    var plotted = data.series || {};

    var tablePanel = el('sfTablePanel');
    if (tablePanel) {
      tablePanel.querySelectorAll('th[data-sort]').forEach(function (th) {
        var on = th.dataset.sort === st.sortBy;
        th.classList.toggle('sort-on', on);
        th.setAttribute('aria-sort', on ? (st.sortDir === 'asc' ? 'ascending' : 'descending') : 'none');
        var ind = th.querySelector('.mv-sort-ind');
        if (ind) ind.textContent = on ? (st.sortDir === 'asc' ? '↑' : '↓') : '';
      });
    }

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="sf-empty-row">当前筛选条件下暂无板块数据</td></tr>';
      return;
    }

    tbody.innerHTML = rows.slice(0, 60).map(function (r) {
      var pinned = isPinned(r.code);
      var isSel = r.code === focusCode;
      var inChart = !!plotted[r.code];
      var netCls = r.net >= 0 ? 'up' : 'down';
      var pctCls = (r.pct || 0) > 0 ? 'up' : ((r.pct || 0) < 0 ? 'down' : 'dim');
      var extraHtml = '';
      if (data.source === 'eastmoney') {
        extraHtml = '<span class="mono ' + ((r.super_net || 0) >= 0 ? 'up' : 'down') + '">' + esc(fmtSignedYi(r.super_net, 2)) + '</span>' +
          ' <span class="faint">/</span> ' +
          '<span class="mono ' + ((r.large_net || 0) >= 0 ? 'up' : 'down') + '">' + esc(fmtSignedYi(r.large_net, 2)) + '</span>';
      } else {
        var leader = r.leader_name ? (' · ' + esc(r.leader_name) + ' ' + esc(fmtPct(r.leader_pct))) : '';
        extraHtml = '<span class="mono dim">' + esc(r.in_amount != null ? r.in_amount.toFixed(1) : '--') + ' / ' +
          esc(r.out_amount != null ? r.out_amount.toFixed(1) : '--') + '亿</span>' +
          '<span class="faint">' + leader + '</span>';
      }
      var statusBadge = inChart
        ? '<span class="mv-tag mv-tag-gold">图中</span>'
        : '<span class="mv-tag mv-tag-flat">点★入图</span>';
      var isExp = r.code === st.expandedCode;
      var clsList = [];
      if (isSel) clsList.push('selected');
      if (isExp) clsList.push('expanded');
      var rowHtml = '<tr data-code="' + esc(r.code) + '"' + (clsList.length ? (' class="' + clsList.join(' ') + '"') : '') + '>' +
        '<td><div class="sf-name-cell">' +
          '<span class="sf-expand-ic" aria-hidden="true">▸</span>' +
          '<button type="button" class="sf-star-btn' + (pinned ? ' on' : '') + '" data-pin="' + esc(r.code) + '" title="' + (pinned ? '取消星标' : '星标并在图中固定展示') + '">' + (pinned ? '★' : '☆') + '</button>' +
          '<span class="sf-bk-name">' + esc(r.name) + '</span>' +
          '<span class="sf-bk-code mono faint">' + esc(r.code) + '</span>' +
        '</div></td>' +
        '<td class="mono ' + pctCls + '">' + esc(fmtPct(r.pct)) + '</td>' +
        '<td class="mono ' + netCls + '"><b>' + esc(fmtSignedYi(r.net, 2)) + '</b></td>' +
        '<td class="mono dim">' + esc(r.net_pct != null ? fmtPct(r.net_pct) : '--') + '</td>' +
        '<td>' + extraHtml + '</td>' +
        '<td>' + statusBadge + '</td>' +
      '</tr>';
      return isExp ? (rowHtml + renderDetailRowHtml(r.code)) : rowHtml;
    }).join('');
  }

  function render() {
    if (st.view !== 'sector-flow') return;
    syncHeaderControls();

    var emptyBox = el('sfEmpty');
    var contentBox = el('sfContent');
    var liveClock = el('sfLiveClock');
    var countdownTxt = el('sfCountdown');
    var pulseDot = el('sfPulseDot');
    var caliberTag = el('sfCaliberTag');

    if (st.demo) {
      if (emptyBox && contentBox) {
        emptyBox.hidden = false;
        contentBox.hidden = true;
        if (el('sfEmptyTitle')) el('sfEmptyTitle').textContent = '离线演示模式不联网抓取板块资金流向';
        if (el('sfEmptyDesc')) el('sfEmptyDesc').textContent = '板块盘中资金流向需连接东方财富 / 新浪实时显示源。切换到真实模式后即可查看盘中曲线。';
      }
      if (caliberTag) { caliberTag.textContent = '离线 demo'; caliberTag.classList.remove('on'); }
      if (liveClock) liveClock.textContent = '离线';
      if (countdownTxt) countdownTxt.textContent = '';
      if (pulseDot) pulseDot.classList.add('paused');
      return;
    }

    var data = currentData();
    if (!data || !data.available) {
      if (emptyBox && contentBox) {
        emptyBox.hidden = false;
        contentBox.hidden = true;
        if (el('sfEmptyTitle')) el('sfEmptyTitle').textContent = st.error ? '板块资金流向暂不可用' : '正在加载板块资金流向…';
        if (el('sfEmptyDesc')) el('sfEmptyDesc').textContent = st.error
          ? ('原因：' + st.error + '。可点击右上角「刷新」或切换另一数据源查看。')
          : '正在拉取最新板块资金快照与盘中分时序列，请稍候。';
      }
      if (caliberTag) { caliberTag.textContent = st.source === 'sina' ? '新浪财经' : '东方财富'; caliberTag.classList.remove('on'); }
      if (liveClock) liveClock.textContent = '--:--';
      if (countdownTxt) countdownTxt.textContent = '';
      if (pulseDot) pulseDot.classList.add('paused');
      return;
    }

    if (emptyBox && contentBox) {
      emptyBox.hidden = true;
      contentBox.hidden = false;
    }

    if (caliberTag) {
      var tagTxt = data.source_label + ' · ' + data.caliber_short + (data.stale ? ' (旧缓存)' : '');
      caliberTag.textContent = tagTxt;
      caliberTag.classList.toggle('on', !data.stale);
    }
    if (liveClock) liveClock.textContent = data.current_slot || '--:--';
    if (countdownTxt) countdownTxt.textContent = st.cnOpen ? ('· ' + st.countdown + 's') : '· 休市';
    if (pulseDot) pulseDot.classList.toggle('paused', !st.cnOpen || !!data.stale);

    if (el('sfChartTitle')) el('sfChartTitle').textContent = formatChartTitle(data.trade_date);
    if (el('sfChartUpdate')) {
      var note = '最后更新: ' + (data.update_time || '--');
      if (!data.supports_backfill && (data.sample_count || 0) <= 3) {
        note += ' · 新浪无早盘回补，当前已采样 ' + (data.sample_count || 1) + ' 个时点（盘中每分钟自动累积）';
      } else if (data.backfill_pending > 0) {
        note += ' · 正在节流补齐其余 ' + data.backfill_pending + ' 个板块早盘曲线…';
      }
      el('sfChartUpdate').textContent = note;
    }

    var seriesList = buildPlottedSeries(data);
    var focusCode = resolveFocusCode(seriesList);
    renderKpis(data);
    drawChart(data, seriesList);
    renderTable(data, focusCode);
  }

  function renderTooltip(meta, x, slotIdx, focusCode) {
    var tip = el('sfChartTip');
    if (!tip || !meta) return;
    var s = null;
    meta.seriesList.forEach(function (it) { if (it.code === focusCode) s = it; });
    if (!s) { tip.classList.remove('on'); return; }
    var val = valueAtSlot(s.rawPoints, slotIdx);
    var row = s.row;
    var timeStr = (meta.data.trade_date ? meta.data.trade_date + ' ' : '') + (SLOTS[slotIdx] || '');
    var html = '<div class="mv-ct-t">' + esc(s.name) + ' · ' + esc(timeStr) + '</div>' +
      '<div class="mv-ct-r"><span>' + esc(meta.data.caliber_short || '净流入') + '</span>' +
      '<b class="' + ((val != null ? val : s.latestVal) >= 0 ? 'up' : 'down') + '">' + esc(fmtSignedYi(val != null ? val : s.latestVal, 2)) + '</b></div>';
    if (row) {
      html += '<div class="mv-ct-r"><span>最新涨跌幅</span><b class="' + ((row.pct || 0) >= 0 ? 'up' : 'down') + '">' + esc(fmtPct(row.pct)) + '</b></div>';
      if (meta.data.source === 'eastmoney' && row.super_net != null) {
        html += '<div class="mv-ct-sec">最新资金分档</div>' +
          '<div class="mv-ct-r"><span>超大单 / 大单</span><b>' + esc(fmtSignedYi(row.super_net, 2)) + ' / ' + esc(fmtSignedYi(row.large_net, 2)) + '</b></div>' +
          '<div class="mv-ct-r"><span>中单 / 小单</span><b>' + esc(fmtSignedYi(row.medium_net, 2)) + ' / ' + esc(fmtSignedYi(row.small_net, 2)) + '</b></div>';
      } else if (meta.data.source === 'sina' && row.in_amount != null) {
        html += '<div class="mv-ct-sec">最新买卖与领涨</div>' +
          '<div class="mv-ct-r"><span>主动买 / 卖</span><b>' + esc(row.in_amount.toFixed(1)) + ' / ' + esc(row.out_amount != null ? row.out_amount.toFixed(1) : '--') + '亿</b></div>' +
          (row.leader_name ? '<div class="mv-ct-r"><span>领涨股</span><b>' + esc(row.leader_name) + ' ' + esc(fmtPct(row.leader_pct)) + '</b></div>' : '');
      }
    }
    tip.innerHTML = html;
    var canvas = el('sfCanvas');
    var rect = canvas ? canvas.getBoundingClientRect() : { width: 800 };
    var tx = x > rect.width * 0.52 ? (x - 246) : (x + 16);
    tip.style.left = Math.max(10, tx) + 'px';
    tip.style.top = '16px';
    tip.classList.add('on');
  }

  function hitTestLabel(meta, x, y) {
    if (!meta || !meta.labels) return null;
    for (var i = 0; i < meta.labels.length; i++) {
      var lb = meta.labels[i];
      if (x >= lb.star.x && x <= lb.star.x + lb.star.w && y >= lb.star.y && y <= lb.star.y + lb.star.h) {
        return { code: lb.code, part: 'star' };
      }
      if (x >= lb.x - 4 && x <= lb.x + lb.w + 2 && y >= lb.y && y <= lb.y + lb.h) {
        return { code: lb.code, part: 'pill' };
      }
    }
    return null;
  }

  function findNearestSeries(meta, slotIdx, mouseY) {
    var best = null;
    var bestDist = 18;
    meta.seriesList.forEach(function (s) {
      var v = valueAtSlot(s.rawPoints, slotIdx);
      if (v == null) return;
      var d = Math.abs(meta.yOf(v) - mouseY);
      if (d < bestDist) {
        bestDist = d;
        best = s.code;
      }
    });
    return best;
  }

  function wireEvents() {
    var navSf = el('navSectorFlow');
    if (navSf) navSf.addEventListener('click', function () { setView('sector-flow'); });
    var backBtn = el('sfBackStockBtn');
    if (backBtn) backBtn.addEventListener('click', function () { setView('stock'); });

    var srcSeg = el('sfSourceSeg');
    if (srcSeg) srcSeg.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-source]');
      if (!b || b.dataset.source === st.source) return;
      st.source = b.dataset.source;
      ensureValidCategory();
      st.selectedCode = null;
      st.expandedCode = null;
      st.hoverCode = null;
      st.hoverSlot = null;
      st.error = null;
      st.countdown = pollSeconds();
      savePrefs();
      syncHeaderControls();
      if (!st.demo && !currentData()) fetchData(false);
      else render();
    });

    var catSeg = el('sfCategorySeg');
    if (catSeg) catSeg.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-category]');
      if (!b || b.dataset.category === st.category) return;
      st.category = b.dataset.category;
      st.selectedCode = null;
      st.expandedCode = null;
      st.hoverCode = null;
      st.hoverSlot = null;
      st.error = null;
      savePrefs();
      syncHeaderControls();
      if (!st.demo && !currentData()) fetchData(false);
      else render();
    });

    var refreshBtn = el('sfRefreshBtn');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { fetchData(true); });

    var topSeg = el('sfTopSeg');
    if (topSeg) topSeg.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-top]');
      if (!b) return;
      var n = Number(b.dataset.top);
      if (!n || n === st.topN) return;
      st.topN = n;
      savePrefs();
      syncHeaderControls();
      if (!st.demo) fetchData(false);
      else render();
    });

    var tabSeg = el('sfTableTabSeg');
    if (tabSeg) tabSeg.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-tab]');
      if (!b) return;
      st.tableTab = b.dataset.tab;
      tabSeg.querySelectorAll('button').forEach(function (x) { x.classList.toggle('active', x === b); });
      render();
    });

    var searchInput = el('sfSearchInput');
    if (searchInput) searchInput.addEventListener('input', function (e) {
      st.tableQuery = e.target.value || '';
      render();
    });

    var tablePanel = el('sfTablePanel');
    if (tablePanel) tablePanel.addEventListener('click', function (e) {
      var th = e.target.closest('th[data-sort]');
      if (!th) return;
      var col = th.dataset.sort;
      if (st.sortBy !== col) {
        st.sortBy = col;
        st.sortDir = 'desc';
      } else {
        st.sortDir = st.sortDir === 'desc' ? 'asc' : 'desc';
      }
      render();
    });

    var tbody = el('sfTbody');
    if (tbody) tbody.addEventListener('click', function (e) {
      var openBtn = e.target.closest('button[data-open-stock]');
      if (openBtn) {
        e.stopPropagation();
        var sCode = openBtn.dataset.openStock;
        var sName = openBtn.dataset.openName || sCode;
        setView('stock');
        if (st.hooks.openCode) st.hooks.openCode(sCode, sName);
        return;
      }
      var pinBtn = e.target.closest('button[data-pin]');
      if (pinBtn) {
        e.stopPropagation();
        togglePin(pinBtn.dataset.pin);
        return;
      }
      var tr = e.target.closest('tr[data-code]');
      if (!tr) return;
      var code = tr.dataset.code;
      var data = currentData();
      if (data && data.series && data.series[code]) {
        st.selectedCode = code;
        st.hoverCode = null;
      }
      if (st.expandedCode === code) {
        st.expandedCode = null;
        render();
      } else {
        st.expandedCode = code;
        render();
        fetchSectorStocks(code);
      }
    });

    var canvas = el('sfCanvas');
    var tip = el('sfChartTip');
    if (canvas) {
      canvas.addEventListener('mousemove', function (e) {
        var meta = canvas._meta;
        if (!meta) return;
        var rect = canvas.getBoundingClientRect();
        var x = e.clientX - rect.left;
        var y = e.clientY - rect.top;

        var hit = hitTestLabel(meta, x, y);
        if (hit) {
          canvas.style.cursor = 'pointer';
          st.hoverCode = hit.code;
          st.hoverSlot = null;
          if (tip) tip.classList.remove('on');
          drawChart(meta.data, meta.seriesList);
          return;
        }

        if (x >= meta.pad.left && x <= meta.pad.left + meta.pw && y >= meta.pad.top && y <= meta.pad.top + meta.ph) {
          canvas.style.cursor = 'crosshair';
          var slotIdx = Math.max(0, Math.min(meta.xSpanSlots, Math.round(((x - meta.pad.left) / meta.pw) * meta.xSpanSlots)));
          st.hoverSlot = slotIdx;
          if (!st.selectedCode) {
            var near = findNearestSeries(meta, slotIdx, y);
            st.hoverCode = near;
          } else {
            st.hoverCode = null;
          }
          var focusNow = resolveFocusCode(meta.seriesList);
          drawChart(meta.data, meta.seriesList);
          renderTooltip(meta, x, slotIdx, focusNow);
          return;
        }

        canvas.style.cursor = 'default';
        st.hoverCode = null;
        st.hoverSlot = null;
        if (tip) tip.classList.remove('on');
        drawChart(meta.data, meta.seriesList);
      });

      canvas.addEventListener('click', function (e) {
        var meta = canvas._meta;
        if (!meta) return;
        var rect = canvas.getBoundingClientRect();
        var x = e.clientX - rect.left;
        var y = e.clientY - rect.top;
        var hit = hitTestLabel(meta, x, y);
        if (hit) {
          if (hit.part === 'star') {
            togglePin(hit.code);
          } else {
            st.selectedCode = st.selectedCode === hit.code ? null : hit.code;
            render();
          }
          return;
        }
        if (x >= meta.pad.left && x <= meta.pad.left + meta.pw && y >= meta.pad.top && y <= meta.pad.top + meta.ph) {
          var slotIdx = Math.max(0, Math.min(meta.xSpanSlots, Math.round(((x - meta.pad.left) / meta.pw) * meta.xSpanSlots)));
          var near = findNearestSeries(meta, slotIdx, y);
          if (near) {
            st.selectedCode = st.selectedCode === near ? null : near;
            render();
          } else if (st.selectedCode) {
            st.selectedCode = null;
            render();
          }
        }
      });

      canvas.addEventListener('mouseleave', function () {
        st.hoverCode = null;
        st.hoverSlot = null;
        if (tip) tip.classList.remove('on');
        var data = currentData();
        if (data) drawChart(data, buildPlottedSeries(data));
      });
    }

    window.addEventListener('hashchange', function () {
      if (location.hash === '#sector-flow' && st.view !== 'sector-flow') {
        setView('sector-flow', { skipHash: true });
      } else if (location.hash !== '#sector-flow' && st.view === 'sector-flow') {
        leave();
      }
    });

    window.addEventListener('resize', function () {
      if (st.view === 'sector-flow') {
        var data = currentData();
        if (data) drawChart(data, buildPlottedSeries(data));
      }
    });

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && st.view === 'sector-flow' && st.sessionKnown && !st.demo && st.cnOpen) {
        fetchData(false);
      }
    });

    // 1 秒倒计时 + 盘中自动轮询（仅当前处于板块资金视图、real 且 A 股开市且页面可见时触发）
    setInterval(function () {
      if (st.view !== 'sector-flow' || !st.sessionKnown || st.demo || !st.cnOpen || document.hidden) return;
      st.countdown -= 1;
      if (st.countdown <= 0) {
        st.countdown = pollSeconds();
        fetchData(false);
      } else {
        var cEl = el('sfCountdown');
        if (cEl) cEl.textContent = '· ' + st.countdown + 's';
      }
    }, 1000);
  }

  var api = {
    core: core,
    init: function (hooks) {
      if (st.initialized) return;
      st.initialized = true;
      st.hooks = hooks || {};
      var saved = loadStorage(PREFS_STORAGE_KEY, null);
      if (saved && typeof saved === 'object') {
        if (saved.source === 'eastmoney' || saved.source === 'sina') st.source = saved.source;
        if (typeof saved.category === 'string') st.category = saved.category;
        if (saved.topN === 5 || saved.topN === 10) st.topN = saved.topN;
        if (saved.pinnedByScope && typeof saved.pinnedByScope === 'object') st.pinnedByScope = saved.pinnedByScope;
      }
      ensureValidCategory();
      st.countdown = pollSeconds();
      wireEvents();
      if (typeof location !== 'undefined' && location.hash === '#sector-flow') {
        setView('sector-flow', { skipHash: true });
      } else {
        syncNavAndBody();
      }
    },
    onSession: function (info) {
      var prevKnown = st.sessionKnown;
      var prevDemo = st.demo;
      var prevCnOpen = st.cnOpen;
      st.sessionKnown = true;
      st.demo = !!(info && info.demo);
      st.cnOpen = !!(info && info.cnOpen);
      if (st.demo) {
        render();
        return;
      }
      if (st.view === 'sector-flow' && (!prevKnown || prevDemo || (!prevCnOpen && st.cnOpen) || !currentData())) {
        st.countdown = pollSeconds();
        fetchData(false);
      } else if (st.view === 'sector-flow') {
        render();
      }
    },
    setView: setView,
    leave: leave,
    currentView: function () { return st.view; },
    redraw: function () {
      if (st.view === 'sector-flow') {
        var data = currentData();
        if (data) drawChart(data, buildPlottedSeries(data));
      }
    },
  };

  root.ChanSectorFlow = api;
})(typeof window !== 'undefined' ? window : globalThis);
