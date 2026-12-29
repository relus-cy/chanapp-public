'use strict';
/* 大盘量能核心计算、放量检测、已读清零与页面结构契约测试（离线直跑）。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const mv = require('../web/market_volume.js');
const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');

function makeDay(val, len = mv.SLOTS.length) {
  return Array.from({ length: len }, () => val);
}

function makeSampleData(opts = {}) {
  const n = opts.minutes || 30;
  const shTa = makeDay(30, n);
  const szTa = makeDay(40, n);
  const shTp = Array.from({ length: n }, (_, i) => 3600 + i * 0.5);
  const szTp = Array.from({ length: n }, (_, i) => 10600 + i * 2);

  const kcTa = makeDay(4, n);
  const kcTp = Array.from({ length: n }, (_, i) => 1400 + i * 0.1);
  // 在第 20-22 分钟注入一次真实放量拉升（价量齐升，RVOL>=2.4x, 环比>=2.4x）
  if (n > 22) {
    kcTa[20] = 12; kcTa[21] = 13; kcTa[22] = 11;
    kcTp[20] = kcTp[19] * 1.003;
    kcTp[21] = kcTp[19] * 1.006;
    kcTp[22] = kcTp[19] * 1.009;
  }
  // 可选：在第 27-29 分钟注入第二次新放量杀跌
  if (opts.secondSurge && n > 29) {
    kcTa[27] = 12; kcTa[28] = 14; kcTa[29] = 12;
    kcTp[27] = kcTp[26] * 0.996;
    kcTp[28] = kcTp[26] * 0.993;
    kcTp[29] = kcTp[26] * 0.990;
  }

  return {
    mode: 'real',
    available: true,
    source: opts.source || 'eastmoney',
    trade_date: opts.tradeDate || '2026-12-10',
    minute_idx: n - 1,
    current_slot: mv.SLOTS[n - 1],
    hist_days: ['2026-12-08', '2026-12-09'],
    indices: {
      sh000001: { name: '上证指数', secid: '1.000001', available: true, can_kline: true, pc: 3600, price: shTp[n - 1], pct: 0.5, snap_amt: shTa.reduce((a, b) => a + b, 0), net_inflow: -9.4, net_inflow_pct: -1.25, super_inflow: 3.5, outer_ratio: 48.5, ta: shTa, tp: shTp, tf: Array.from({ length: n }, (_, i) => -9.4 * ((i + 1) / n)), ya: makeDay(25), ma: makeDay(28), af: 6700 },
      sz399001: { name: '深证成指', secid: '0.399001', available: true, can_kline: true, pc: 10600, price: szTp[n - 1], pct: 0.9, snap_amt: szTa.reduce((a, b) => a + b, 0), net_inflow: -9.5, net_inflow_pct: -0.95, super_inflow: 30.9, outer_ratio: 48.8, ta: szTa, tp: szTp, tf: Array.from({ length: n }, (_, i) => -9.5 * ((i + 1) / n)), ya: makeDay(35), ma: makeDay(38), af: 9100 },
      sh000688: { name: '科创50', secid: '1.000688', available: true, can_kline: true, pc: 1400, price: kcTp[n - 1], pct: 1.2, snap_amt: kcTa.reduce((a, b) => a + b, 0), net_inflow: 4.2, net_inflow_pct: 3.5, outer_ratio: 56.4, ta: kcTa, tp: kcTp, tf: Array.from({ length: n }, (_, i) => 4.2 * ((i + 1) / n)), ya: makeDay(4), ma: makeDay(4), af: 964 },
      csi932000: { name: '中证2000', secid: '2.932000', available: opts.source !== 'tencent', can_kline: false },
    },
  };
}

// 1. 规范化 241 槽位与两市合成
assert.equal(mv.SLOTS.length, 241, 'A 股应有 241 个规范分钟槽位');
assert.equal(mv.SLOTS[0], '09:30');
assert.equal(mv.SLOTS[120], '11:30');
assert.equal(mv.SLOTS[121], '13:01');
assert.equal(mv.SLOTS[240], '15:00');

const d1 = makeSampleData({ minutes: 25 });
const twoYday = mv.computeMetrics(d1, 'two', 'yday');
assert.equal(twoYday.available, true);
assert.equal(Math.round(twoYday.cur), 25 * 70, '两市累计应为沪+深');
assert.equal(Math.round(twoYday.baseSame), 25 * 60, '昨日同期应为沪+深昨日累加');
assert.ok(twoYday.deltaAmt > 0 && twoYday.deltaPct > 15);
assert.equal(twoYday.netFlow, -18.9, '两市主力净流入应为沪+深相加');
assert.equal(twoYday.superFlow, 34.4, '两市超大单净额应为沪+深相加');
assert.equal(twoYday.outerRatio, null, '两市合计行不跨市合算手数外盘比');
assert.equal(Math.round(twoYday.w3), 210, '两市近3分成交额应为最近3分钟沪+深累加');
assert.equal(Math.round(twoYday.histW3), 198, '两市近4日同3分基准应为 ma 最近3分钟累加');
assert.equal(mv.computeMetrics(d1, 'sh000688', 'yday').outerRatio, 56.4);
assert.equal(mv.fmtW3(285.44), '285.4亿');
assert.equal(mv.fmtW3(1234.6), '1,235亿');
assert.equal(mv.fmtW3(null), '--');
const twoMed = mv.computeMetrics(d1, 'two', 'med4');
assert.equal(Math.round(twoMed.baseSame), 25 * 66, '切近4日中位应使用 ma 序列');

// 2. 放量检测 + 方向标签 + 已读清零与新提醒递增
const ev1 = mv.detectSurges(d1, { rvolTh: 1.8, accelTh: 1.45, cooldown: 5 });
const kcEv1 = ev1.filter(e => e.key === 'sh000688');
assert.equal(kcEv1.length, 1, '第 20-22 分钟注入应触发 1 次科创50放量（冷却期内不重复触发）');
assert.equal(kcEv1[0].label, '放量拉升');

let readState = { trade_date: '', read_ids: [] };
assert.equal(mv.unreadEvents(ev1, readState, d1.trade_date).length, ev1.length, '未标记前全部为未读');

// 点击「已读」：未读归零
readState = mv.markEventsRead(ev1, readState, d1.trade_date);
assert.equal(mv.unreadEvents(ev1, readState, d1.trade_date).length, 0, '已读后侧栏提醒计数必须归零');

// 稍后新出现一次放量杀跌：未读恢复递增为 1
const d2 = makeSampleData({ minutes: 30, secondSurge: true });
const ev2 = mv.detectSurges(d2, { rvolTh: 1.8, accelTh: 1.45, cooldown: 5 });
const unread2 = mv.unreadEvents(ev2, readState, d2.trade_date);
assert.equal(unread2.length, 1, '已读后新触发的放量应重新计为 1 条未读');
assert.equal(unread2[0].label, '放量杀跌');

// 次日开盘：trade_date 切换时已读状态自动清空
assert.equal(mv.unreadEvents(ev1, readState, '2026-12-11').length, ev1.length, '新交易日自动重置已读水位');

// 3. 腾讯备源下中证2000优雅降级；东财冷启动仅含快照时透出 snapshotOnly 实时指标
const dTc = makeSampleData({ source: 'tencent' });
assert.equal(mv.computeMetrics(dTc, 'csi932000', 'yday').available, false);
assert.equal(mv.computeMetrics(dTc, 'csi932000', 'yday').snapshotOnly, false);
assert.equal(mv.computeMetrics(dTc, 'two', 'yday').available, true);
const dSnapOnly = makeSampleData({ source: 'eastmoney' });
dSnapOnly.indices.csi932000 = {
  name: '中证2000', secid: '2.932000', available: false, snapshot_only: true, can_kline: false,
  price: 2450.5, pct: 0.82, snap_amt: 1234.5, net_inflow: -2.9, net_inflow_pct: -0.23, outer_ratio: 52.1,
};
const csiSnap = mv.computeMetrics(dSnapOnly, 'csi932000', 'yday');
assert.equal(csiSnap.available, false);
assert.equal(csiSnap.snapshotOnly, true);
assert.equal(csiSnap.cur, 1234.5);
assert.equal(csiSnap.netFlow, -2.9);
assert.equal(csiSnap.outerRatio, 52.1);
assert.equal(csiSnap.w3, null, '仅快照降级行不应构造近3分成交额');

// 4. 合并图图例（含主力净流入开关）、基准命名、排序与异动合流
const lgNoFlow = mv.chartLegendItems('combo', 'yday', false);
assert.deepEqual(lgNoFlow.map(x => x.label), ['今日累计', '昨日对标', '5日对比', '今日单分', '短时放量', '放量触发']);
const lgWithFlow = mv.chartLegendItems('combo', 'yday', true);
assert.ok(lgWithFlow.some(x => x.label === '主力净流入'), '开启资金叠加且有数据时图例应包含主力净流入');
assert.equal(mv.baseDisplayName('yday'), '昨日成交对标');
assert.equal(mv.baseDisplayName('med4'), '5日成交对比');

// 首卡 KPI（写法 A）：主推同期放缩量差额与百分比，副行并列两市与昨同刻/5日同刻绝对额
const kpiYday = mv.formatKpiBaseCompare({ available: true, cur: 1134.2, baseSame: 1064.1, deltaAmt: 70.1, deltaPct: 6.584 }, 'yday');
assert.deepEqual(kpiYday, {
  title: '昨日成交对标',
  mainText: '+70',
  pctText: '+6.58%',
  pillCls: 'mv-kpi-pill pos',
  subText: '两市 1,134亿 · 昨同刻 1,064亿',
});
const kpiMedNeg = mv.formatKpiBaseCompare({ available: true, cur: 11250.4, baseSame: 12377.2, deltaAmt: -1126.8, deltaPct: -9.104 }, 'med4');
assert.deepEqual(kpiMedNeg, {
  title: '5日成交对比',
  mainText: '−1,127',
  pctText: '−9.10%',
  pillCls: 'mv-kpi-pill neg',
  subText: '两市 11,250亿 · 5日同刻 12,377亿',
});

// 卡 1 全天预测行 + 卡 2 近 3 分钟量能主卡
assert.equal(
  mv.formatKpiPredLine({ available: true, pred: 19650, yFull: 18500 }),
  '预测全天 1.97万亿 (+6.2%)'
);
assert.equal(
  mv.formatKpiPredLine({ available: true, pred: 11300, yFull: 11360 }),
  '预测全天 1.13万亿 (−0.5%)'
);
assert.deepEqual(
  mv.formatKpiRhythm({ available: true, w3: 129.4, histW3: 89.6, rvol: 1.444, accel: 1.253 }, 4),
  {
    mainText: '129',
    pillText: 'RVOL 1.44×',
    pillCls: 'mv-kpi-pill pos',
    subText: '近4日同3分 89.6亿 · 环比前5分 1.25×',
  }
);
assert.deepEqual(
  mv.formatKpiRhythm({ available: true, w3: 82.3, histW3: 110.2, rvol: 0.747, accel: 0.88 }, 3),
  {
    mainText: '82.3',
    pillText: 'RVOL 0.75×',
    pillCls: 'mv-kpi-pill neg',
    subText: '近3日同3分 110亿 · 环比前5分 0.88×',
  }
);

// 指数异动与 ETF 护盘脉冲合流排序及筛选
const mergedEv = mv.mergeSurgeEvents(
  [{ id: '1', kind: 'idx', idx: 20, key: 'sh000688', rvol: 2.1 }],
  [{ id: '2', kind: 'etf', idx: 24, key: 'sh510300', rvol: 4.5 }]
);
assert.deepEqual(mergedEv.map(x => x.id), ['2', '1'], '应按分钟槽倒序合流指数与 ETF 异动');

// ETF 5 年历史区间切片与区间累计净买入计算
const sliced = mv.sliceEtfDailyWindow(
  {
    dates: ['2022-04-25', '2023-10-16', '2024-02-05', '2026-12-23'],
    net_buy: [10, 50, 120, -20],
    hold_mv: [1000, 1500, 2200, 3100],
    index_close: [2900, 3080, 2700, 3578],
  },
  '2023-10-16'
);
assert.deepEqual(sliced.dates, ['2023-10-16', '2024-02-05', '2026-12-23']);
assert.deepEqual(sliced.cumNetBuy, [50, 170, 150], '区间累计净买入应从所选窗口起点累加');

// 拖拽自定义顺序：两市始终置顶，其余宽基按拖拽重排
const reordered = mv.reorderKeys(mv.ORDER, 'sz399006', 'sh000016');
assert.equal(reordered[0], 'two', '两市合计行必须固定首行');
assert.equal(reordered[1], 'sz399006', '创业板指应移至上证50位置');
assert.equal(reordered[2], 'sh000016');

// 点击表头按列排序：支持成交额、近3分成交额、RVOL、主力净流入与主动买盘外盘比，不可用或空值沉底
const metricsMap = {
  two: { key: 'two', available: true, cur: 10000, deltaPct: 5, netFlow: -18.9, outerRatio: null, w3: 320, rvol: 1.2 },
  sh000016: { key: 'sh000016', available: true, cur: 800, deltaPct: -2, netFlow: -20.5, outerRatio: 46.8, w3: 22.5, rvol: 0.9 },
  sh000300: { key: 'sh000300', available: true, cur: 3200, deltaPct: 8, netFlow: -25.6, outerRatio: 49.0, w3: 98.4, rvol: 1.5 },
  sh000688: { key: 'sh000688', available: true, cur: 1100, deltaPct: 18, netFlow: -3.0, outerRatio: 50.9, w3: 82.0, rvol: 2.3 },
  sh000852: { key: 'sh000852', available: true, cur: 2100, deltaPct: 11, netFlow: 25.1, outerRatio: 55.8, w3: 64.0, rvol: 1.7 },
  csi932000: { key: 'csi932000', available: false, w3: null },
  sz399006: { key: 'sz399006', available: true, cur: 2600, deltaPct: 14, netFlow: 3.9, outerRatio: 52.1, w3: 75.8, rvol: 1.9 },
};
const byCurDesc = mv.sortRowKeys(mv.ORDER, metricsMap, 'cur', 'desc');
assert.deepEqual(byCurDesc, ['two', 'sh000300', 'sz399006', 'sh000852', 'sh000688', 'sh000016', 'csi932000'], '按成交额降序且不可用沉底');
const byFlowDesc = mv.sortRowKeys(mv.ORDER, metricsMap, 'netFlow', 'desc');
assert.deepEqual(byFlowDesc, ['two', 'sh000852', 'sz399006', 'sh000688', 'sh000016', 'sh000300', 'csi932000'], '按主力净流入降序');
const byOuterDesc = mv.sortRowKeys(mv.ORDER, metricsMap, 'outerRatio', 'desc');
assert.deepEqual(byOuterDesc, ['two', 'sh000852', 'sz399006', 'sh000688', 'sh000300', 'sh000016', 'csi932000'], '按主动买盘占比降序');
const byW3Desc = mv.sortRowKeys(mv.ORDER, metricsMap, 'w3', 'desc');
assert.deepEqual(byW3Desc, ['two', 'sh000300', 'sh000688', 'sz399006', 'sh000852', 'sh000016', 'csi932000'], '按近3分成交额降序且不可用沉底');
const byRvolAsc = mv.sortRowKeys(mv.ORDER, metricsMap, 'rvol', 'asc');
assert.deepEqual(byRvolAsc, ['two', 'sh000016', 'sh000300', 'sh000852', 'sz399006', 'sh000688', 'csi932000'], '按 RVOL 升序且不可用沉底');

// 提醒标的筛选：只勾选两市时，科创50放量不进入提醒流
const onlyTwo = mv.detectSurges(d1, { rvolTh: 1.8, accelTh: 1.45, cooldown: 5, allowedKeys: ['two'] });
assert.ok(onlyTwo.every(e => e.key === 'two'), '未勾选的科创50不应产生提醒');
const onlyKc = mv.detectSurges(d1, { rvolTh: 1.8, accelTh: 1.45, cooldown: 5, allowedKeys: ['sh000688'] });
assert.equal(onlyKc.length, 1);
assert.equal(onlyKc[0].key, 'sh000688');
assert.deepEqual(mv.normalizeAlertKeys([]), [], '允许全部取消勾选');
assert.deepEqual(mv.normalizeAlertKeys(null), mv.ALERT_ALL_KEYS, '缺失配置时默认全选（含汇金ETF）');
assert.deepEqual(mv.normalizeAlertKeys(['two', 'etf']), ['two', 'etf'], '支持单独勾选两市与汇金ETF提醒');

// 5. HTML 结构、去重合并、宽屏固定高度内滚与文案洁净度契约
for (const id of [
  'sbNav', 'navStock', 'navMarket', 'navSurgeCount', 'mvHeader', 'marketView',
  'mvKpiBaseLabel', 'mvKpiTotal', 'mvKpiDeltaPct', 'mvKpiSplit', 'mvKpiPred',
  'mvKpiW3', 'mvKpiRvolPill', 'mvKpiRhythmSub',
  'mvChartPanel', 'mvOverlayFlowChk', 'mvChartLegend', 'mvResetTwoBtn',
  'mvTablePanel', 'mvResetOrderBtn', 'mvFeedPanel', 'mvAlertTargets', 'mvMarkReadBtn',
  'mvEtfPanel', 'mvEtfPoolSeg', 'mvEtfMetricSeg', 'mvEtfRangeSeg', 'mvEtfCanvas', 'mvEtfGroupTbody',
  'ftMarketTicker', 'metaBar',
]) {
  assert.match(html, new RegExp('id="' + id + '"'), 'index.html 必须包含 #' + id);
}
assert.ok(!html.includes('id="mvStylePanel"'), '已合并进明细表微条的重复宽基对比面板应已删除');
for (const banned of ['同源比同源', '点击下方宽基行可切图', '点击任意行切换', '按宽基归集（点行', '盘中 T+0 vs 份额', '超大单+大单', '公式：(T份额']) {
  assert.ok(!html.includes(banned), '无必要副标题与功能描述词必须清理: ' + banned);
}
assert.match(html, /\.mv-etf-tbl-scroll\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0;/, '宽屏下 ETF 右侧归集表必须锚定左图高度内滚以防展开跳动');
assert.ok(html.includes('昨日成交对标') && html.includes('5日成交对比'), '基准按钮应采用清晰命名');
const w3ThPos = html.indexOf('data-sort="w3"');
const rvolThPos = html.indexOf('data-sort="rvol"');
assert.ok(w3ThPos > 0 && rvolThPos > w3ThPos, '明细表应在近3分 RVOL 左侧提供可排序的近3分成交额列');
assert.ok(html.includes('近3分成交额'), '明细表应包含近3分成交额表头');
assert.match(html, /\.soft-btn\[hidden\]\s*\{\s*display:\s*none;\s*\}/, 'hidden 的 .soft-btn（如回到沪深两市）必须真正隐藏');
assert.match(html, /color-scheme:\s*dark/, '夜间主题必须声明 color-scheme: dark');
assert.match(html, /<script src="\/market_volume\.js"><\/script>/, 'index.html 必须引入 market_volume.js');

console.log('market volume UI & unread logic checks passed');
