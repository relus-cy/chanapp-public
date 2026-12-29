/* A 股大盘与核心宽基实时量能、主力净流入及汇金核心宽基 ETF 净申赎联动前端模块。
 *
 * - 纯计算、区间切片与未读状态逻辑在 core 中，可直接由 Node.js 单测导入；
 * - 浏览器端暴露 window.ChanMarketVolume，供 app.js 接管会话状态、主题重绘与切股跳转；
 * - demo 模式下不发任何 /api/market-volume 或 /api/etf-flow 请求；
 *   real 模式下 A 股盘中量能每 10 秒轮询一次，宽基 ETF 每 30 秒（或日频构建中 4 秒跟进）刷新。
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
  var ALERT_ALL_KEYS = ORDER.concat(['etf']);
  var STYLE_ORDER = ['sh000016', 'sh000300', 'sh000688', 'sh000852', 'csi932000', 'sz399006'];
  var KEY_LABELS = {
    two: '沪深两市',
    sh000016: '上证50',
    sh000300: '沪深300',
    sh000688: '科创50',
    sh000852: '中证1000',
    csi932000: '中证2000',
    sz399006: '创业板指',
    etf: '汇金ETF',
  };
  var SORT_COLS = { cur: 1, deltaPct: 1, pred: 1, netFlow: 1, outerRatio: 1, share: 1, w3: 1, rvol: 1 };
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
    if (!Array.isArray(saved)) return ALERT_ALL_KEYS.slice();
    var out = [];
    saved.forEach(function (k) {
      if (ALERT_ALL_KEYS.indexOf(k) >= 0 && out.indexOf(k) < 0) out.push(k);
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

  function fmtW3(v) {
    if (v == null || !isFinite(v)) return '--';
    return fmtYi1(v) + '亿';
  }

  function fmtSign(v, unit, dec) {
    if (v == null || !isFinite(v)) return '--';
    return (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(dec || 0) + (unit || '');
  }

  function formatKpiBaseCompare(two, base) {
    var title = baseDisplayName(base);
    var sameLabel = base === 'med4' ? '5日同刻' : '昨同刻';
    if (!two || !two.available || two.deltaAmt == null || !isFinite(two.deltaAmt)) {
      return {
        title: title,
        mainText: '--',
        pctText: '--',
        pillCls: 'mv-kpi-pill',
        subText: '两市 -- · ' + sameLabel + ' --',
      };
    }
    var sign = two.deltaAmt >= 0 ? '+' : '−';
    var mainText = sign + Math.round(Math.abs(two.deltaAmt)).toLocaleString('en-US');
    var pctText = fmtSign(two.deltaPct, '%', 2);
    var pillCls = 'mv-kpi-pill ' + (two.deltaPct >= 0 ? 'pos' : 'neg');
    var subText = '两市 ' + Math.round(two.cur).toLocaleString('en-US') + '亿 · ' + sameLabel + ' ' + Math.round(two.baseSame).toLocaleString('en-US') + '亿';
    return {
      title: title,
      mainText: mainText,
      pctText: pctText,
      pillCls: pillCls,
      subText: subText,
    };
  }

  function formatKpiPredLine(two) {
    if (!two || !two.available || two.pred == null || !isFinite(two.pred)) return '预测全天 --';
    var predTxt = (two.pred / 10000).toFixed(2) + '万亿';
    if (two.yFull > 0) {
      var predVsYday = (two.pred / two.yFull - 1) * 100;
      return '预测全天 ' + predTxt + ' (' + fmtSign(predVsYday, '%', 1) + ')';
    }
    return '预测全天 ' + predTxt;
  }

  function formatKpiRhythm(two, histN) {
    var nDays = histN || 4;
    if (!two || !two.available) {
      return { mainText: '--', pillText: 'RVOL --', pillCls: 'mv-kpi-pill', subText: '--' };
    }
    var mainText = (two.w3 != null && isFinite(two.w3))
      ? (two.w3 >= 100 ? Math.round(two.w3).toLocaleString('en-US') : two.w3.toFixed(1))
      : '--';
    var hasRvol = two.rvol != null && isFinite(two.rvol);
    var pillText = hasRvol ? ('RVOL ' + two.rvol.toFixed(2) + '×') : 'RVOL --';
    var pillCls = 'mv-kpi-pill' + (hasRvol ? (two.rvol >= 1.35 ? ' pos' : (two.rvol < 0.85 ? ' neg' : '')) : '');
    var baseTxt = (two.histW3 != null && isFinite(two.histW3))
      ? (two.histW3 >= 100 ? Math.round(two.histW3).toLocaleString('en-US') : two.histW3.toFixed(1)) + '亿'
      : '--';
    var accelTxt = (two.accel != null && isFinite(two.accel)) ? two.accel.toFixed(2) + '×' : '--';
    return {
      mainText: mainText,
      pillText: pillText,
      pillCls: pillCls,
      subText: '近' + nDays + '日同3分 ' + baseTxt + ' · 环比前5分 ' + accelTxt,
    };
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
    var tf = null;
    if (Array.isArray(sh.tf) && Array.isArray(sz.tf) && sh.tf.length && sz.tf.length) {
      var nf = Math.min(sh.tf.length, sz.tf.length, n);
      tf = [];
      for (var fi = 0; fi < nf; fi++) {
        tf.push(Number(((sh.tf[fi] || 0) + (sz.tf[fi] || 0)).toFixed(2)));
      }
    }
    var len = Math.max((sh.ya || []).length, (sz.ya || []).length, SLOTS.length);
    var ya = [], ma = [];
    for (var j = 0; j < len; j++) {
      ya.push(Number((((sh.ya && sh.ya[j]) || 0) + ((sz.ya && sz.ya[j]) || 0)).toFixed(2)));
      ma.push(Number((((sh.ma && sh.ma[j]) || 0) + ((sz.ma && sz.ma[j]) || 0)).toFixed(2)));
    }
    var pctNow = ((sh.pct || 0) * 0.48 + (sz.pct || 0) * 0.52);
    var snapAmt = Number((((sh.snap_amt || 0) + (sz.snap_amt || 0))).toFixed(2));
    var hasFlow = typeof sh.net_inflow === 'number' && typeof sz.net_inflow === 'number';
    var netFlow = hasFlow ? Number((sh.net_inflow + sz.net_inflow).toFixed(2)) : null;
    var netPct = (hasFlow && snapAmt > 0) ? Number(((netFlow / snapAmt) * 100).toFixed(2)) : null;
    var superFlow = (typeof sh.super_inflow === 'number' && typeof sz.super_inflow === 'number')
      ? Number((sh.super_inflow + sz.super_inflow).toFixed(2))
      : null;

    return {
      name: '沪深两市',
      secid: 'SH+SZ',
      available: true,
      can_kline: false,
      isComposite: true,
      pc: null,
      price: null,
      pct: Number(pctNow.toFixed(2)),
      snap_amt: snapAmt,
      net_inflow: netFlow,
      net_inflow_pct: netPct,
      super_inflow: superFlow,
      outer_ratio: null,
      ta: ta,
      tp: tp,
      tf: tf,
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
      var snapOnly = !!(o && o.snapshot_only && typeof o.snap_amt === 'number' && isFinite(o.snap_amt));
      return {
        key: key,
        name: (o && o.name) || key,
        secid: (o && o.secid) || '',
        can_kline: !!(o && o.can_kline),
        available: false,
        snapshotOnly: snapOnly,
        price: snapOnly && typeof o.price === 'number' && isFinite(o.price) ? o.price : null,
        pct: snapOnly && typeof o.pct === 'number' && isFinite(o.pct) ? o.pct : null,
        cur: snapOnly ? o.snap_amt : null,
        netFlow: snapOnly && typeof o.net_inflow === 'number' && isFinite(o.net_inflow) ? o.net_inflow : null,
        netPct: snapOnly && typeof o.net_inflow_pct === 'number' && isFinite(o.net_inflow_pct) ? o.net_inflow_pct : null,
        superFlow: snapOnly && typeof o.super_inflow === 'number' && isFinite(o.super_inflow) ? o.super_inflow : null,
        outerRatio: snapOnly && typeof o.outer_ratio === 'number' && isFinite(o.outer_ratio) ? o.outer_ratio : null,
        w3: null,
        histW3: null,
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

    var netFlow = typeof o.net_inflow === 'number' && isFinite(o.net_inflow) ? o.net_inflow : null;
    var netPct = typeof o.net_inflow_pct === 'number' && isFinite(o.net_inflow_pct) ? o.net_inflow_pct : null;
    var superFlow = typeof o.super_inflow === 'number' && isFinite(o.super_inflow) ? o.super_inflow : null;
    var outerRatio = (!o.isComposite && typeof o.outer_ratio === 'number' && isFinite(o.outer_ratio)) ? o.outer_ratio : null;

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
      netFlow: netFlow,
      netPct: netPct,
      superFlow: superFlow,
      outerRatio: outerRatio,
      w3: w3,
      histW3: histW3,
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
            kind: 'idx',
            key: key,
            name: item.name,
            idx: i,
            time: tSlot,
            w3: w3,
            rvol: rvol,
            accel: accel,
            dpct: dpct,
            outer_ratio: typeof item.outer_ratio === 'number' ? item.outer_ratio : null,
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

  function mergeSurgeEvents(idxEvents, etfEvents) {
    var list = (idxEvents || []).concat(etfEvents || []);
    list.sort(function (a, b) {
      if (b.idx !== a.idx) return (b.idx || 0) - (a.idx || 0);
      return (b.rvol || 0) - (a.rvol || 0);
    });
    return list;
  }

  function sliceEtfDailyWindow(seriesObj, rangeSpec) {
    var dates = (seriesObj && seriesObj.dates) || [];
    var netBuy = (seriesObj && seriesObj.net_buy) || [];
    var holdMv = (seriesObj && seriesObj.hold_mv) || [];
    var idxClose = (seriesObj && seriesObj.index_close) || [];
    if (!dates.length) {
      return { dates: [], netBuy: [], cumNetBuy: [], holdMv: [], indexClose: [], totalNet: 0 };
    }
    var startIdx = 0;
    if (typeof rangeSpec === 'string' && rangeSpec.indexOf('-') > 0) {
      for (var i = 0; i < dates.length; i++) {
        if (dates[i] >= rangeSpec) { startIdx = i; break; }
      }
    } else {
      var n = Number(rangeSpec);
      if (n > 0 && dates.length > n) startIdx = dates.length - n;
    }
    var dOut = dates.slice(startIdx);
    var nOut = netBuy.slice(startIdx);
    var hOut = holdMv.slice(startIdx);
    var iOut = idxClose.slice(startIdx);
    var cumOut = [];
    var acc = 0;
    for (var j = 0; j < nOut.length; j++) {
      acc = Number((acc + (nOut[j] || 0)).toFixed(2));
      cumOut.push(acc);
    }
    return {
      dates: dOut,
      netBuy: nOut,
      cumNetBuy: cumOut,
      holdMv: hOut,
      indexClose: iOut,
      totalNet: acc,
    };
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

  function chartLegendItems(chartMode, base, hasFlowOverlay, flowNetVal) {
    var items = [
      { cls: 'mv-lg-line', label: '今日累计' },
      { cls: 'mv-lg-line dash', label: '昨日对标' },
      { cls: 'mv-lg-line med', label: '5日对比' },
    ];
    if (hasFlowOverlay) {
      items.push({ cls: (flowNetVal != null && flowNetVal < 0) ? 'mv-lg-line flow-down' : 'mv-lg-line flow-up', label: '主力净流入' });
    }
    items.push(
      { cls: 'mv-lg-bar', label: '今日单分' },
      { cls: 'mv-lg-bar surge', label: '短时放量' },
      { cls: 'mv-lg-dot', label: '放量触发' }
    );
    return items;
  }

  var core = {
    SLOTS: SLOTS,
    ORDER: ORDER,
    ALERT_ALL_KEYS: ALERT_ALL_KEYS,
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
    mergeSurgeEvents: mergeSurgeEvents,
    sliceEtfDailyWindow: sliceEtfDailyWindow,
    normalizeReadState: normalizeReadState,
    unreadEvents: unreadEvents,
    markEventsRead: markEventsRead,
    chartLegendItems: chartLegendItems,
    formatKpiBaseCompare: formatKpiBaseCompare,
    formatKpiPredLine: formatKpiPredLine,
    formatKpiRhythm: formatKpiRhythm,
    fmtYi: fmtYi,
    fmtYi1: fmtYi1,
    fmtW3: fmtW3,
    fmtSign: fmtSign,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = core;
    return;
  }

  // ---------- Browser UI Controller ----------

  var st = {
    initialized: false,
    view: 'stock',            // 'stock' | 'market'
    sessionKnown: false,
    demo: false,
    cnOpen: false,
    data: null,
    loading: false,
    error: null,
    etfData: null,
    etfLoading: false,
    etfError: null,
    etfPollTick: 0,
    etfBuildTimer: null,
    selectedKey: 'two',
    base: 'yday',             // 'yday' | 'med4'
    chartMode: 'combo',
    overlayFlow: true,
    feedFilter: 'all',        // 'all' | 'idx' | 'etf'
    highlightIdx: null,
    hoverIdx: null,
    etfHoverIdx: null,
    etfPool: 'huijin23',      // 'huijin23' | 'all35'
    etfMetric: 'cum',         // 'cum' | 'hold'
    etfRange: '0',            // '22' | '120' | '250' | '2023-10-16' | '0'
    selectedEtfGroup: 'all',
    expandedEtfGroups: { hs300: true },
    rvolTh: 1.8,
    accelTh: 1.45,
    cooldown: 5,
    alertKeys: ALERT_ALL_KEYS.slice(),
    customOrder: ORDER.slice(),
    sortBy: 'custom',
    sortDir: 'desc',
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
      if (st.sessionKnown && !st.demo) {
        if (!st.data && !st.loading) fetchData(false);
        if (!st.etfData && !st.etfLoading) fetchEtfData(false);
      }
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
    var td = (st.data && st.data.trade_date) || (st.etfData && st.etfData.trade_date);
    if (!td) return;
    st.readState = normalizeReadState(st.readState, td);
  }

  function scheduleEtfBuildFollowup(body) {
    if (st.etfBuildTimer) {
      clearTimeout(st.etfBuildTimer);
      st.etfBuildTimer = null;
    }
    var daily = body && body.daily;
    if (!daily || !daily.building || st.demo) return;
    st.etfBuildTimer = setTimeout(function () {
      st.etfBuildTimer = null;
      if (!st.demo && !document.hidden && !st.etfLoading) {
        fetchEtfData(false);
      }
    }, 4000);
  }

  function fetchEtfData(force) {
    if (st.demo || st.etfLoading) return Promise.resolve();
    st.etfLoading = true;
    var url = '/api/etf-flow?pool=' + encodeURIComponent(st.etfPool) + (force ? '&force=1' : '');
    return fetch(url, { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (body) {
        if (body && body.mode === 'demo') {
          st.demo = true;
          st.etfData = null;
          st.etfError = null;
          return;
        }
        st.etfData = body;
        st.etfError = null;
        updateReadStateForData();
        scheduleEtfBuildFollowup(body);
      })
      .catch(function (err) {
        st.etfError = err && err.message ? err.message : '拉取失败';
      })
      .then(function () {
        st.etfLoading = false;
        render();
      });
  }

  function fetchData(force) {
    if (st.demo || st.loading) return Promise.resolve();
    st.loading = true;
    var refreshBtn = el('mvRefreshBtn');
    if (refreshBtn) refreshBtn.disabled = true;
    var url = force ? '/api/market-volume?force=1' : '/api/market-volume';
    if (force && !st.etfLoading) fetchEtfData(true);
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

  function currentCombinedEvents() {
    var idxAll = st.data ? detectSurges(st.data, { rvolTh: st.rvolTh, accelTh: st.accelTh, cooldown: st.cooldown }) : [];
    var idxAllowed = st.data ? detectSurges(st.data, { rvolTh: st.rvolTh, accelTh: st.accelTh, cooldown: st.cooldown, allowedKeys: st.alertKeys }) : [];
    var etfRaw = (st.etfData && st.etfData.available && Array.isArray(st.etfData.surges)) ? st.etfData.surges : [];
    var etfEnabled = st.alertKeys.indexOf('etf') >= 0;
    return {
      allIdxEvents: idxAll,
      combined: mergeSurgeEvents(idxAllowed, etfEnabled ? etfRaw : []),
    };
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
    var flowBit = two.netFlow != null ? (' · 主力 ' + fmtSign(two.netFlow, '亿', 1)) : '';
    ticker.innerHTML =
      '<span class="mv-dot-sm' + (st.cnOpen ? '' : ' off') + '" aria-hidden="true"></span>' +
      '<span>两市 ' + esc(Math.round(two.cur).toLocaleString('en-US')) + '亿 (' + esc(fmtSign(two.deltaPct, '%', 1)) + ')' + esc(flowBit) + ' · 预估 ' + esc((two.pred / 10000).toFixed(2)) + '万亿</span>' +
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
    var evPack = currentCombinedEvents();
    var events = evPack.combined;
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

    // 1) 4 卡去重 KPI 带（首卡主推同期放缩量差额，副行并列今日/基准同刻绝对额）
    var sh = data.indices.sh000001;
    var sz = data.indices.sz399001;
    var histN = (data.hist_days && data.hist_days.length) || 4;
    var baseShort = baseShortName(st.base);
    var kpi1 = formatKpiBaseCompare(two, st.base);

    el('mvKpiBaseLabel').textContent = kpi1.title;
    el('mvKpiTimeTag').textContent = '截至 ' + slot;
    el('mvKpiTotal').textContent = kpi1.mainText;
    var pctEl = el('mvKpiDeltaPct');
    pctEl.textContent = kpi1.pctText;
    pctEl.className = kpi1.pillCls;
    el('mvKpiSplit').textContent = kpi1.subText;
    el('mvKpiPred').textContent = formatKpiPredLine(two);
    var yFullBit = two.yFull > 0 ? ('昨全天 ' + (two.yFull / 10000).toFixed(2) + ' 万亿；') : '';
    el('mvPredExplain').textContent = yFullBit + '按近' + histN + '个历史交易日截至 ' + slot + ' 的成交占比中位数 (' + (two.medWeight * 100).toFixed(1) + '%) 折算全天约 ' + (two.pred / 10000).toFixed(2) + ' 万亿；线性外推 ' + (two.predLin / 10000).toFixed(2) + ' 万亿。';

    el('mvThBaseLabel').textContent = baseShort;
    el('mvThShareLabel').textContent = '占两市';

    // 卡 2：近 3 分钟量能节奏（3分成交额主读数 + RVOL 胶囊 + 基准/环比副行）
    var kpi2 = formatKpiRhythm(two, histN);
    el('mvKpiW3').textContent = kpi2.mainText;
    var rvolPill = el('mvKpiRvolPill');
    rvolPill.textContent = kpi2.pillText;
    rvolPill.className = kpi2.pillCls;
    el('mvKpiRhythmSub').textContent = kpi2.subText;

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

    // 卡 3：两市主力净流入
    el('mvKpiFlowTag').textContent = '截至 ' + slot;
    var flowValEl = el('mvKpiFlow');
    var flowUnitEl = el('mvKpiFlowUnit');
    var flowPctEl = el('mvKpiFlowPct');
    var flowSubEl = el('mvKpiFlowSub');
    if (two.netFlow != null) {
      flowValEl.textContent = fmtSign(two.netFlow, '', 1);
      flowValEl.className = two.netFlow > 0 ? 'up' : (two.netFlow < 0 ? 'down' : '');
      flowUnitEl.hidden = false;
      if (two.netPct != null) {
        flowPctEl.hidden = false;
        flowPctEl.textContent = fmtSign(two.netPct, '%', 2);
        flowPctEl.className = 'mv-kpi-pill ' + (two.netFlow >= 0 ? 'up' : 'down');
      } else {
        flowPctEl.hidden = true;
      }
      var shF = sh && typeof sh.net_inflow === 'number' ? fmtSign(sh.net_inflow, '亿', 1) : '--';
      var szF = sz && typeof sz.net_inflow === 'number' ? fmtSign(sz.net_inflow, '亿', 1) : '--';
      var supBit = two.superFlow != null ? (' · 超大单 ' + fmtSign(two.superFlow, '亿', 1)) : '';
      flowSubEl.textContent = '沪 ' + shF + ' · 深 ' + szF + supBit;
    } else {
      flowValEl.textContent = '--';
      flowValEl.className = 'faint';
      flowUnitEl.hidden = true;
      flowPctEl.hidden = true;
      flowSubEl.textContent = '当前数据源未提供指数主力流';
    }

    // 卡 4：汇金宽基 ETF
    var isAll35 = st.etfPool === 'all35';
    el('mvKpiEtfTitle').textContent = isAll35 ? '核心宽基 ETF (35只)' : '汇金宽基 ETF (23只)';
    var etfDateEl = el('mvKpiEtfDate');
    var etfNetEl = el('mvKpiEtfNet');
    var etfUnitEl = el('mvKpiEtfUnit');
    var etfSubEl = el('mvKpiEtfSub');
    var ed = st.etfData && st.etfData.available ? st.etfData : null;
    var edDaily = ed && ed.daily && ed.daily.available ? ed.daily : null;
    if (edDaily && edDaily.kpi && edDaily.kpi.latest_net != null) {
      etfDateEl.textContent = (edDaily.sync_date ? edDaily.sync_date.slice(5) : '') + ' 净申赎';
      var ln = edDaily.kpi.latest_net;
      etfNetEl.textContent = fmtSign(ln, '', 1);
      etfNetEl.className = ln > 0 ? 'up' : (ln < 0 ? 'down' : '');
      etfUnitEl.hidden = false;
      var liveAmtTxt = ed.live_summary ? ('盘中 ' + Math.round(ed.live_summary.total_amt).toLocaleString('en-US') + '亿') : '';
      if (ed.live_summary && ed.live_summary.same_slot_ratio != null) {
        liveAmtTxt += ' (' + ed.live_summary.same_slot_ratio.toFixed(2) + '×)';
      }
      var n5Txt = edDaily.kpi.net_5d != null ? ('近5日 ' + fmtSign(edDaily.kpi.net_5d, '亿', 1)) : '';
      etfSubEl.textContent = [liveAmtTxt, n5Txt].filter(Boolean).join(' · ');
    } else if (ed && ed.live_summary) {
      etfDateEl.textContent = (ed.daily && ed.daily.building) ? '份额加载中…' : '盘中成交';
      etfNetEl.textContent = Math.round(ed.live_summary.total_amt).toLocaleString('en-US');
      etfNetEl.className = '';
      etfUnitEl.hidden = false;
      etfSubEl.textContent = ed.live_summary.same_slot_ratio != null
        ? ('同时点量比 ' + ed.live_summary.same_slot_ratio.toFixed(2) + '×')
        : '正在同步官方日频份额…';
    } else {
      etfDateEl.textContent = st.etfLoading ? '加载中…' : '--';
      etfNetEl.textContent = '--';
      etfNetEl.className = 'faint';
      etfUnitEl.hidden = true;
      etfSubEl.textContent = st.etfError ? ('暂不可用：' + st.etfError) : '正在同步宽基 ETF 数据…';
    }

    // 2) 通栏明细表（含内嵌对标微条、主力净流入、主动买盘外盘比）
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

    var rowKeys = sortRowKeys(st.customOrder, metrics, st.sortBy, st.sortDir);
    var styleItems = rowKeys.filter(function (k) { return k !== 'two'; }).map(function (k) { return metrics[k]; }).filter(function (x) { return x && x.available; });
    var maxAbsDelta = Math.max.apply(null, [18].concat(styleItems.map(function (x) { return Math.abs(x.deltaPct); })));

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
        if (x.snapshotOnly) {
          var spCls = x.pct > 0 ? 'up' : (x.pct < 0 ? 'down' : '');
          var sFlowHtml = '<span class="faint">--</span>';
          if (x.netFlow != null) {
            var sfCls = x.netFlow > 0 ? 'up' : (x.netFlow < 0 ? 'down' : 'dim');
            sFlowHtml =
              '<div class="mv-delta-cell">' +
              '<span class="mv-delta-pct ' + sfCls + '">' + esc(fmtSign(x.netFlow, '亿', 1)) + '</span>' +
              (x.netPct != null ? '<span class="mv-delta-abs">' + esc(fmtSign(x.netPct, '%', 2)) + '</span>' : '') +
              '</div>';
          }
          var sOuterHtml = '<span class="faint">--</span>';
          if (x.outerRatio != null) {
            var soCls = x.outerRatio >= 51.5 ? 'up' : (x.outerRatio <= 48.5 ? 'down' : 'dim');
            sOuterHtml =
              '<div class="mv-delta-cell">' +
              '<span class="mv-delta-pct ' + soCls + '">' + x.outerRatio.toFixed(1) + '%</span>' +
              '<div class="mv-outer-track"><div class="mv-outer-fill" style="width:' + Math.max(0, Math.min(100, x.outerRatio)).toFixed(0) + '%;"></div></div>' +
              '</div>';
          }
          var sShare = two.cur > 0 && x.cur != null ? (x.cur / two.cur * 100).toFixed(1) + '%' : '--';
          return '<tr class="degraded' + sel + '" data-key="' + esc(k) + '"' + dragAttr + '>' +
            '<td><div class="mv-idx-row">' + grip + '<div class="mv-idx-cell">' +
            '<span class="mv-idx-name">' + esc(x.name) + (x.pct != null ? ' <span class="mono ' + spCls + '" style="font-size:12px;">' + esc(fmtSign(x.pct, '%', 2)) + '</span>' : '') + '</span>' +
            '<span class="mv-idx-meta">' + esc(x.secid) + (x.price != null ? ' · ' + x.price.toFixed(2) : '') + '</span>' +
            '</div></div></td>' +
            '<td class="mono" style="font-weight:600;">' + esc(fmtYi(x.cur)) + '</td>' +
            '<td class="faint">--</td>' +
            '<td>' + sFlowHtml + '</td>' +
            '<td>' + sOuterHtml + '</td>' +
            '<td><span class="mono">' + esc(sShare) + '</span></td>' +
            '<td class="faint">--</td>' +
            '<td class="faint">基线待滚存</td>' +
            '<td></td>' +
            '</tr>';
        }
        return '<tr class="degraded' + sel + '" data-key="' + esc(k) + '"' + dragAttr + '>' +
          '<td><div class="mv-idx-row">' + grip + '<div class="mv-idx-cell"><span class="mv-idx-name">' + esc(x.name) + '</span><span class="mv-idx-meta">' + esc(x.secid) + '</span></div></div></td>' +
          '<td colspan="8" style="text-align:center;" class="faint">备源暂缺</td></tr>';
      }
      var pCls = x.pct > 0 ? 'up' : (x.pct < 0 ? 'down' : '');
      var dCls = x.deltaPct >= 8 ? 'gold' : (x.deltaPct < 0 ? 'dim' : '');
      var barW = Math.min(50, Math.abs(x.deltaPct) / maxAbsDelta * 50);
      var barL = x.deltaPct >= 0 ? 50 : (50 - barW);
      var deltaCellHtml =
        '<div class="mv-delta-cell">' +
        '<div><span class="mv-delta-pct ' + dCls + '">' + esc(fmtSign(x.deltaPct, '%', 1)) + '</span> <span class="mv-delta-abs">(' + esc(fmtSign(x.deltaAmt, '亿', 0)) + ')</span></div>' +
        '<div class="mv-bar-track"><div class="mv-bar-center"></div><div class="mv-bar-fill ' + (x.deltaPct >= 0 ? 'pos' : 'neg') + '" style="left:' + barL.toFixed(1) + '%;width:' + barW.toFixed(1) + '%;"></div></div>' +
        '</div>';

      var flowCellHtml = '<span class="faint">--</span>';
      if (x.netFlow != null) {
        var fCls = x.netFlow > 0 ? 'up' : (x.netFlow < 0 ? 'down' : 'dim');
        flowCellHtml =
          '<div class="mv-delta-cell">' +
          '<span class="mv-delta-pct ' + fCls + '">' + esc(fmtSign(x.netFlow, '亿', 1)) + '</span>' +
          (x.netPct != null ? '<span class="mv-delta-abs">' + esc(fmtSign(x.netPct, '%', 2)) + '</span>' : '') +
          '</div>';
      }

      var outerCellHtml = '<span class="faint">--</span>';
      if (x.outerRatio != null) {
        var oCls = x.outerRatio >= 51.5 ? 'up' : (x.outerRatio <= 48.5 ? 'down' : 'dim');
        outerCellHtml =
          '<div class="mv-delta-cell">' +
          '<span class="mv-delta-pct ' + oCls + '">' + x.outerRatio.toFixed(1) + '%</span>' +
          '<div class="mv-outer-track"><div class="mv-outer-fill" style="width:' + Math.max(0, Math.min(100, x.outerRatio)).toFixed(0) + '%;"></div></div>' +
          '</div>';
      }

      var shareNow = k === 'two' ? 100 : (two.cur > 0 ? x.cur / two.cur * 100 : 0);
      var shareBase = k === 'two' ? 100 : (two.baseSame > 0 ? x.baseSame / two.baseSame * 100 : 0);
      var shareDiff = shareNow - shareBase;
      var shareHtml = k === 'two'
        ? '<span class="faint">100%</span>'
        : '<span class="mono">' + shareNow.toFixed(1) + '%</span><span class="mv-share-diff mono ' + (shareDiff >= 0.4 ? 'gold' : 'faint') + '">' + (shareDiff >= 0 ? '▲+' : '▼−') + Math.abs(shareDiff).toFixed(1) + 'pp</span>';

      var rTh = k === 'two' ? Math.max(1.3, st.rvolTh - 0.15) : st.rvolTh;
      var aTh = k === 'two' ? Math.max(1.15, accelThSafe() - 0.1) : accelThSafe();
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
        '<td>' + deltaCellHtml + '</td>' +
        '<td>' + flowCellHtml + '</td>' +
        '<td>' + outerCellHtml + '</td>' +
        '<td>' + shareHtml + '</td>' +
        '<td class="mono">' + esc(fmtW3(x.w3)) + '</td>' +
        '<td>' + rBadge + '</td>' +
        '<td>' + kBtn + '</td>' +
        '</tr>';
    }).join('');

    // 3) 合并后的盘中放量与 ETF 护盘异动流
    var shown = events.filter(function (e) {
      if (st.feedFilter === 'idx') return e.kind !== 'etf';
      if (st.feedFilter === 'etf') return e.kind === 'etf';
      return true;
    });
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
      markBtn.title = unread.length > 0 ? '将当前未读异动标记为已读' : '当前无未读提醒';
    }
    renderAlertTargetChips();

    var feedEl = el('mvFeedList');
    if (!shown.length) {
      feedEl.innerHTML = '<div class="mv-ev-empty">' + (st.alertKeys.length ? '暂无盘中异动' : '未勾选提醒标的') + '</div>';
    } else {
      feedEl.innerHTML = shown.map(function (e) {
        var isEtf = e.kind === 'etf';
        var tCls = isEtf ? 'mv-tag-gold' : (e.dir === 'up' ? 'mv-tag-up' : (e.dir === 'down' ? 'mv-tag-down' : 'mv-tag-gold'));
        var act = (!isEtf && st.highlightIdx === e.idx && st.selectedKey === e.key) ? ' active' : '';
        var isUnread = unreadIds.has(e.id);
        var pCls = e.dpct >= 0 ? 'up' : 'down';
        var outerSpan = typeof e.outer_ratio === 'number' ? ('<span>外盘 <b style="color:var(--fg)">' + e.outer_ratio.toFixed(0) + '%</b></span>') : '';
        var jumpSpan = isEtf
          ? ('<button type="button" class="mv-kline-link" style="margin-left:auto;" data-jump="' + esc(e.code) + '" data-name="' + esc(e.name) + '">K线 ›</button>')
          : '';
        return '<div class="mv-ev-card' + act + (isUnread ? ' unread' : ' read') + '" data-ev-kind="' + (isEtf ? 'etf' : 'idx') + '" data-ev-key="' + esc(e.key) + '" data-ev-group="' + esc(e.group_id || '') + '" data-ev-idx="' + e.idx + '">' +
          '<div class="mv-ev-top">' +
          (isUnread ? '<span class="mv-unread-dot" aria-label="未读"></span>' : '') +
          '<span class="mv-ev-time">' + esc(e.time) + '</span>' +
          '<span class="mv-ev-idx">' + esc(e.name) + '</span>' +
          '<span class="mv-tag ' + tCls + '">' + esc(e.label) + '</span>' +
          '</div>' +
          '<div class="mv-ev-metrics">' +
          '<span>3分 <b style="color:var(--fg)">' + e.w3.toFixed(1) + '亿</b></span>' +
          '<span>RVOL <b class="gold">' + e.rvol.toFixed(2) + '×</b></span>' +
          outerSpan +
          '<span class="' + pCls + '">' + esc(fmtSign(e.dpct, '%', 2)) + '</span>' +
          jumpSpan +
          '</div>' +
          '</div>';
      }).join('');
    }

    // 4) 分时图标题、资金叠加开关与图例
    var curMap = withComposite(data);
    var curObj = curMap[st.selectedKey] || curMap.two;
    var curM = metrics[st.selectedKey] || two;
    el('mvChartTitle').textContent = curObj.name;
    el('mvResetTwoBtn').hidden = st.selectedKey === 'two';
    var subParts = [baseShort + ' ' + fmtSign(curM.deltaPct, '%', 1)];
    if (curM.netFlow != null) subParts.push('主力 ' + fmtSign(curM.netFlow, '亿', 1));
    el('mvChartSub').textContent = subParts.join(' · ');

    var hasFlowSeries = !!(st.overlayFlow && Array.isArray(curObj.tf) && curObj.tf.length);
    var lgEl = el('mvChartLegend');
    if (lgEl) {
      lgEl.innerHTML = chartLegendItems(st.chartMode, st.base, hasFlowSeries, curM.netFlow).map(function (it) {
        return '<span class="mv-lg-item"><span class="' + it.cls + '"></span>' + esc(it.label) + '</span>';
      }).join('');
    }

    drawChart(evPack.allIdxEvents);
    renderEtfPanel();
  }

  function accelThSafe() {
    return st.accelTh != null ? st.accelTh : 1.45;
  }

  function renderAlertTargetChips() {
    var box = el('mvAlertTargets');
    if (!box) return;
    var active = new Set(st.alertKeys);
    box.innerHTML = ALERT_ALL_KEYS.map(function (k) {
      var on = active.has(k);
      return '<button type="button" class="mv-target-chip' + (on ? ' on' : '') + '" data-alert-key="' + esc(k) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(KEY_LABELS[k] || k) + '</button>';
    }).join('');
  }

  // ---------- 底部核心宽基 ETF 面板渲染与 5 年历史绘图 ----------

  function renderEtfPanel() {
    var statusEl = el('mvEtfStatusTxt');
    var tbody = el('mvEtfGroupTbody');
    var thLatest = el('mvEtfThLatest');
    if (!tbody) return;

    var ed = st.etfData && st.etfData.available ? st.etfData : null;
    if (!ed) {
      if (statusEl) statusEl.textContent = st.etfLoading ? '加载中…' : (st.etfError || '');
      tbody.innerHTML = '<tr><td colspan="4" class="sf-empty-row">' + esc(st.etfError ? ('暂不可用（' + st.etfError + '）') : '正在同步宽基 ETF 数据…') + '</td></tr>';
      drawEtfChart();
      return;
    }

    var daily = ed.daily || {};
    var statusBits = [];
    if (daily.sync_date) statusBits.push('截至 ' + daily.sync_date);
    if (daily.building) {
      var pct = daily.backfill_progress || 0;
      statusBits.push(pct > 0 && pct < 100 ? ('历史回补 ' + pct + '%') : '更新中…');
    }
    if (statusEl) statusEl.textContent = statusBits.join(' · ');
    if (thLatest) thLatest.textContent = daily.sync_date ? (daily.sync_date.slice(5) + ' 净申赎') : '最新净申赎';

    var groups = ed.groups || [];
    if (st.selectedEtfGroup !== 'all' && !groups.some(function (g) { return g.id === st.selectedEtfGroup; })) {
      st.selectedEtfGroup = 'all';
    }

    tbody.innerHTML = groups.map(function (g) {
      var exp = !!st.expandedEtfGroups[g.id];
      var sel = st.selectedEtfGroup === g.id ? ' selected' : '';
      var rvTxt = g.max_rvol != null
        ? (g.max_rvol >= 2.4
          ? '<span class="mv-tag mv-tag-gold">' + g.max_rvol.toFixed(1) + '× 脉冲</span>'
          : '<span class="faint">' + g.max_rvol.toFixed(1) + '×</span>')
        : '';
      var lnCls = g.latest_net > 0 ? 'up' : (g.latest_net < 0 ? 'down' : 'dim');
      var n5Cls = g.net_5d > 0 ? 'up' : (g.net_5d < 0 ? 'down' : 'dim');
      var mainRow = '<tr class="' + sel + '" data-etf-group="' + esc(g.id) + '">' +
        '<td><span class="mv-etf-exp-ic">' + (exp ? '▾' : '▸') + '</span><span style="font-weight:600;">' + esc(g.name) + '</span> <span class="faint mono">(' + g.count + ')</span></td>' +
        '<td class="mono">' + fmtYi1(g.live_amt) + '亿' + (rvTxt ? ' · ' + rvTxt : '') + '</td>' +
        '<td class="mono ' + lnCls + '" style="font-weight:600;">' + esc(fmtSign(g.latest_net, '亿', 1)) + '</td>' +
        '<td class="mono ' + n5Cls + '">' + esc(fmtSign(g.net_5d, '亿', 1)) + '</td>' +
        '</tr>';
      if (!exp) return mainRow;
      var subRows = (g.etfs || []).map(function (it) {
        var iLnCls = it.latest_net > 0 ? 'up' : (it.latest_net < 0 ? 'down' : 'dim');
        var iN5Cls = it.net_5d > 0 ? 'up' : (it.net_5d < 0 ? 'down' : 'dim');
        var iRv = it.rvol != null ? (' · <span class="' + (it.rvol >= 2.4 ? 'gold' : 'faint') + '">' + it.rvol.toFixed(2) + '×</span>') : '';
        return '<tr class="mv-etf-sub">' +
          '<td style="padding-left:26px;"><span>' + esc(it.name) + '</span> <span class="mono faint">' + esc(it.code.slice(2)) + '</span></td>' +
          '<td class="mono dim">' + fmtYi1(it.live_amt) + '亿' + iRv + '</td>' +
          '<td class="mono ' + iLnCls + '">' + esc(fmtSign(it.latest_net, '亿', 1)) + '</td>' +
          '<td class="mono"><span class="' + iN5Cls + '">' + esc(fmtSign(it.net_5d, '亿', 1)) + '</span> <button type="button" class="mv-kline-link" style="margin-left:6px;" data-jump="' + esc(it.code) + '" data-name="' + esc(it.name) + '">K线 ›</button></td>' +
          '</tr>';
      }).join('');
      return mainRow + subRows;
    }).join('');

    drawEtfChart();
  }

  function drawEtfChart() {
    var canvas = el('mvEtfCanvas');
    if (!canvas || st.view !== 'market') return;
    var rect = canvas.getBoundingClientRect();
    if (rect.width < 20) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    var ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    var W = rect.width, H = rect.height;
    ctx.clearRect(0, 0, W, H);

    var ed = st.etfData && st.etfData.available ? st.etfData : null;
    var daily = ed && ed.daily && ed.daily.available ? ed.daily : null;
    var resetBtn = el('mvResetEtfGroupBtn');
    if (resetBtn) resetBtn.hidden = st.selectedEtfGroup === 'all';
    el('mvEtfCurveLegend').textContent = st.etfMetric === 'hold' ? '持仓市值' : '累计净买入';

    if (!daily || !daily.dates || !daily.dates.length) {
      ctx.font = '12px -apple-system, PingFang SC, sans-serif';
      ctx.fillStyle = cssVar('--faint');
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(ed && ed.daily && ed.daily.building ? '正在拉取官方历史份额与净值…' : '暂无历史份额数据', W / 2, H / 2);
      canvas._etfMeta = null;
      return;
    }

    var srcSeries = daily;
    var titlePrefix = st.etfPool === 'all35' ? '全部 35 只' : '汇金 23 只';
    var idxName = daily.index_name || '上证指数';
    if (st.selectedEtfGroup !== 'all' && daily.per_group && daily.per_group[st.selectedEtfGroup]) {
      var pg = daily.per_group[st.selectedEtfGroup];
      var grpMeta = (ed.groups || []).find(function (x) { return x.id === st.selectedEtfGroup; });
      titlePrefix = grpMeta ? grpMeta.name : st.selectedEtfGroup;
      idxName = pg.index_name || idxName;
      srcSeries = {
        dates: daily.dates,
        net_buy: pg.net_buy,
        hold_mv: pg.hold_mv,
        index_close: pg.index_close,
      };
    }
    el('mvEtfChartTitle').textContent = titlePrefix + ' · ' + idxName;
    el('mvEtfIdxLegend').textContent = idxName;

    var win = sliceEtfDailyWindow(srcSeries, st.etfRange);
    var N = win.dates.length;
    if (!N) return;

    var lastHold = win.holdMv[N - 1] || 0;
    el('mvEtfChartSummary').textContent = '区间 ' + fmtSign(win.totalNet, '亿', 0) + ' · 规模 ' + Math.round(lastHold).toLocaleString('en-US') + '亿';

    var pad = { top: 12, right: 50, bottom: 22, left: 54 };
    var pw = W - pad.left - pad.right;
    var ph = H - pad.top - pad.bottom;
    var topH = Math.round(ph * 0.56);
    var botTop = pad.top + topH + 12;
    var botH = Math.max(24, ph - topH - 12);

    var cGold = cssVar('--gold');
    var cLine = cssVar('--line');
    var cFaint = cssVar('--faint');
    var cDim = cssVar('--dim');
    var cUp = cssVar('--up');
    var cDown = cssVar('--down');

    var curveArr = st.etfMetric === 'hold' ? win.holdMv : win.cumNetBuy;
    var cMin = Infinity, cMax = -Infinity;
    curveArr.forEach(function (v) {
      if (v < cMin) cMin = v;
      if (v > cMax) cMax = v;
    });
    if (!isFinite(cMin)) { cMin = 0; cMax = 10; }
    if (cMax - cMin < 5) cMax = cMin + 5;

    var validIdx = win.indexClose.filter(function (v) { return typeof v === 'number' && isFinite(v); });
    var iMin = validIdx.length ? Math.min.apply(null, validIdx) : 0;
    var iMax = validIdx.length ? Math.max.apply(null, validIdx) : 100;
    if (iMax - iMin < 5) iMax = iMin + 5;

    var xOf = function (k) { return pad.left + ((k + 0.5) / N) * pw; };
    var yCurve = function (v) { return pad.top + topH - ((v - cMin) / (cMax - cMin)) * topH; };
    var yIdx = function (v) { return pad.top + topH - ((v - iMin) / (iMax - iMin)) * topH; };

    function fmtLeft(v) {
      var a = Math.abs(v);
      var sign = v < 0 ? '−' : '';
      if (a >= 10000) return sign + (a / 10000).toFixed(1) + '万';
      return sign + Math.round(a) + '亿';
    }

    ctx.font = '11px ui-monospace, SF Mono, Menlo, monospace';
    ctx.textBaseline = 'middle';
    [0, 0.5, 1].forEach(function (fr) {
      var gy = pad.top + topH * fr;
      ctx.strokeStyle = cLine;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(pad.left, gy); ctx.lineTo(pad.left + pw, gy); ctx.stroke();
      ctx.fillStyle = cFaint;
      ctx.textAlign = 'right';
      ctx.fillText(fmtLeft(cMax - (cMax - cMin) * fr), pad.left - 6, gy);
      if (validIdx.length) {
        ctx.textAlign = 'left';
        ctx.fillText(String(Math.round(iMax - (iMax - iMin) * fr)), pad.left + pw + 6, gy);
      }
    });

    if (validIdx.length) {
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = cDim;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      var started = false;
      for (var k = 0; k < N; k++) {
        var iv = win.indexClose[k];
        if (iv == null) continue;
        if (!started) { ctx.moveTo(xOf(k), yIdx(iv)); started = true; }
        else ctx.lineTo(xOf(k), yIdx(iv));
      }
      ctx.stroke();
      ctx.restore();
    }

    ctx.strokeStyle = cGold;
    ctx.lineWidth = 2.0;
    ctx.beginPath();
    for (var k2 = 0; k2 < N; k2++) {
      var cx = xOf(k2), cy = yCurve(curveArr[k2]);
      if (k2 === 0) ctx.moveTo(cx, cy); else ctx.lineTo(cx, cy);
    }
    ctx.stroke();

    // 下区：每日净申赎红青柱
    var maxFlow = 10;
    win.netBuy.forEach(function (v) { if (Math.abs(v) > maxFlow) maxFlow = Math.abs(v); });
    var zeroY = botTop + botH * 0.52;
    ctx.strokeStyle = cLine;
    ctx.beginPath(); ctx.moveTo(pad.left, zeroY); ctx.lineTo(pad.left + pw, zeroY); ctx.stroke();
    ctx.fillStyle = cFaint;
    ctx.textAlign = 'right';
    ctx.fillText('+' + Math.round(maxFlow) + '亿', pad.left - 6, botTop + 4);
    ctx.fillText('0', pad.left - 6, zeroY);

    var bw = Math.max(1, (pw / N) * 0.72);
    for (var b = 0; b < N; b++) {
      var fv = win.netBuy[b] || 0;
      var bx = xOf(b) - bw / 2;
      var bh = Math.max(1, (Math.abs(fv) / maxFlow) * (botH * 0.45));
      ctx.fillStyle = fv >= 0 ? cUp : cDown;
      if (fv >= 0) ctx.fillRect(bx, zeroY - bh, bw, bh);
      else ctx.fillRect(bx, zeroY, bw, bh);
    }

    ctx.fillStyle = cFaint;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    var tickIdxs = N <= 3 ? [0, N - 1] : [0, Math.floor(N * 0.33), Math.floor(N * 0.66), N - 1];
    tickIdxs.forEach(function (di) {
      var dStr = win.dates[di];
      if (dStr) ctx.fillText(N <= 130 ? dStr.slice(5) : dStr.slice(0, 7), xOf(di), H - 17);
    });

    if (st.etfHoverIdx !== null && st.etfHoverIdx >= 0 && st.etfHoverIdx < N) {
      var hx = xOf(st.etfHoverIdx);
      ctx.save();
      ctx.strokeStyle = cGold;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.beginPath(); ctx.moveTo(hx, pad.top); ctx.lineTo(hx, botTop + botH); ctx.stroke();
      ctx.restore();
    }

    canvas._etfMeta = {
      pad: pad, pw: pw, N: N, win: win, idxName: idxName,
    };
  }

  // ---------- 盘中分时合图（累计成交额 + 可选右轴累计主力净流入 + 下区逐分钟柱） ----------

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

    var hasFlow = !!(st.overlayFlow && Array.isArray(o.tf) && o.tf.length);
    var W = rect.width, H = rect.height;
    var pad = { top: 12, right: hasFlow ? 54 : 16, bottom: 24, left: 56 };
    var pw = W - pad.left - pad.right;
    var ph = H - pad.top - pad.bottom;

    var m = Math.min(st.data.minute_idx || (o.ta.length - 1), o.ta.length - 1);
    var totalSlots = SLOTS.length;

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

    var ydayMinPeak = 0;
    ydayMin.forEach(function (v) { if (v > ydayMinPeak) ydayMinPeak = v; });
    if (ydayMinPeak <= 0) baseMin.forEach(function (v) { if (v > ydayMinPeak) ydayMinPeak = v; });
    if (ydayMinPeak <= 0) todayMin.forEach(function (v) { if (v > ydayMinPeak) ydayMinPeak = v; });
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

    ctx.strokeStyle = cLine;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(pad.left, minTop); ctx.lineTo(W - pad.right, minTop); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(pad.left, minBot); ctx.lineTo(W - pad.right, minBot); ctx.stroke();
    ctx.fillStyle = cFaint;
    ctx.fillText(fmtAxis(minScaleMax), pad.left - 8, minTop + 3);
    ctx.fillText('0亿', pad.left - 8, minBot - 2);

    var xNoon = xOf(120);
    ctx.save();
    ctx.strokeStyle = cLine;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    ctx.beginPath(); ctx.moveTo(xNoon, cumTop); ctx.lineTo(xNoon, minBot); ctx.stroke();
    ctx.restore();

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
        ctx.fillStyle = barColor;
        ctx.fillRect(bx, minTop, bw, minBot - minTop);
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

    // 可选右轴叠加：当日累计主力净流入
    if (hasFlow) {
      var flowLen = Math.min(o.tf.length, m + 1);
      var maxAbsF = 5;
      for (var fi = 0; fi < flowLen; fi++) {
        var av = Math.abs(o.tf[fi] || 0);
        if (av > maxAbsF) maxAbsF = av;
      }
      maxAbsF *= 1.16;
      var fZeroY = cumTop + cumH * 0.5;
      var yFlow = function (fv) { return fZeroY - (fv / maxAbsF) * (cumH * 0.45); };
      var endF = o.tf[flowLen - 1] || 0;
      ctx.strokeStyle = endF >= 0 ? cUp : cDown;
      ctx.lineWidth = 1.75;
      ctx.beginPath();
      for (var fk = 0; fk < flowLen; fk++) {
        var fx = xOf(fk), fy = yFlow(o.tf[fk] || 0);
        if (fk === 0) ctx.moveTo(fx, fy); else ctx.lineTo(fx, fy);
      }
      ctx.stroke();

      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = cUp;
      ctx.fillText('+' + Math.round(maxAbsF) + '亿', pad.left + pw + 6, cumTop + 6);
      ctx.fillStyle = cFaint;
      ctx.fillText('0', pad.left + pw + 6, fZeroY);
      ctx.fillStyle = cDown;
      ctx.fillText('−' + Math.round(maxAbsF) + '亿', pad.left + pw + 6, cumBot - 4);
    }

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
      todayFlow: hasFlow ? o.tf : null,
      m: m, base: st.base, name: o.name,
    };
  }

  function jumpToKline(code, name) {
    if (!code) return;
    setView('stock');
    if (st.hooks.openCode) st.hooks.openCode(code, name || '');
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
        overlayFlow: st.overlayFlow,
        etfPool: st.etfPool,
        etfMetric: st.etfMetric,
        etfRange: st.etfRange,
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

    var overlayChk = el('mvOverlayFlowChk');
    if (overlayChk) {
      overlayChk.checked = st.overlayFlow;
      overlayChk.addEventListener('change', function () {
        st.overlayFlow = !!overlayChk.checked;
        savePrefs();
        render();
      });
    }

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
          jumpToKline(jump.dataset.jump, jump.dataset.name);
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
      var events = currentCombinedEvents().combined;
      st.readState = markEventsRead(events, st.readState, st.data.trade_date);
      saveStorage(READ_STORAGE_KEY, st.readState);
      render();
    });

    var feedList = el('mvFeedList');
    if (feedList) feedList.addEventListener('click', function (e) {
      var jump = e.target.closest('.mv-kline-link');
      if (jump) {
        e.stopPropagation();
        jumpToKline(jump.dataset.jump, jump.dataset.name);
        return;
      }
      var card = e.target.closest('.mv-ev-card');
      if (!card) return;
      if (card.dataset.evKind === 'etf') {
        var gid = card.dataset.evGroup;
        if (gid) {
          st.selectedEtfGroup = gid;
          st.expandedEtfGroups[gid] = true;
        }
        render();
        var etfPanel = el('mvEtfPanel');
        if (etfPanel && etfPanel.scrollIntoView) {
          etfPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        return;
      }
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
      if (ALERT_ALL_KEYS.indexOf(k) < 0) return;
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

    // ETF 底部面板事件
    var etfPoolSeg = el('mvEtfPoolSeg');
    if (etfPoolSeg) {
      etfPoolSeg.querySelectorAll('button').forEach(function (x) {
        x.classList.toggle('active', x.dataset.pool === st.etfPool);
      });
      etfPoolSeg.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-pool]');
        if (!b || b.dataset.pool === st.etfPool) return;
        st.etfPool = b.dataset.pool;
        etfPoolSeg.querySelectorAll('button').forEach(function (x) { x.classList.toggle('active', x === b); });
        savePrefs();
        fetchEtfData(false);
      });
    }

    var etfMetricSeg = el('mvEtfMetricSeg');
    if (etfMetricSeg) {
      etfMetricSeg.querySelectorAll('button').forEach(function (x) {
        x.classList.toggle('active', x.dataset.metric === st.etfMetric);
      });
      etfMetricSeg.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-metric]');
        if (!b) return;
        st.etfMetric = b.dataset.metric;
        etfMetricSeg.querySelectorAll('button').forEach(function (x) { x.classList.toggle('active', x === b); });
        savePrefs();
        drawEtfChart();
      });
    }

    var etfRangeSeg = el('mvEtfRangeSeg');
    if (etfRangeSeg) {
      etfRangeSeg.querySelectorAll('button').forEach(function (x) {
        x.classList.toggle('active', x.dataset.range === String(st.etfRange));
      });
      etfRangeSeg.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-range]');
        if (!b) return;
        st.etfRange = b.dataset.range;
        etfRangeSeg.querySelectorAll('button').forEach(function (x) { x.classList.toggle('active', x === b); });
        savePrefs();
        drawEtfChart();
      });
    }

    var resetEtfGroupBtn = el('mvResetEtfGroupBtn');
    if (resetEtfGroupBtn) resetEtfGroupBtn.addEventListener('click', function () {
      st.selectedEtfGroup = 'all';
      renderEtfPanel();
    });

    var etfGroupTbody = el('mvEtfGroupTbody');
    if (etfGroupTbody) etfGroupTbody.addEventListener('click', function (e) {
      var jump = e.target.closest('.mv-kline-link');
      if (jump) {
        e.stopPropagation();
        jumpToKline(jump.dataset.jump, jump.dataset.name);
        return;
      }
      var tr = e.target.closest('tr[data-etf-group]');
      if (!tr) return;
      var gid = tr.dataset.etfGroup;
      st.selectedEtfGroup = gid;
      st.expandedEtfGroups[gid] = !st.expandedEtfGroups[gid];
      renderEtfPanel();
    });

    // 盘中分时图悬停浮层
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
          drawChart(currentCombinedEvents().allIdxEvents);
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
        var tfVal = (hasToday && meta.todayFlow && idx < meta.todayFlow.length) ? meta.todayFlow[idx] : null;
        var refShort = baseShortName(meta.base);
        tip.innerHTML =
          '<div class="mv-ct-t">' + esc(SLOTS[idx]) + ' · ' + esc(meta.name) + '</div>' +
          '<div class="mv-ct-sec">累计</div>' +
          (hasToday ? '<div class="mv-ct-r"><span>今日累计</span><b>' + esc(fmtYi1(tc)) + '亿</b></div>' : '') +
          '<div class="mv-ct-r"><span>昨日对标</span><b>' + esc(fmtYi1(yc)) + '亿</b></div>' +
          '<div class="mv-ct-r"><span>5日对比</span><b>' + esc(fmtYi1(mc)) + '亿</b></div>' +
          (hasToday ? '<div class="mv-ct-r"><span>较' + esc(refShort) + '</span><b class="' + (diffCum >= 0 ? 'gold' : 'dim') + '">' + esc(fmtSign(diffCum, '亿', 1)) + ' (' + esc(fmtSign(dpctCum, '%', 1)) + ')</b></div>' : '') +
          (tfVal != null ? '<div class="mv-ct-r"><span>主力净流入</span><b class="' + (tfVal >= 0 ? 'up' : 'down') + '">' + esc(fmtSign(tfVal, '亿', 1)) + '</b></div>' : '') +
          '<div class="mv-ct-sec">单分钟</div>' +
          (hasToday ? '<div class="mv-ct-r"><span>今日单分</span><b>' + esc(fmtYi1(tm)) + '亿</b></div>' : '') +
          '<div class="mv-ct-r"><span>昨日单分</span><b>' + esc(fmtYi1(ym)) + '亿</b></div>' +
          '<div class="mv-ct-r"><span>5日单分</span><b>' + esc(fmtYi1(mm)) + '亿</b></div>';
        var tx = (x > rect.width * 0.62) ? (x - 222) : (x + 14);
        tip.style.left = Math.max(8, tx) + 'px';
        tip.style.top = '14px';
        tip.classList.add('on');
        drawChart(currentCombinedEvents().allIdxEvents);
      });
      canvas.addEventListener('mouseleave', function () {
        st.hoverIdx = null;
        tip.classList.remove('on');
        if (st.data) drawChart(currentCombinedEvents().allIdxEvents);
      });
    }

    // 5 年 ETF 历史图悬停浮层
    var etfCanvas = el('mvEtfCanvas');
    var etfTip = el('mvEtfTip');
    if (etfCanvas && etfTip) {
      etfCanvas.addEventListener('mousemove', function (e) {
        var meta = etfCanvas._etfMeta;
        if (!meta || !meta.N) return;
        var rect = etfCanvas.getBoundingClientRect();
        var x = e.clientX - rect.left;
        if (x < meta.pad.left || x > rect.width - meta.pad.right) {
          st.etfHoverIdx = null;
          etfTip.classList.remove('on');
          drawEtfChart();
          return;
        }
        var idx = Math.max(0, Math.min(meta.N - 1, Math.floor(((x - meta.pad.left) / meta.pw) * meta.N)));
        st.etfHoverIdx = idx;
        var fv = meta.win.netBuy[idx] || 0;
        var cv = meta.win.cumNetBuy[idx] || 0;
        var hv = meta.win.holdMv[idx] || 0;
        var iv = meta.win.indexClose[idx];
        etfTip.innerHTML =
          '<div class="mv-ct-t">' + esc(meta.win.dates[idx]) + '</div>' +
          '<div class="mv-ct-r"><span>当日净申赎</span><b class="' + (fv >= 0 ? 'up' : 'down') + '">' + esc(fmtSign(fv, '亿', 1)) + '</b></div>' +
          '<div class="mv-ct-r"><span>区间累计净买</span><b>' + esc(fmtSign(cv, '亿', 1)) + '</b></div>' +
          '<div class="mv-ct-r"><span>持仓市值</span><b>' + esc(Math.round(hv).toLocaleString('en-US')) + '亿</b></div>' +
          (iv != null ? '<div class="mv-ct-r"><span>' + esc(meta.idxName) + '</span><b>' + iv.toFixed(1) + '</b></div>' : '');
        var tx = (x > rect.width * 0.62) ? (x - 216) : (x + 14);
        etfTip.style.left = Math.max(8, tx) + 'px';
        etfTip.style.top = '12px';
        etfTip.classList.add('on');
        drawEtfChart();
      });
      etfCanvas.addEventListener('mouseleave', function () {
        st.etfHoverIdx = null;
        etfTip.classList.remove('on');
        drawEtfChart();
      });
    }

    window.addEventListener('hashchange', function () {
      if (location.hash === '#market' && st.view !== 'market') {
        setView('market', { skipHash: true });
      } else if (location.hash !== '#market' && st.view === 'market') {
        st.view = 'stock';
        syncBodyView();
      }
    });

    window.addEventListener('resize', function () {
      if (st.view === 'market' && st.data) {
        drawChart(currentCombinedEvents().allIdxEvents);
        drawEtfChart();
      }
    });

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && st.sessionKnown && !st.demo && st.cnOpen) {
        fetchData(false);
        if (st.view === 'market') fetchEtfData(false);
      }
    });

    // 1 秒倒计时 + 10 秒盘中量能轮询 + 每 30 秒宽基 ETF 刷新
    setInterval(function () {
      if (!st.sessionKnown || st.demo || !st.cnOpen || document.hidden) return;
      st.countdown -= 1;
      if (st.countdown <= 0) {
        st.countdown = 10;
        st.etfPollTick = (st.etfPollTick + 1) % 3;
        fetchData(false);
        if (st.etfPollTick === 0) fetchEtfData(false);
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
        if (typeof savedPrefs.overlayFlow === 'boolean') st.overlayFlow = savedPrefs.overlayFlow;
        if (savedPrefs.etfPool === 'huijin23' || savedPrefs.etfPool === 'all35') st.etfPool = savedPrefs.etfPool;
        if (savedPrefs.etfMetric === 'cum' || savedPrefs.etfMetric === 'hold') st.etfMetric = savedPrefs.etfMetric;
        if (savedPrefs.etfRange != null) st.etfRange = String(savedPrefs.etfRange);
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
        fetchEtfData(false);
      } else {
        render();
      }
    },
    setView: setView,
    leave: leave,
    currentView: function () { return st.view; },
    redraw: function () {
      if (st.view === 'market' && st.data) {
        drawChart(currentCombinedEvents().allIdxEvents);
        drawEtfChart();
      }
    },
  };

  root.ChanMarketVolume = api;
})(typeof window !== 'undefined' ? window : globalThis);
