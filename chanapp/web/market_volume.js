/* A 股大盘与核心宽基实时量能观测前端模块（独立视图 + 页脚摘要条 + 未读放量提醒）。
 *
 * - 纯计算与未读状态逻辑在 core 中，可直接由 Node.js 单测导入；
 * - 浏览器端暴露 window.ChanMarketVolume，供 app.js 接管会话状态、主题重绘与切股跳转；
 * - demo 模式下不发任何 /api/market-volume 请求；real 模式下 A 股盘中每 10 秒轮询一次（后台标签暂停）。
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

  var ORDER = ['two', 'sh000016', 'sh000300', 'sh000688', 'sh000852', 'csi932000', 'sz399006'];
  var STYLE_ORDER = ['sh000016', 'sh000300', 'sh000688', 'sh000852', 'csi932000', 'sz399006'];
  var KEY_LABELS = {
    two: '沪深两市',
    sh000016: '上证50',
    sh000300: '沪深300',
    sh000688: '科创50',
    sh000852: '中证1000',
    csi932000: '中证2000',
    sz399006: '创业板指',
  };
  var SORT_COLS = { cur: 1, deltaPct: 1, pred: 1, share: 1, rvol: 1 };
  var READ_STORAGE_KEY = 'chanapp-mv-read';
  var PREFS_STORAGE_KEY = 'chanapp-mv-prefs';

  function normalizeOrder(saved) {
    var rest = [];
    if (Array.isArray(saved)) {
      saved.forEach(function (k) {
        if (STYLE_ORDER.indexOf(k) >= 0 && rest.indexOf(k) < 0) rest.push(k);
      });
    }
    STYLE_ORDER.forEach(function (k) {
      if (rest.indexOf(k) < 0) rest.push(k);
    });
    return ['two'].concat(rest);
  }

  function reorderKeys(order, fromKey, toKey) {
    var norm = normalizeOrder(order);
    var rest = norm.slice(1);
    var fi = rest.indexOf(fromKey), ti = rest.indexOf(toKey);
    if (fi < 0 || ti < 0 || fi === ti) return norm;
    var item = rest.splice(fi, 1)[0];
    rest.splice(ti, 0, item);
    return ['two'].concat(rest);
  }

  function sortRowKeys(customOrder, metrics, sortBy, sortDir) {
    var norm = normalizeOrder(customOrder);
    var rest = norm.slice(1);
    if (!SORT_COLS[sortBy]) return ['two'].concat(rest);
    var two = metrics && metrics.two;
    var dir = sortDir === 'asc' ? 1 : -1;
    function valOf(k) {
      var x = metrics && metrics[k];
      if (!x || !x.available) return null;
      if (sortBy === 'share') return two && two.cur > 0 ? (x.cur / two.cur) * 100 : 0;
      return typeof x[sortBy] === 'number' && isFinite(x[sortBy]) ? x[sortBy] : null;
    }
    var sorted = rest.slice().sort(function (a, b) {
      var va = valOf(a), vb = valOf(b);
      if (va == null && vb == null) return rest.indexOf(a) - rest.indexOf(b);
      if (va == null) return 1;
      if (vb == null) return -1;
      if (va !== vb) return (va - vb) * dir;
      return rest.indexOf(a) - rest.indexOf(b);
    });
    return ['two'].concat(sorted);
  }

  function normalizeAlertKeys(saved) {
    if (!Array.isArray(saved)) return ORDER.slice();
    var out = [];
    saved.forEach(function (k) {
      if (ORDER.indexOf(k) >= 0 && out.indexOf(k) < 0) out.push(k);
    });
    return out;
  }

  function baseDisplayName(base) {
    return base === 'med4' ? '5日成交对比' : '昨日成交对标';
  }

  function baseShortName(base) {
    return base === 'med4' ? '5日对比' : '昨日对标';
  }

  function sumRange(arr, end) {
    if (!arr || !arr.length) return 0;
    var s = 0;
    var lim = Math.min(end, arr.length - 1);
    for (var i = 0; i <= lim; i++) s += arr[i] || 0;
    return s;
  }

  function fmtYi(v) {
    if (v == null || !isFinite(v)) return '--';
    return v >= 10000 ? (v / 10000).toFixed(2) + '万亿' : Math.round(v).toLocaleString('en-US') + '亿';
  }

  function fmtYi1(v) {
    if (v == null || !isFinite(v)) return '--';
    return v >= 1000 ? Math.round(v).toLocaleString('en-US') : v.toFixed(1);
  }

  function fmtSign(v, unit, dec) {
    if (v == null || !isFinite(v)) return '--';
    return (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(dec || 0) + (unit || '');
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function buildComposite(indices) {
    var sh = indices && indices.sh000001;
    var sz = indices && indices.sz399001;
    if (!sh || !sz || !sh.available || !sz.available) {
      return { name: '沪深两市', secid: 'SH+SZ', available: false, can_kline: false, isComposite: true };
    }
    var n = Math.min((sh.ta || []).length, (sz.ta || []).length);
    var ta = [], tp = [];
    var shPc = sh.pc || (sh.tp && sh.tp[0]) || 1;
    var szPc = sz.pc || (sz.tp && sz.tp[0]) || 1;
    for (var i = 0; i < n; i++) {
      var a1 = sh.ta[i] || 0, a2 = sz.ta[i] || 0;
      ta.push(Number((a1 + a2).toFixed(2)));
      var p1 = ((sh.tp[i] / shPc) - 1) * 100;
      var p2 = ((sz.tp[i] / szPc) - 1) * 100;
      tp.push(Number((p1 * 0.48 + p2 * 0.52).toFixed(2)));
    }
    var len = Math.max((sh.ya || []).length, (sz.ya || []).length, SLOTS.length);
    var ya = [], ma = [];
    for (var j = 0; j < len; j++) {
      ya.push(Number((((sh.ya && sh.ya[j]) || 0) + ((sz.ya && sz.ya[j]) || 0)).toFixed(2)));
      ma.push(Number((((sh.ma && sh.ma[j]) || 0) + ((sz.ma && sz.ma[j]) || 0)).toFixed(2)));
    }
    var pctNow = ((sh.pct || 0) * 0.48 + (sz.pct || 0) * 0.52);
    return {
      name: '沪深两市',
      secid: 'SH+SZ',
      available: true,
      can_kline: false,
      isComposite: true,
      pc: null,
      price: null,
      pct: Number(pctNow.toFixed(2)),
      snap_amt: Number((((sh.snap_amt || 0) + (sz.snap_amt || 0))).toFixed(2)),
      ta: ta,
      tp: tp,
      ya: ya,
      ma: ma,
      af: Number((((sh.af || 0) + (sz.af || 0))).toFixed(1)),
    };
  }

  function withComposite(data) {
    if (!data || !data.indices) return {};
    var map = Object.assign({}, data.indices);
    map.two = buildComposite(data.indices);
    return map;
  }

  function computeMetrics(data, key, baseMode, mIdx) {
    var map = withComposite(data);
    var o = map[key];
    if (!o || !o.available || !o.ta || !o.ta.length) {
      return {
        key: key,
        name: (o && o.name) || key,
        secid: (o && o.secid) || '',
        can_kline: !!(o && o.can_kline),
        available: false,
      };
    }
    var m = Math.max(0, Math.min(mIdx != null ? mIdx : (data.minute_idx || (o.ta.length - 1)), o.ta.length - 1));
    var cur = sumRange(o.ta, m);
    var baseArr = baseMode === 'med4' ? o.ma : o.ya;
    var baseSame = sumRange(baseArr, m);
    var ySame = sumRange(o.ya, m);
    var yFull = sumRange(o.ya, (o.ya || []).length - 1);
    var medFull = sumRange(o.ma, (o.ma || []).length - 1);
    var medWeight = medFull > 0 ? sumRange(o.ma, m) / medFull : (m + 1) / SLOTS.length;
    var pred = medWeight > 0 ? cur / medWeight : 0;
    var predLin = cur * 240 / Math.max(1, m);
    var deltaAmt = cur - baseSame;
    var deltaPct = baseSame > 0 ? (cur / baseSame - 1) * 100 : 0;

    // 末根若是盘中未闭合分钟且成交极小（刚切新分钟），用前一已闭合 3 分钟窗防短时骤降
    var effM = m;
    if (m >= 3 && m < SLOTS.length - 1 && o.ta[m] < (o.ta[m - 1] || 0) * 0.45) {
      effM = m - 1;
    }
    var w3 = effM >= 2 ? ((o.ta[effM] || 0) + (o.ta[effM - 1] || 0) + (o.ta[effM - 2] || 0)) : (o.ta[effM] || 0);
    var histW3 = effM >= 2 ? ((o.ma[effM] || 0) + (o.ma[effM - 1] || 0) + (o.ma[effM - 2] || 0)) : (o.ma[effM] || 0);
    var prev5 = effM >= 7
      ? (((o.ta[effM - 3] || 0) + (o.ta[effM - 4] || 0) + (o.ta[effM - 5] || 0) + (o.ta[effM - 6] || 0) + (o.ta[effM - 7] || 0)) / 5) * 3
      : w3;
    var rvol = histW3 > 0 ? w3 / histW3 : 1;
    var accel = prev5 > 0 ? w3 / prev5 : 1;

    var dpct3 = 0;
    if (effM >= 3 && o.tp && o.tp[effM] != null && o.tp[effM - 3] != null) {
      dpct3 = o.isComposite
        ? (o.tp[effM] - o.tp[effM - 3])
        : (o.tp[effM - 3] > 0 ? ((o.tp[effM] / o.tp[effM - 3]) - 1) * 100 : 0);
    }

    var pct = o.pct;
    if (pct == null) {
      pct = o.isComposite ? (o.tp[m] || 0) : (o.pc > 0 ? ((o.tp[m] / o.pc) - 1) * 100 : 0);
    }

    return {
      key: key,
      name: o.name,
      secid: o.secid,
      can_kline: !!o.can_kline,
      available: true,
      price: o.isComposite ? null : (o.price != null ? o.price : o.tp[m]),
      pct: pct,
      cur: cur,
      baseSame: baseSame,
      ySame: ySame,
      yFull: yFull,
      medWeight: medWeight,
      pred: pred,
      predLin: predLin,
      deltaAmt: deltaAmt,
      deltaPct: deltaPct,
      w3: w3,
      rvol: rvol,
      accel: accel,
      dpct3: dpct3,
      effM: effM,
    };
  }

  function detectSurges(data, opts) {
    if (!data || !data.indices) return [];
    var o = opts || {};
    var rvolTh = o.rvolTh != null ? o.rvolTh : 1.8;
    var accelTh = o.accelTh != null ? o.accelTh : 1.45;
    var cooldown = o.cooldown != null ? o.cooldown : 5;
    var allowedSet = o.allowedKeys != null
      ? (o.allowedKeys instanceof Set ? o.allowedKeys : new Set(o.allowedKeys))
      : null;
    var tradeDate = data.trade_date || '';
    var map = withComposite(data);
    var events = [];

    for (var kIdx = 0; kIdx < ORDER.length; kIdx++) {
      var key = ORDER[kIdx];
      if (allowedSet && !allowedSet.has(key)) continue;
      var item = map[key];
      if (!item || !item.available || !item.ta || item.ta.length < 9) continue;
      var rTh = key === 'two' ? Math.max(1.3, rvolTh - 0.15) : rvolTh;
      var aTh = key === 'two' ? Math.max(1.15, accelTh - 0.1) : accelTh;
      var maxI = item.ta.length - 1;
      // 跳过刚切分钟的未闭合短尾
      if (maxI >= 2 && maxI < SLOTS.length - 1 && item.ta[maxI] < (item.ta[maxI - 1] || 0) * 0.45) {
        maxI -= 1;
      }
      var cd = 0;
      for (var i = 8; i <= maxI; i++) {
        if (cd > 0) { cd--; continue; }
        var w3 = (item.ta[i] || 0) + (item.ta[i - 1] || 0) + (item.ta[i - 2] || 0);
        var hw3 = (item.ma[i] || 0) + (item.ma[i - 1] || 0) + (item.ma[i - 2] || 0);
        var p5 = (((item.ta[i - 3] || 0) + (item.ta[i - 4] || 0) + (item.ta[i - 5] || 0) + (item.ta[i - 6] || 0) + (item.ta[i - 7] || 0)) / 5) * 3;
        var rvol = hw3 > 0 ? w3 / hw3 : 0;
        var accel = p5 > 0 ? w3 / p5 : 0;
        if (rvol >= rTh && accel >= aTh) {
          var dpct = 0;
          if (item.tp && item.tp[i] != null && item.tp[i - 3] != null) {
            dpct = item.isComposite
              ? (item.tp[i] - item.tp[i - 3])
              : (item.tp[i - 3] > 0 ? ((item.tp[i] / item.tp[i - 3]) - 1) * 100 : 0);
          }
          var dir = dpct >= 0.15 ? 'up' : (dpct <= -0.15 ? 'down' : 'flat');
          var label = dir === 'up' ? '放量拉升' : (dir === 'down' ? '放量杀跌' : '放量分歧');
          var tSlot = SLOTS[i] || '';
          events.push({
            id: tradeDate + '|' + key + '|' + tSlot,
            key: key,
            name: item.name,
            idx: i,
            time: tSlot,
            w3: w3,
            rvol: rvol,
            accel: accel,
            dpct: dpct,
            dir: dir,
            label: label,
          });
          cd = cooldown;
        }
      }
    }
    events.sort(function (a, b) {
      return (b.idx - a.idx) || (ORDER.indexOf(a.key) - ORDER.indexOf(b.key));
    });
    return events;
  }

  function normalizeReadState(raw, tradeDate) {
    if (!raw || raw.trade_date !== tradeDate || !Array.isArray(raw.read_ids)) {
      return { trade_date: tradeDate || '', read_ids: [] };
    }
    return { trade_date: raw.trade_date, read_ids: raw.read_ids.slice() };
  }

  function unreadEvents(events, readState, tradeDate) {
    var norm = normalizeReadState(readState, tradeDate);
    var seen = new Set(norm.read_ids);
    return (events || []).filter(function (e) { return !seen.has(e.id); });
  }

  function markEventsRead(events, readState, tradeDate) {
    var norm = normalizeReadState(readState, tradeDate);
    var seen = new Set(norm.read_ids);
    (events || []).forEach(function (e) { seen.add(e.id); });
    return { trade_date: tradeDate || '', read_ids: Array.from(seen) };
  }

  function chartLegendItems(chartMode, base) {
    if (chartMode === 'min') {
      return [
        { cls: 'mv-lg-bar', label: '今日单分' },
        { cls: 'mv-lg-bar surge', label: '短时放量' },
        { cls: 'mv-lg-line dash', label: baseShortName(base) },
      ];
    }
    if (chartMode === 'cum') {
      return [
        { cls: 'mv-lg-line', label: '今日累计' },
        { cls: 'mv-lg-line dash', label: '昨日对标' },
        { cls: 'mv-lg-line med', label: '5日对比' },
        { cls: 'mv-lg-dot', label: '放量触发' },
      ];
    }
    return [
      { cls: 'mv-lg-line', label: '今日累计' },
      { cls: 'mv-lg-line dash', label: '昨日对标' },
      { cls: 'mv-lg-line med', label: '5日对比' },
      { cls: 'mv-lg-bar', label: '今日单分' },
      { cls: 'mv-lg-bar surge', label: '短时放量' },
      { cls: 'mv-lg-dot', label: '放量触发' },
    ];
  }

  var core = {
    SLOTS: SLOTS,
    ORDER: ORDER,
    STYLE_ORDER: STYLE_ORDER,
    KEY_LABELS: KEY_LABELS,
    normalizeOrder: normalizeOrder,
    reorderKeys: reorderKeys,
    sortRowKeys: sortRowKeys,
    normalizeAlertKeys: normalizeAlertKeys,
    baseDisplayName: baseDisplayName,
    baseShortName: baseShortName,
    buildComposite: buildComposite,
    withComposite: withComposite,
    computeMetrics: computeMetrics,
    detectSurges: detectSurges,
    normalizeReadState: normalizeReadState,
    unreadEvents: unreadEvents,
    markEventsRead: markEventsRead,
    chartLegendItems: chartLegendItems,
    fmtYi: fmtYi,
    fmtYi1: fmtYi1,
    fmtSign: fmtSign,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = core;
    return;
  }

  // ---------- Browser UI Controller ----------

  var POLL_MS = 10000;

  var st = {
    initialized: false,
    view: 'stock',            // 'stock' | 'market'
    sessionKnown: false,
    demo: false,
    cnOpen: false,
    data: null,
    loading: false,
    error: null,
    selectedKey: 'two',
    base: 'yday',             // 'yday' | 'med4'
    chartMode: 'combo',       // 'combo' (累计+逐分钟上下联动合并视图)
    feedFilter: 'all',        // 'all' | 'cur'
    highlightIdx: null,
    hoverIdx: null,
    rvolTh: 1.8,
    accelTh: 1.45,
    cooldown: 5,
    alertKeys: ORDER.slice(),
    customOrder: ORDER.slice(),
    sortBy: 'custom',         // 'custom' | 'cur' | 'deltaPct' | 'pred' | 'share' | 'rvol'
    sortDir: 'desc',          // 'desc' | 'asc'
    dragKey: null,
    readState: { trade_date: '', read_ids: [] },
    countdown: 10,
    hooks: {},
  };

  function el(id) { return document.getElementById(id); }

  function loadStorage(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) { return fallback; }
  }

  function saveStorage(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (_) {}
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function syncBodyView() {
    var isMarket = st.view === 'market';
    document.body.classList.toggle('view-market', isMarket);
    var mvHeader = el('mvHeader');
    var mvView = el('marketView');
    if (mvHeader) mvHeader.hidden = !isMarket;
    if (mvView) mvView.hidden = !isMarket;
    var navStock = el('navStock');
    var navMarket = el('navMarket');
    var isSector = document.body.classList.contains('view-sector-flow');
    if (navStock) {
      var stockOn = !isMarket && !isSector;
      navStock.classList.toggle('active', stockOn);
      navStock.setAttribute('aria-current', stockOn ? 'page' : 'false');
    }
    if (navMarket) {
      navMarket.classList.toggle('active', isMarket);
      navMarket.setAttribute('aria-current', isMarket ? 'page' : 'false');
    }
    if (isMarket) {
      if (st.sessionKnown && !st.demo && !st.data && !st.loading) fetchData(false);
      render();
    } else if (!isSector && st.hooks.onReturnStock) {
      st.hooks.onReturnStock();
    }
  }

  function leave() {
    if (st.view !== 'market') return;
    st.view = 'stock';
    syncBodyView();
  }

  function setView(view, opts) {
    if (view !== 'stock' && view !== 'market') return;
    if (typeof root.ChanSectorFlow !== 'undefined' && root.ChanSectorFlow && root.ChanSectorFlow.leave) {
      root.ChanSectorFlow.leave();
    }
    st.view = view;
    if (!(opts && opts.skipHash)) {
      try {
        if (view === 'market') {
          if (location.hash !== '#market') history.replaceState(null, '', '#market');
        } else if (location.hash === '#market' || location.hash === '#sector-flow') {
          history.replaceState(null, '', location.pathname + location.search);
        }
      } catch (_) {}
    }
    syncBodyView();
  }

  function updateReadStateForData() {
    if (!st.data || !st.data.trade_date) return;
    st.readState = normalizeReadState(st.readState, st.data.trade_date);
  }

  function fetchData(force) {
    if (st.demo || st.loading) return Promise.resolve();
    st.loading = true;
    var refreshBtn = el('mvRefreshBtn');
    if (refreshBtn) refreshBtn.disabled = true;
    var url = force ? '/api/market-volume?force=1' : '/api/market-volume';
    return fetch(url, { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (body) {
        if (body && body.mode === 'demo') {
          st.demo = true;
          st.data = null;
          st.error = null;
          return;
        }
        st.data = body;
        st.error = null;
        st.countdown = 10;
        updateReadStateForData();
        if (st.selectedKey !== 'two') {
          var idxObj = body && body.indices && body.indices[st.selectedKey];
          if (!idxObj || !idxObj.available) st.selectedKey = 'two';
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

  function renderSidebarAndFooter(events, unread, two) {
    var badge = el('navSurgeCount');
    var navMarket = el('navMarket');
    var unreadCount = unread.length;
    if (badge) {
      badge.textContent = String(unreadCount);
      badge.hidden = unreadCount === 0;
    }
    if (navMarket) navMarket.classList.toggle('has-surge', unreadCount > 0);

    var ticker = el('ftMarketTicker');
    if (!ticker) return;
    if (st.demo || !st.data || !two || !two.available) {
      ticker.hidden = true;
      return;
    }
    ticker.hidden = false;
    var latestUnread = unread[0] || null;
    var surgeSpan = latestUnread
      ? '<span class="ft-surge-txt">· ' + esc(latestUnread.time) + ' ' + esc(latestUnread.name) + ' ' + esc(latestUnread.label) + ' ›</span>'
      : '';
    ticker.classList.toggle('has-surge', !!latestUnread);
    ticker.innerHTML =
      '<span class="mv-dot-sm' + (st.cnOpen ? '' : ' off') + '" aria-hidden="true"></span>' +
      '<span>两市 ' + esc(Math.round(two.cur).toLocaleString('en-US')) + '亿 (' + esc(fmtSign(two.deltaPct, '%', 1)) + ') · 预估 ' + esc((two.pred / 10000).toFixed(2)) + '万亿</span>' +
      surgeSpan;
  }

  function render() {
    var emptyBox = el('mvEmpty');
    var contentBox = el('mvContent');
    var liveClock = el('mvLiveClock');
    var countdownTxt = el('mvCountdown');
    var pulseDot = el('mvPulseDot');
    var srcTag = el('mvSourceTag');

    if (st.demo) {
      renderSidebarAndFooter([], [], null);
      if (emptyBox && contentBox) {
        emptyBox.hidden = false;
        contentBox.hidden = true;
        el('mvEmptyTitle').textContent = '离线 demo 模式暂不提供大盘实时量能';
        el('mvEmptyDesc').textContent = '仅真实模式可用';
      }
      return;
    }

    if (!st.data || !st.data.available) {
      renderSidebarAndFooter([], [], null);
      if (emptyBox && contentBox) {
        emptyBox.hidden = false;
        contentBox.hidden = true;
        el('mvEmptyTitle').textContent = st.error ? '大盘量能暂不可用（' + st.error + '）' : '正在加载大盘量能…';
        el('mvEmptyDesc').textContent = st.error ? '可点击顶栏「刷新」重试' : '';
      }
      return;
    }

    var data = st.data;
    var metrics = {};
    for (var i = 0; i < ORDER.length; i++) {
      metrics[ORDER[i]] = computeMetrics(data, ORDER[i], st.base);
    }
    var two = metrics.two;
    var allEvents = detectSurges(data, { rvolTh: st.rvolTh, accelTh: st.accelTh, cooldown: st.cooldown });
    var events = detectSurges(data, { rvolTh: st.rvolTh, accelTh: st.accelTh, cooldown: st.cooldown, allowedKeys: st.alertKeys });
    var unread = unreadEvents(events, st.readState, data.trade_date);
    var unreadIds = new Set(unread.map(function (e) { return e.id; }));

    renderSidebarAndFooter(events, unread, two);

    if (st.view !== 'market') return;

    if (emptyBox && contentBox) {
      emptyBox.hidden = true;
      contentBox.hidden = false;
    }

    var slot = data.current_slot || '--:--';
    if (liveClock) liveClock.textContent = (data.trade_date ? data.trade_date.slice(5) + ' ' : '') + slot;
    if (countdownTxt) countdownTxt.textContent = st.cnOpen ? ('· ' + st.countdown + 's') : '· 已收盘';
    if (pulseDot) pulseDot.classList.toggle('paused', !st.cnOpen);
    if (srcTag) {
      srcTag.textContent = data.stale ? (data.source_label + ' · 旧缓存') : data.source_label;
      srcTag.classList.toggle('on', !!data.degraded);
    }

    // Hero KPI Strip
    var sh = data.indices.sh000001;
    var sz = data.indices.sz399001;
    var mIdx = data.minute_idx || 0;
    var shCur = sh && sh.available ? sumRange(sh.ta, mIdx) : 0;
    var szCur = sz && sz.available ? sumRange(sz.ta, mIdx) : 0;

    el('mvKpiTimeTag').textContent = '截至 ' + slot;
    el('mvKpiTotal').textContent = Math.round(two.cur).toLocaleString('en-US');
    el('mvKpiSplit').textContent = '沪 ' + Math.round(shCur).toLocaleString('en-US') + '亿 · 深 ' + Math.round(szCur).toLocaleString('en-US') + '亿';

    var histN = (data.hist_days && data.hist_days.length) || 4;
    var baseFull = baseDisplayName(st.base);
    var baseShort = baseShortName(st.base);
    el('mvKpiBaseLabel').textContent = baseFull;
    el('mvThBaseLabel').textContent = baseShort;
    el('mvThShareLabel').textContent = '占两市 (' + baseShort + ')';
    el('mvStyleSub').textContent = baseFull;
    el('mvKpiBaseRef').textContent = Math.round(two.baseSame).toLocaleString('en-US') + '亿';

    el('mvKpiDeltaAmt').innerHTML = esc(fmtSign(two.deltaAmt, '', 0)) + '<span class="mv-kpi-unit">亿</span>';
    var pctEl = el('mvKpiDeltaPct');
    pctEl.textContent = fmtSign(two.deltaPct, '%', 2);
    pctEl.className = 'mv-kpi-pill ' + (two.deltaPct >= 0 ? 'pos' : 'neg');
    var altBase = st.base === 'yday' ? 'med4' : 'yday';
    var altTwo = computeMetrics(data, 'two', altBase);
    el('mvKpiDeltaSub').textContent = baseShortName(altBase) + ' ' + fmtSign(altTwo.deltaAmt, '亿', 0) + ' (' + fmtSign(altTwo.deltaPct, '%', 1) + ')';

    el('mvKpiPred').textContent = (two.pred / 10000).toFixed(2);
    var predVsYday = two.yFull > 0 ? (two.pred / two.yFull - 1) * 100 : 0;
    el('mvKpiPredSub').textContent = '昨全天 ' + (two.yFull / 10000).toFixed(2) + '万亿 (' + fmtSign(predVsYday, '%', 1) + ') · 权重 ' + (two.medWeight * 100).toFixed(1) + '%';
    el('mvPredExplain').textContent = '按近' + histN + '个历史交易日截至 ' + slot + ' 的成交占比中位数 (' + (two.medWeight * 100).toFixed(1) + '%) 折算全天约 ' + (two.pred / 10000).toFixed(2) + ' 万亿；线性外推 ' + (two.predLin / 10000).toFixed(2) + ' 万亿。';

    el('mvKpiRvol').textContent = two.rvol.toFixed(2);
    var rCard = el('mvKpiRhythmCard');
    var rTag = el('mvKpiRhythmTag');
    var isSurging = two.rvol >= Math.max(1.3, st.rvolTh - 0.15) && two.accel >= Math.max(1.15, st.accelTh - 0.1);
    rCard.classList.toggle('is-surge', isSurging);
    if (isSurging) {
      var dir = two.dpct3 >= 0.15 ? 'up' : (two.dpct3 <= -0.15 ? 'down' : 'gold');
      rTag.className = 'mv-tag mv-tag-' + dir;
      rTag.textContent = dir === 'up' ? '放量拉升' : (dir === 'down' ? '放量杀跌' : '放量分歧');
    } else if (two.rvol >= 1.35) {
      rTag.className = 'mv-tag mv-tag-gold';
      rTag.textContent = '活跃';
    } else {
      rTag.className = 'mv-tag mv-tag-flat';
      rTag.textContent = '平稳';
    }
    el('mvKpiRhythmSub').textContent = '3分 ' + Math.round(two.w3) + '亿 · 环比前5分 ' + two.accel.toFixed(2) + '×';

    // 表头排序态
    Array.prototype.forEach.call(document.querySelectorAll('#mvTablePanel th[data-sort]'), function (th) {
      var col = th.dataset.sort;
      var active = st.sortBy === col;
      th.classList.toggle('sort-on', active);
      th.setAttribute('aria-sort', active ? (st.sortDir === 'asc' ? 'ascending' : 'descending') : 'none');
      var ind = th.querySelector('.mv-sort-ind');
      if (ind) ind.textContent = active ? (st.sortDir === 'asc' ? '↑' : '↓') : '';
    });
    var resetOrderBtn = el('mvResetOrderBtn');
    if (resetOrderBtn) {
      var isDefaultCustom = st.sortBy === 'custom' && JSON.stringify(st.customOrder) === JSON.stringify(ORDER);
      resetOrderBtn.hidden = isDefaultCustom;
    }

    // Table（支持拖拽自定义顺序 + 点击列头排序）
    var rowKeys = sortRowKeys(st.customOrder, metrics, st.sortBy, st.sortDir);
    var tbody = el('mvIdxTbody');
    tbody.innerHTML = rowKeys.map(function (k) {
      var x = metrics[k];
      var sel = st.selectedKey === k ? ' selected' : '';
      var totCls = k === 'two' ? ' is-total' : '';
      var dragAttr = k === 'two' ? '' : ' draggable="true"';
      var grip = k === 'two'
        ? '<span class="mv-drag-grip fixed" aria-hidden="true"></span>'
        : '<span class="mv-drag-grip" title="拖动调整顺序" aria-hidden="true">⋮⋮</span>';
      if (!x.available) {
        return '<tr class="degraded' + sel + '" data-key="' + esc(k) + '"' + dragAttr + '>' +
          '<td><div class="mv-idx-row">' + grip + '<div class="mv-idx-cell"><span class="mv-idx-name">' + esc(x.name) + '</span><span class="mv-idx-meta">' + esc(x.secid) + '</span></div></div></td>' +
          '<td colspan="6" style="text-align:center;" class="faint">备源暂缺</td></tr>';
      }
      var pCls = x.pct > 0 ? 'up' : (x.pct < 0 ? 'down' : '');
      var dCls = x.deltaPct >= 8 ? 'gold' : (x.deltaPct < 0 ? 'dim' : '');
      var shareNow = k === 'two' ? 100 : (two.cur > 0 ? x.cur / two.cur * 100 : 0);
      var shareBase = k === 'two' ? 100 : (two.baseSame > 0 ? x.baseSame / two.baseSame * 100 : 0);
      var shareDiff = shareNow - shareBase;
      var shareHtml = k === 'two'
        ? '<span class="faint">100%</span>'
        : '<span class="mono">' + shareNow.toFixed(1) + '%</span><span class="mv-share-diff mono ' + (shareDiff >= 0.4 ? 'gold' : 'faint') + '">' + (shareDiff >= 0 ? '▲+' : '▼−') + Math.abs(shareDiff).toFixed(1) + 'pp</span>';

      var rTh = k === 'two' ? Math.max(1.3, st.rvolTh - 0.15) : st.rvolTh;
      var aTh = k === 'two' ? Math.max(1.15, st.accelTh - 0.1) : st.accelTh;
      var rBadge = '<span class="mono dim">' + x.rvol.toFixed(2) + '×</span>';
      if (x.rvol >= rTh && x.accel >= aTh) {
        var rDir = x.dpct3 >= 0.15 ? 'up' : (x.dpct3 <= -0.15 ? 'down' : 'gold');
        var rLbl = rDir === 'up' ? '放量拉升' : (rDir === 'down' ? '放量杀跌' : '放量分歧');
        rBadge = '<span class="mv-tag mv-tag-' + rDir + '">' + x.rvol.toFixed(2) + '× ' + rLbl + '</span>';
      } else if (x.rvol >= 1.45) {
        rBadge = '<span class="mv-tag mv-tag-gold">' + x.rvol.toFixed(2) + '× 活跃</span>';
      }

      var kBtn = x.can_kline ? '<button type="button" class="mv-kline-link" data-jump="' + esc(k) + '" data-name="' + esc(x.name) + '">K线 ›</button>' : '';
      return '<tr class="' + totCls + sel + '" data-key="' + esc(k) + '"' + dragAttr + '>' +
        '<td><div class="mv-idx-row">' + grip + '<div class="mv-idx-cell">' +
        '<span class="mv-idx-name">' + esc(x.name) + ' <span class="mono ' + pCls + '" style="font-size:12px;">' + esc(fmtSign(x.pct, '%', 2)) + '</span></span>' +
        '<span class="mv-idx-meta">' + esc(x.secid) + (x.price != null ? ' · ' + x.price.toFixed(2) : '') + '</span>' +
        '</div></div></td>' +
        '<td class="mono" style="font-weight:600;">' + esc(fmtYi(x.cur)) + '</td>' +
        '<td><div class="mv-delta-cell"><span class="mv-delta-pct ' + dCls + '">' + esc(fmtSign(x.deltaPct, '%', 1)) + '</span><span class="mv-delta-abs">' + esc(fmtSign(x.deltaAmt, '亿', 0)) + '</span></div></td>' +
        '<td class="mono dim">' + esc(fmtYi(x.pred)) + '</td>' +
        '<td>' + shareHtml + '</td>' +
        '<td>' + rBadge + '</td>' +
        '<td>' + kBtn + '</td>' +
        '</tr>';
    }).join('');

    // Style bars（顺序与宽基自定义/排序顺序保持一致）
    var styleKeys = rowKeys.filter(function (k) { return k !== 'two'; });
    var styleItems = styleKeys.map(function (k) { return metrics[k]; }).filter(function (x) { return x && x.available; });
    var maxAbs = Math.max.apply(null, [20].concat(styleItems.map(function (x) { return Math.abs(x.deltaPct); })));
    el('mvStyleBars').innerHTML = styleItems.map(function (x) {
      var pos = x.deltaPct >= 0;
      var w = Math.min(50, Math.abs(x.deltaPct) / maxAbs * 50);
      var left = pos ? 50 : (50 - w);
      var pCls = x.pct >= 0 ? 'up' : 'down';
      return '<div class="mv-style-row" data-key="' + esc(x.key) + '">' +
        '<div class="mv-style-top">' +
        '<span class="mv-style-name">' + esc(x.name) + '<span class="mono ' + pCls + '" style="font-size:11px;">' + esc(fmtSign(x.pct, '%', 2)) + '</span></span>' +
        '<span class="mv-style-vals"><span class="dim">' + esc(fmtYi1(x.cur)) + '亿</span><span class="' + (pos ? 'gold' : 'faint') + '" style="font-weight:600;min-width:52px;text-align:right;">' + esc(fmtSign(x.deltaPct, '%', 1)) + '</span></span>' +
        '</div>' +
        '<div class="mv-bar-track"><div class="mv-bar-center"></div><div class="mv-bar-fill ' + (pos ? 'pos' : 'neg') + '" style="left:' + left.toFixed(1) + '%;width:' + w.toFixed(1) + '%;"></div></div>' +
        '</div>';
    }).join('');

    // Surge Event Feed + Mark Read button
    var shown = st.feedFilter === 'cur' ? events.filter(function (e) { return e.key === st.selectedKey; }) : events;
    var feedCount = el('mvFeedCount');
    if (feedCount) {
      feedCount.textContent = unread.length > 0
        ? (unread.length + ' 未读 / ' + shown.length + ' 条')
        : (shown.length + ' 条');
    }
    var markBtn = el('mvMarkReadBtn');
    if (markBtn) {
      markBtn.disabled = unread.length === 0;
      markBtn.textContent = unread.length > 0 ? '已读' : '已全部已读';
      markBtn.title = unread.length > 0 ? '将当前未读放量提醒标记为已读' : '当前无未读提醒';
    }
    renderAlertTargetChips();

    var feedEl = el('mvFeedList');
    if (!shown.length) {
      feedEl.innerHTML = '<div class="mv-ev-empty">' + (st.alertKeys.length ? '暂无放量提醒' : '未勾选提醒标的') + '</div>';
    } else {
      feedEl.innerHTML = shown.map(function (e) {
        var tCls = e.dir === 'up' ? 'mv-tag-up' : (e.dir === 'down' ? 'mv-tag-down' : 'mv-tag-gold');
        var act = (st.highlightIdx === e.idx && st.selectedKey === e.key) ? ' active' : '';
        var isUnread = unreadIds.has(e.id);
        var pCls = e.dpct >= 0 ? 'up' : 'down';
        return '<div class="mv-ev-card' + act + (isUnread ? ' unread' : ' read') + '" data-ev-key="' + esc(e.key) + '" data-ev-idx="' + e.idx + '">' +
          '<div class="mv-ev-top">' +
          (isUnread ? '<span class="mv-unread-dot" aria-label="未读"></span>' : '') +
          '<span class="mv-ev-time">' + esc(e.time) + '</span>' +
          '<span class="mv-ev-idx">' + esc(e.name) + '</span>' +
          '<span class="mv-tag ' + tCls + '">' + esc(e.label) + '</span>' +
          '</div>' +
          '<div class="mv-ev-metrics">' +
          '<span>3分 <b style="color:var(--fg)">' + e.w3.toFixed(1) + '亿</b></span>' +
          '<span>RVOL <b class="gold">' + e.rvol.toFixed(2) + '×</b></span>' +
          '<span>环比 <b style="color:var(--fg)">' + e.accel.toFixed(2) + '×</b></span>' +
          '<span class="' + pCls + '">' + esc(fmtSign(e.dpct, '%', 2)) + '</span>' +
          '</div>' +
          '</div>';
      }).join('');
    }

    // Chart title & dynamic legend
    var curMap = withComposite(data);
    var curObj = curMap[st.selectedKey] || curMap.two;
    el('mvChartTitle').textContent = curObj.name + ' · 量能走势';
    el('mvResetTwoBtn').hidden = st.selectedKey === 'two';
    el('mvChartSub').textContent = st.selectedKey === 'two'
      ? (baseShort + ' ' + fmtSign(two.deltaPct, '%', 1))
      : (curObj.secid + ' · ' + baseShort + ' ' + fmtSign(metrics[st.selectedKey].deltaPct, '%', 1));
    var lgEl = el('mvChartLegend');
    if (lgEl) {
      lgEl.innerHTML = chartLegendItems(st.chartMode, st.base).map(function (it) {
        return '<span class="mv-lg-item"><span class="' + it.cls + '"></span>' + esc(it.label) + '</span>';
      }).join('');
    }

    drawChart(allEvents);
  }

  function renderAlertTargetChips() {
    var box = el('mvAlertTargets');
    if (!box) return;
    var active = new Set(st.alertKeys);
    box.innerHTML = ORDER.map(function (k) {
      var on = active.has(k);
      return '<button type="button" class="mv-target-chip' + (on ? ' on' : '') + '" data-alert-key="' + esc(k) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(KEY_LABELS[k] || k) + '</button>';
    }).join('');
  }

  // 合图绘制：上区累计量能对比 + 下区逐分钟柱状图（共享全天 241 槽时间轴）；
  // 下区高度按昨日最高单分柱定标，超高单分柱允许柔和穿透进入上方累计曲线区，既不压扁日常柱也不遮挡曲线。
  function drawChart(events) {
    var canvas = el('mvCanvas');
    if (!canvas || st.view !== 'market' || !st.data || !st.data.available) return;
    var map = withComposite(st.data);
    var o = map[st.selectedKey] || map.two;
    if (!o || !o.available) return;

    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var rect = canvas.getBoundingClientRect();
    if (rect.width < 20) return;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    var ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    var W = rect.width, H = rect.height;
    var pad = { top: 12, right: 16, bottom: 24, left: 56 };
    var pw = W - pad.left - pad.right;
    var ph = H - pad.top - pad.bottom;

    var m = Math.min(st.data.minute_idx || (o.ta.length - 1), o.ta.length - 1);
    var totalSlots = SLOTS.length;  // 始终全天 241 槽（09:30–15:00），午盘后自然推进不截断

    var cumTop = pad.top;
    var gap = 16;
    var cumH = Math.round((ph - gap) * 0.61);
    var cumBot = cumTop + cumH;
    var minTop = cumBot + gap;
    var minBot = pad.top + ph;
    var minH = Math.max(24, minBot - minTop);

    var cGold = cssVar('--gold');
    var cGoldSoft = cssVar('--gold-soft');
    var cLine = cssVar('--line');
    var cLine2 = cssVar('--line2');
    var cFaint = cssVar('--faint');
    var cDim = cssVar('--dim');
    var cUp = cssVar('--up');
    var cDown = cssVar('--down');
    var cPanel = cssVar('--panel');

    var todayCum = [], ydayCum = [], medCum = [];
    var todayMin = [], ydayMin = [], medMin = [];
    var ct = 0, cy = 0, cm = 0;
    for (var i = 0; i < totalSlots; i++) {
      var yv = (o.ya && o.ya[i]) || 0;
      var mv = (o.ma && o.ma[i]) || 0;
      ydayMin.push(yv);
      medMin.push(mv);
      cy += yv; ydayCum.push(cy);
      cm += mv; medCum.push(cm);
      if (i <= m) {
        var tv = (o.ta && o.ta[i]) || 0;
        todayMin.push(tv);
        ct += tv; todayCum.push(ct);
      }
    }

    var baseCum = st.base === 'yday' ? ydayCum : medCum;
    var baseMin = st.base === 'yday' ? ydayMin : medMin;

    var maxCum = 1;
    todayCum.forEach(function (v) { if (v > maxCum) maxCum = v; });
    ydayCum.forEach(function (v) { if (v > maxCum) maxCum = v; });
    medCum.forEach(function (v) { if (v > maxCum) maxCum = v; });
    maxCum *= 1.08;

    // 逐分钟区默认标尺按昨日最高单分柱定标（×1.15），无昨日数据时回落基准/今日最高
    var ydayMinPeak = 0;
    ydayMin.forEach(function (v) { if (v > ydayMinPeak) ydayMinPeak = v; });
    if (ydayMinPeak <= 0) {
      baseMin.forEach(function (v) { if (v > ydayMinPeak) ydayMinPeak = v; });
    }
    if (ydayMinPeak <= 0) {
      todayMin.forEach(function (v) { if (v > ydayMinPeak) ydayMinPeak = v; });
    }
    var minScaleMax = Math.max(0.5, ydayMinPeak * 1.15);

    var xOf = function (idx) { return pad.left + (idx / (totalSlots - 1)) * pw; };
    var yCum = function (val) { return cumTop + cumH - (val / maxCum) * cumH; };
    var yMin = function (val) { return minBot - (val / minScaleMax) * minH; };

    function fmtAxis(val) {
      if (val <= 0) return '0亿';
      if (val >= 10000) return (val / 10000).toFixed(1) + '万';
      if (val >= 10) return Math.round(val) + '亿';
      return val.toFixed(1) + '亿';
    }

    // 网格与 Y 轴刻度（上区累计 + 下区单分）
    ctx.font = '11px ui-monospace, SF Mono, Menlo, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (var s = 0; s <= 3; s++) {
      var val = (maxCum / 3) * s;
      var y = yCum(val);
      ctx.strokeStyle = cLine;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(W - pad.right, y); ctx.stroke();
      ctx.fillStyle = cFaint;
      ctx.fillText(fmtAxis(val), pad.left - 8, y);
    }

    // 下区分隔基线与单分刻度（0 与 昨日最高标尺）
    ctx.strokeStyle = cLine;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(pad.left, minTop); ctx.lineTo(W - pad.right, minTop); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(pad.left, minBot); ctx.lineTo(W - pad.right, minBot); ctx.stroke();
    ctx.fillStyle = cFaint;
    ctx.fillText(fmtAxis(minScaleMax), pad.left - 8, minTop + 3);
    ctx.fillText('0亿', pad.left - 8, minBot - 2);

    // 午间分界竖虚线（11:30/13:00）
    var xNoon = xOf(120);
    ctx.save();
    ctx.strokeStyle = cLine;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    ctx.beginPath(); ctx.moveTo(xNoon, cumTop); ctx.lineTo(xNoon, minBot); ctx.stroke();
    ctx.restore();

    // X 轴时间刻度（完整全天 09:30 / 10:30 / 11:30-13:00 / 14:00 / 15:00）
    var xTicks = [
      [0, '09:30'],
      [60, '10:30'],
      [120, '11:30/13:00'],
      [180, '14:00'],
      [240, '15:00'],
    ];
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    xTicks.forEach(function (tk) {
      ctx.fillStyle = cFaint;
      ctx.fillText(tk[1], xOf(tk[0]), H - 17);
    });

    var keyEvents = (events || []).filter(function (e) { return e.key === st.selectedKey; });
    var surgeSet = new Set(keyEvents.map(function (e) { return e.idx; }));

    // 1) 先画逐分钟柱状图：正常柱在下区，超高柱柔和向上穿透插入上区累计曲线区域（置于曲线底层不遮挡）
    var bw = Math.max(1.5, (pw / totalSlots) * 0.72);
    for (var b = 0; b <= m; b++) {
      var bx = xOf(b) - bw / 2;
      var rawY = yMin(todayMin[b]);
      var isSurgeBar = surgeSet.has(b) || surgeSet.has(b + 1) || surgeSet.has(b + 2);
      var isHl = st.highlightIdx !== null && Math.abs(b - st.highlightIdx) <= 1;
      var barColor = isHl ? cUp : (isSurgeBar ? cGold : cLine2);
      if (rawY >= minTop) {
        var bh = Math.max(1, minBot - rawY);
        ctx.fillStyle = barColor;
        ctx.fillRect(bx, rawY, bw, bh);
      } else {
        // 下区部分实色画满
        ctx.fillStyle = barColor;
        ctx.fillRect(bx, minTop, bw, minBot - minTop);
        // 超高溢出部分向上穿透进累计区：柔和半透明 + 顶部 2px 实色帽
        var topY = Math.max(cumTop + 4, rawY);
        ctx.save();
        ctx.fillStyle = barColor;
        ctx.globalAlpha = isHl ? 0.55 : (isSurgeBar ? 0.40 : 0.24);
        ctx.fillRect(bx, topY, bw, minTop - topY);
        ctx.globalAlpha = isHl ? 0.95 : (isSurgeBar ? 0.85 : 0.65);
        ctx.fillRect(bx, topY, bw, 2);
        ctx.restore();
      }
    }

    // 逐分钟基准参考虚线（下区，限制在下区上方少量余量内）
    ctx.save();
    ctx.strokeStyle = cDim;
    ctx.lineWidth = 1.15;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    baseMin.forEach(function (v, idx) {
      var yy = Math.max(cumTop + 4, yMin(v));
      idx === 0 ? ctx.moveTo(xOf(idx), yy) : ctx.lineTo(xOf(idx), yy);
    });
    ctx.stroke();
    ctx.restore();

    // 2) 再画上区累计对比曲线（5日对比实线、昨日对标虚线、差额面积、今日累计金线与放量触发点）
    ctx.strokeStyle = cLine2;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    medCum.forEach(function (v, idx) { idx === 0 ? ctx.moveTo(xOf(idx), yCum(v)) : ctx.lineTo(xOf(idx), yCum(v)); });
    ctx.stroke();

    ctx.save();
    ctx.strokeStyle = cDim;
    ctx.lineWidth = 1.3;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ydayCum.forEach(function (v, idx) { idx === 0 ? ctx.moveTo(xOf(idx), yCum(v)) : ctx.lineTo(xOf(idx), yCum(v)); });
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    for (var k = 0; k <= m; k++) k === 0 ? ctx.moveTo(xOf(k), yCum(todayCum[k])) : ctx.lineTo(xOf(k), yCum(todayCum[k]));
    for (var r = m; r >= 0; r--) ctx.lineTo(xOf(r), yCum(baseCum[r]));
    ctx.closePath();
    ctx.fillStyle = cGoldSoft;
    ctx.globalAlpha = 0.52;
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = cGold;
    ctx.lineWidth = 2.1;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    todayCum.forEach(function (v, idx) { idx === 0 ? ctx.moveTo(xOf(idx), yCum(v)) : ctx.lineTo(xOf(idx), yCum(v)); });
    ctx.stroke();

    keyEvents.forEach(function (ev) {
      if (ev.idx <= m) {
        var cx = xOf(ev.idx), cy = yCum(todayCum[ev.idx]);
        ctx.beginPath();
        ctx.arc(cx, cy, st.highlightIdx === ev.idx ? 5.5 : 3.6, 0, Math.PI * 2);
        ctx.fillStyle = ev.dir === 'up' ? cUp : (ev.dir === 'down' ? cDown : cGold);
        ctx.fill();
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = cPanel;
        ctx.stroke();
      }
    });

    ctx.beginPath();
    ctx.arc(xOf(m), yCum(todayCum[m]), 3.8, 0, Math.PI * 2);
    ctx.fillStyle = cGold;
    ctx.fill();

    // 贯通上下两区的悬停/高亮垂直引导线
    var guideIdx = st.hoverIdx !== null ? st.hoverIdx : st.highlightIdx;
    if (guideIdx !== null && guideIdx < totalSlots) {
      var gx = xOf(guideIdx);
      ctx.save();
      ctx.strokeStyle = cGold;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.beginPath(); ctx.moveTo(gx, cumTop); ctx.lineTo(gx, minBot); ctx.stroke();
      ctx.restore();
    }

    canvas._meta = {
      pad: pad, pw: pw, ph: ph, totalSlots: totalSlots,
      todayCum: todayCum, ydayCum: ydayCum, medCum: medCum,
      todayMin: todayMin, ydayMin: ydayMin, medMin: medMin,
      m: m, base: st.base, name: o.name,
    };
  }

  function wireEvents() {
    var navStock = el('navStock');
    var navMarket = el('navMarket');
    if (navStock) navStock.addEventListener('click', function () { setView('stock'); });
    if (navMarket) navMarket.addEventListener('click', function () { setView('market'); });
    var ftTicker = el('ftMarketTicker');
    if (ftTicker) ftTicker.addEventListener('click', function () { setView('market'); });
    var backBtn = el('mvBackStockBtn');
    if (backBtn) backBtn.addEventListener('click', function () { setView('stock'); });

    function savePrefs() {
      saveStorage(PREFS_STORAGE_KEY, {
        rvolTh: st.rvolTh,
        accelTh: st.accelTh,
        cooldown: st.cooldown,
        alertKeys: st.alertKeys,
        customOrder: st.customOrder,
        sortBy: st.sortBy,
        sortDir: st.sortDir,
      });
    }

    var baseSeg = el('mvBaseSeg');
    if (baseSeg) baseSeg.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b || !b.dataset.base) return;
      st.base = b.dataset.base;
      baseSeg.querySelectorAll('button').forEach(function (x) { x.classList.toggle('active', x === b); });
      render();
    });

    var refreshBtn = el('mvRefreshBtn');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { fetchData(true); });

    var resetTwo = el('mvResetTwoBtn');
    if (resetTwo) resetTwo.addEventListener('click', function () {
      st.selectedKey = 'two';
      st.highlightIdx = null;
      render();
    });

    var resetOrderBtn = el('mvResetOrderBtn');
    if (resetOrderBtn) resetOrderBtn.addEventListener('click', function () {
      st.customOrder = ORDER.slice();
      st.sortBy = 'custom';
      st.sortDir = 'desc';
      savePrefs();
      render();
    });

    var tblPanel = el('mvTablePanel');
    if (tblPanel) tblPanel.addEventListener('click', function (e) {
      var th = e.target.closest('th[data-sort]');
      if (!th) return;
      var col = th.dataset.sort;
      if (!SORT_COLS[col]) return;
      if (st.sortBy !== col) {
        st.sortBy = col;
        st.sortDir = 'desc';
      } else if (st.sortDir === 'desc') {
        st.sortDir = 'asc';
      } else {
        st.sortBy = 'custom';
        st.sortDir = 'desc';
      }
      savePrefs();
      render();
    });

    var tbody = el('mvIdxTbody');
    if (tbody) {
      tbody.addEventListener('click', function (e) {
        var jump = e.target.closest('.mv-kline-link');
        if (jump) {
          e.stopPropagation();
          var code = jump.dataset.jump, name = jump.dataset.name;
          setView('stock');
          if (st.hooks.openCode) st.hooks.openCode(code, name);
          return;
        }
        var tr = e.target.closest('tr');
        if (!tr || tr.classList.contains('degraded')) return;
        st.selectedKey = tr.dataset.key;
        st.highlightIdx = null;
        render();
      });
      tbody.addEventListener('dragstart', function (e) {
        var tr = e.target.closest('tr[draggable="true"]');
        if (!tr) return;
        st.dragKey = tr.dataset.key;
        tr.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          try { e.dataTransfer.setData('text/plain', st.dragKey); } catch (_) {}
        }
      });
      tbody.addEventListener('dragover', function (e) {
        if (!st.dragKey) return;
        var tr = e.target.closest('tr[draggable="true"]');
        if (!tr || tr.dataset.key === st.dragKey) return;
        e.preventDefault();
        Array.prototype.forEach.call(tbody.querySelectorAll('tr.drag-over'), function (x) {
          if (x !== tr) x.classList.remove('drag-over');
        });
        tr.classList.add('drag-over');
      });
      tbody.addEventListener('dragleave', function (e) {
        var tr = e.target.closest('tr.drag-over');
        if (tr && !tr.contains(e.relatedTarget)) tr.classList.remove('drag-over');
      });
      tbody.addEventListener('drop', function (e) {
        if (!st.dragKey) return;
        var tr = e.target.closest('tr[draggable="true"]');
        e.preventDefault();
        var fromKey = st.dragKey;
        st.dragKey = null;
        Array.prototype.forEach.call(tbody.querySelectorAll('tr.drag-over, tr.dragging'), function (x) {
          x.classList.remove('drag-over', 'dragging');
        });
        if (!tr || tr.dataset.key === fromKey) return;
        // 若当前在列排序下拖动，先以当前可见顺序为底再重排，所见即所得
        var baseOrder = st.sortBy === 'custom'
          ? st.customOrder
          : Array.prototype.map.call(tbody.querySelectorAll('tr[data-key]'), function (r) { return r.dataset.key; });
        st.customOrder = reorderKeys(baseOrder, fromKey, tr.dataset.key);
        st.sortBy = 'custom';
        savePrefs();
        render();
      });
      tbody.addEventListener('dragend', function () {
        st.dragKey = null;
        Array.prototype.forEach.call(tbody.querySelectorAll('tr.drag-over, tr.dragging'), function (x) {
          x.classList.remove('drag-over', 'dragging');
        });
      });
    }

    var styleBars = el('mvStyleBars');
    if (styleBars) styleBars.addEventListener('click', function (e) {
      var row = e.target.closest('.mv-style-row');
      if (!row) return;
      st.selectedKey = row.dataset.key;
      st.highlightIdx = null;
      render();
    });

    var feedFilter = el('mvFeedFilterSeg');
    if (feedFilter) feedFilter.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b || !b.dataset.f) return;
      st.feedFilter = b.dataset.f;
      feedFilter.querySelectorAll('button').forEach(function (x) { x.classList.toggle('active', x === b); });
      render();
    });

    var markReadBtn = el('mvMarkReadBtn');
    if (markReadBtn) markReadBtn.addEventListener('click', function () {
      if (!st.data) return;
      var events = detectSurges(st.data, { rvolTh: st.rvolTh, accelTh: st.accelTh, cooldown: st.cooldown, allowedKeys: st.alertKeys });
      st.readState = markEventsRead(events, st.readState, st.data.trade_date);
      saveStorage(READ_STORAGE_KEY, st.readState);
      render();
    });

    var feedList = el('mvFeedList');
    if (feedList) feedList.addEventListener('click', function (e) {
      var card = e.target.closest('.mv-ev-card');
      if (!card) return;
      st.selectedKey = card.dataset.evKey;
      st.highlightIdx = Number(card.dataset.evIdx);
      render();
    });

    var threshBtn = el('mvThreshBtn');
    var threshBox = el('mvThreshBox');
    if (threshBtn && threshBox) threshBtn.addEventListener('click', function () {
      threshBox.hidden = !threshBox.hidden;
      threshBtn.classList.toggle('on', !threshBox.hidden);
    });

    var alertBox = el('mvAlertTargets');
    if (alertBox) alertBox.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-alert-key]');
      if (!btn) return;
      var k = btn.dataset.alertKey;
      if (ORDER.indexOf(k) < 0) return;
      var idx = st.alertKeys.indexOf(k);
      if (idx >= 0) st.alertKeys.splice(idx, 1);
      else st.alertKeys.push(k);
      savePrefs();
      render();
    });

    var rvolRange = el('mvRvolRange');
    var accelRange = el('mvAccelRange');
    var coolRange = el('mvCoolRange');
    if (rvolRange) {
      rvolRange.value = String(st.rvolTh);
      el('mvRvolOut').textContent = st.rvolTh.toFixed(1) + '×';
      rvolRange.addEventListener('input', function (e) {
        st.rvolTh = Number(e.target.value);
        el('mvRvolOut').textContent = st.rvolTh.toFixed(1) + '×';
        savePrefs();
        render();
      });
    }
    if (accelRange) {
      accelRange.value = String(st.accelTh);
      el('mvAccelOut').textContent = st.accelTh.toFixed(2) + '×';
      accelRange.addEventListener('input', function (e) {
        st.accelTh = Number(e.target.value);
        el('mvAccelOut').textContent = st.accelTh.toFixed(2) + '×';
        savePrefs();
        render();
      });
    }
    if (coolRange) {
      coolRange.value = String(st.cooldown);
      el('mvCoolOut').textContent = st.cooldown + '分';
      coolRange.addEventListener('input', function (e) {
        st.cooldown = Number(e.target.value);
        el('mvCoolOut').textContent = st.cooldown + '分';
        savePrefs();
        render();
      });
    }

    var canvas = el('mvCanvas');
    var tip = el('mvChartTip');
    if (canvas && tip) {
      canvas.addEventListener('mousemove', function (e) {
        var meta = canvas._meta;
        if (!meta) return;
        var rect = canvas.getBoundingClientRect();
        var x = e.clientX - rect.left;
        if (x < meta.pad.left || x > rect.width - meta.pad.right) {
          st.hoverIdx = null;
          tip.classList.remove('on');
          drawChart(detectSurges(st.data, { rvolTh: st.rvolTh, accelTh: st.accelTh, cooldown: st.cooldown }));
          return;
        }
        var idx = Math.max(0, Math.min(meta.totalSlots - 1, Math.round(((x - meta.pad.left) / meta.pw) * (meta.totalSlots - 1))));
        st.hoverIdx = idx;
        var hasToday = idx <= meta.m;
        var tc = hasToday ? meta.todayCum[idx] : null;
        var yc = meta.ydayCum[idx];
        var mc = meta.medCum[idx];
        var refCum = meta.base === 'yday' ? yc : mc;
        var diffCum = hasToday ? (tc - refCum) : null;
        var dpctCum = (hasToday && refCum > 0) ? (tc / refCum - 1) * 100 : null;
        var tm = hasToday ? meta.todayMin[idx] : null;
        var ym = meta.ydayMin[idx];
        var mm = meta.medMin[idx];
        var refShort = baseShortName(meta.base);
        tip.innerHTML =
          '<div class="mv-ct-t">' + esc(SLOTS[idx]) + ' · ' + esc(meta.name) + '</div>' +
          '<div class="mv-ct-sec">累计</div>' +
          (hasToday ? '<div class="mv-ct-r"><span>今日累计</span><b>' + esc(fmtYi1(tc)) + '亿</b></div>' : '') +
          '<div class="mv-ct-r"><span>昨日对标</span><b>' + esc(fmtYi1(yc)) + '亿</b></div>' +
          '<div class="mv-ct-r"><span>5日对比</span><b>' + esc(fmtYi1(mc)) + '亿</b></div>' +
          (hasToday ? '<div class="mv-ct-r"><span>较' + esc(refShort) + '</span><b class="' + (diffCum >= 0 ? 'gold' : 'dim') + '">' + esc(fmtSign(diffCum, '亿', 1)) + ' (' + esc(fmtSign(dpctCum, '%', 1)) + ')</b></div>' : '') +
          '<div class="mv-ct-sec">单分钟</div>' +
          (hasToday ? '<div class="mv-ct-r"><span>今日单分</span><b>' + esc(fmtYi1(tm)) + '亿</b></div>' : '') +
          '<div class="mv-ct-r"><span>昨日单分</span><b>' + esc(fmtYi1(ym)) + '亿</b></div>' +
          '<div class="mv-ct-r"><span>5日单分</span><b>' + esc(fmtYi1(mm)) + '亿</b></div>';
        var tx = (x > rect.width * 0.62) ? (x - 222) : (x + 14);
        tip.style.left = Math.max(8, tx) + 'px';
        tip.style.top = '14px';
        tip.classList.add('on');
        drawChart(detectSurges(st.data, { rvolTh: st.rvolTh, accelTh: st.accelTh, cooldown: st.cooldown }));
      });
      canvas.addEventListener('mouseleave', function () {
        st.hoverIdx = null;
        tip.classList.remove('on');
        if (st.data) drawChart(detectSurges(st.data, { rvolTh: st.rvolTh, accelTh: st.accelTh, cooldown: st.cooldown }));
      });
    }

    window.addEventListener('resize', function () {
      if (st.view === 'market' && st.data) {
        drawChart(detectSurges(st.data, { rvolTh: st.rvolTh, accelTh: st.accelTh, cooldown: st.cooldown }));
      }
    });

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && st.sessionKnown && !st.demo && st.cnOpen) {
        fetchData(false);
      }
    });

    // 1 秒倒计时 + 10 秒盘中轮询（仅 real 且 A 股开市且页面可见时触发）
    setInterval(function () {
      if (!st.sessionKnown || st.demo || !st.cnOpen || document.hidden) return;
      st.countdown -= 1;
      if (st.countdown <= 0) {
        st.countdown = 10;
        fetchData(false);
      } else {
        var cEl = el('mvCountdown');
        if (cEl && st.view === 'market') cEl.textContent = '· ' + st.countdown + 's';
      }
    }, 1000);
  }

  var api = {
    core: core,
    init: function (hooks) {
      if (st.initialized) return;
      st.initialized = true;
      st.hooks = hooks || {};
      var savedRead = loadStorage(READ_STORAGE_KEY, null);
      if (savedRead && typeof savedRead === 'object') st.readState = savedRead;
      var savedPrefs = loadStorage(PREFS_STORAGE_KEY, null);
      if (savedPrefs && typeof savedPrefs === 'object') {
        if (savedPrefs.rvolTh >= 1.3 && savedPrefs.rvolTh <= 2.8) st.rvolTh = savedPrefs.rvolTh;
        if (savedPrefs.accelTh >= 1.15 && savedPrefs.accelTh <= 2.2) st.accelTh = savedPrefs.accelTh;
        if (savedPrefs.cooldown >= 2 && savedPrefs.cooldown <= 10) st.cooldown = savedPrefs.cooldown;
        if (Array.isArray(savedPrefs.alertKeys)) st.alertKeys = normalizeAlertKeys(savedPrefs.alertKeys);
        if (Array.isArray(savedPrefs.customOrder)) st.customOrder = normalizeOrder(savedPrefs.customOrder);
        if (savedPrefs.sortBy === 'custom' || SORT_COLS[savedPrefs.sortBy]) st.sortBy = savedPrefs.sortBy;
        if (savedPrefs.sortDir === 'asc' || savedPrefs.sortDir === 'desc') st.sortDir = savedPrefs.sortDir;
      }
      wireEvents();
      if (typeof location !== 'undefined' && location.hash === '#market') {
        setView('market', { skipHash: true });
      } else {
        syncBodyView();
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
      if (!prevKnown || prevDemo || (!prevCnOpen && st.cnOpen) || (!st.data && st.view === 'market')) {
        st.countdown = 10;
        fetchData(false);
      } else {
        render();
      }
    },
    setView: setView,
    leave: leave,
    currentView: function () { return st.view; },
    redraw: function () {
      if (st.view === 'market' && st.data) {
        drawChart(detectSurges(st.data, { rvolTh: st.rvolTh, accelTh: st.accelTh, cooldown: st.cooldown }));
      }
    },
  };

  root.ChanMarketVolume = api;
})(typeof window !== 'undefined' ? window : globalThis);
