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
      sh000001: { name: '上证指数', secid: '1.000001', available: true, can_kline: true, pc: 3600, price: shTp[n - 1], pct: 0.5, snap_amt: shTa.reduce((a, b) => a + b, 0), ta: shTa, tp: shTp, ya: makeDay(25), ma: makeDay(28), af: 6700 },
      sz399001: { name: '深证成指', secid: '0.399001', available: true, can_kline: true, pc: 10600, price: szTp[n - 1], pct: 0.9, snap_amt: szTa.reduce((a, b) => a + b, 0), ta: szTa, tp: szTp, ya: makeDay(35), ma: makeDay(38), af: 9100 },
      sh000688: { name: '科创50', secid: '1.000688', available: true, can_kline: true, pc: 1400, price: kcTp[n - 1], pct: 1.2, snap_amt: kcTa.reduce((a, b) => a + b, 0), ta: kcTa, tp: kcTp, ya: makeDay(4), ma: makeDay(4), af: 964 },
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

// 3. 腾讯备源下中证2000优雅降级
const dTc = makeSampleData({ source: 'tencent' });
assert.equal(mv.computeMetrics(dTc, 'csi932000', 'yday').available, false);
assert.equal(mv.computeMetrics(dTc, 'two', 'yday').available, true);

// 4. 动态图例随图表模式与对比基准切换
const lgCum = mv.chartLegendItems('cum', 'yday', 4);
assert.deepEqual(lgCum.map(x => x.label), ['今日累计', '昨日同期', '近4日中位', '短时放量触发点']);
const lgMinYday = mv.chartLegendItems('min', 'yday', 4);
assert.deepEqual(lgMinYday.map(x => x.label), ['今日每分钟', '短时放量窗口', '昨日同期']);
assert.equal(lgMinYday[0].cls, 'mv-lg-bar');
assert.equal(lgMinYday[1].cls, 'mv-lg-bar surge');
const lgMinMed = mv.chartLegendItems('min', 'med4', 4);
assert.deepEqual(lgMinMed.map(x => x.label), ['今日每分钟', '短时放量窗口', '近4日中位']);

// 5. HTML 结构、控件归属与夜间主题滚动条契约
for (const id of ['sbNav', 'navStock', 'navMarket', 'navSurgeCount', 'mvHeader', 'marketView', 'mvChartPanel', 'mvChartModeSeg', 'mvChartLegend', 'mvResetTwoBtn', 'mvMarkReadBtn', 'ftMarketTicker', 'metaBar']) {
  assert.match(html, new RegExp('id="' + id + '"'), 'index.html 必须包含 #' + id);
}
const headerBlock = html.slice(html.indexOf('id="mvHeader"'), html.indexOf('id="themeBtn"'));
assert.ok(!headerBlock.includes('id="mvChartModeSeg"'), '累计/逐分钟切换应放在图表卡片内而非顶栏');
const chartBlock = html.slice(html.indexOf('id="mvChartPanel"'), html.indexOf('id="mvStylePanel"'));
assert.ok(chartBlock.includes('id="mvChartModeSeg"'), '累计/逐分钟切换必须位于图表卡片内');
assert.match(html, /\.soft-btn\[hidden\]\s*\{\s*display:\s*none;\s*\}/, 'hidden 的 .soft-btn（如回到沪深两市）必须真正隐藏');
assert.match(html, /color-scheme:\s*dark/, '夜间主题必须声明 color-scheme: dark');
assert.match(html, /<script src="\/market_volume\.js"><\/script>/, 'index.html 必须引入 market_volume.js');

console.log('market volume UI & unread logic checks passed');
