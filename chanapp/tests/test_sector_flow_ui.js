'use strict';
/* 板块盘中资金流向核心计算、右侧防重叠标签布局、筛选排序与页面结构契约测试（离线直跑）。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sf = require('../web/sector_flow.js');
const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8');
const mvJs = fs.readFileSync(path.join(__dirname, '../web/market_volume.js'), 'utf8');

// 1. 241 分钟规范槽位与标题格式化
assert.equal(sf.SLOTS.length, 241, 'A 股应有 241 个规范分钟槽位');
assert.equal(sf.SLOTS[0], '09:30');
assert.equal(sf.SLOTS[120], '11:30');
assert.equal(sf.SLOTS[121], '13:01');
assert.equal(sf.SLOTS[240], '15:00');
assert.equal(sf.formatChartTitle('2026-12-16'), '12月16日盘中资金流向');
assert.equal(sf.formatChartTitle('2026-01-05'), '1月5日盘中资金流向');

// 2. 降采样：5 分粒度保留首点、5 分钟整数槽位与末点
const dense = Array.from({ length: 13 }, (_, i) => [i, i * 1.5]); // 0..12
const ds5 = sf.downsamplePoints(dense, 5);
assert.deepEqual(ds5.map(p => p[0]), [0, 5, 10, 12], '5 分降采样必须保留首点、5 的倍数和最新末点');
assert.equal(sf.downsamplePoints(dense, 1).length, 13, '1 分粒度保留全量点');

// 3. 稀疏采样点取值（新浪盘中采样场景）
const sparse = [[5, 12.5], [15, 18.2], [30, 16.0]];
assert.equal(sf.valueAtSlot(sparse, 2), null, '首采样点之前返回 null');
assert.equal(sf.valueAtSlot(sparse, 5), 12.5);
assert.equal(sf.valueAtSlot(sparse, 12), 12.5, '采样点之间沿用最近已采样值');
assert.equal(sf.valueAtSlot(sparse, 30), 16.0);

// 4. Y 轴刻度自动对齐且恒含 0 轴
const b1 = sf.computeYBounds([
  { points: [[0, 0], [60, 29.72]] },
  { points: [[0, 0], [60, -33.0]] },
]);
assert.ok(b1.ticks.includes(0), 'Y 轴刻度必须包含 0 亿基线');
assert.ok(b1.max >= 30 && b1.min <= -35, 'Y 轴应完整包络极值并留余量');

// 5. 右侧标签防重叠布局：16 个密集标签互不重叠、不越界、保持净流入降序
const crowded = Array.from({ length: 16 }, (_, i) => ({
  code: 'BK' + String(1000 + i),
  name: '板块' + i,
  val: 20 - i * 2.5,
  rawY: 200 + (i - 8) * 3, // 故意密集挤在中段
}));
const placed = sf.layoutRightLabels(crowded, 20, 420, 22);
assert.equal(placed.length, 16);
for (let i = 0; i < placed.length; i++) {
  assert.ok(placed[i].y >= 20 - 1e-6 && placed[i].y <= 420 + 1e-6, '标签 y 不得越出画布边界');
  if (i > 0) {
    assert.ok(placed[i].y - placed[i - 1].y >= 21.9, '相邻标签间距不得小于最小防重叠间距');
    assert.ok(placed[i - 1].val >= placed[i].val, '标签应维持净流入降序排列');
  }
}

// 6. 表格筛选与排序（星标、方向、关键词）
const sampleData = {
  top_inflow: [
    { code: 'BK1207', name: '计算机', net: 92.7, pct: 4.88 },
    { code: 'BK1201', name: '电子', net: 21.25, pct: 2.41 },
  ],
  top_outflow: [
    { code: 'BK0438', name: '食品饮料', net: -15.71, pct: -1.42 },
    { code: 'BK0475', name: '银行Ⅱ', net: -7.34, pct: -0.88 },
  ],
  pinned_rows: [{ code: 'BK0475', name: '银行Ⅱ', net: -7.34, pct: -0.88 }],
  catalog: [],
};
assert.equal(sf.filterTableRows(sampleData, 'inflow', '', []).length, 2);
assert.equal(sf.filterTableRows(sampleData, 'outflow', '', []).length, 2);
assert.deepEqual(sf.filterTableRows(sampleData, 'pinned', '', ['BK0475']).map(r => r.code), ['BK0475']);
assert.deepEqual(sf.filterTableRows(sampleData, 'all', '电子', []).map(r => r.code), ['BK1201']);
const byPctAsc = sf.sortTableRows(sf.filterTableRows(sampleData, 'all', '', []), 'pct', 'asc');
assert.equal(byPctAsc[0].code, 'BK0438');
assert.equal(byPctAsc[byPctAsc.length - 1].code, 'BK1207');

// 7. HTML / 三视图协同与简化控件契约
for (const id of [
  'navSectorFlow', 'sfHeader', 'sfSourceSeg', 'sfCategorySeg', 'sfCaliberTag',
  'sfLivePill', 'sfRefreshBtn', 'sectorFlowView', 'sfCanvas', 'sfChartTitle',
  'sfChartUpdate', 'sfTopSeg', 'sfTablePanel', 'sfSearchInput', 'sfTbody',
]) {
  assert.match(html, new RegExp('id="' + id + '"'), 'index.html 必须包含 #' + id);
}
assert.ok(!html.includes('id="sfStepSeg"'), '应移除 5分/1分 粒度切换，统一展示 1 分钟数据');
assert.ok(!html.includes('data-top="8"'), '展示条数只保留前5/后5与前10/后10');
assert.match(html, /data-top="5"/);
assert.match(html, /data-top="10"/);
assert.deepEqual(sf.SOURCE_CATEGORIES.eastmoney.map(c => c.id), ['industry', 'industry_l1', 'concept']);
assert.match(html, /data-source="eastmoney"/, '必须提供东方财富源切换钮');
assert.match(html, /data-source="sina"/, '必须提供新浪财经源切换钮');
assert.match(html, /<script src="\/sector_flow\.js"><\/script>/, 'index.html 必须引入 sector_flow.js');
assert.match(appJs, /ChanSectorFlow\.init/, 'app.js 必须初始化 ChanSectorFlow');
assert.match(appJs, /openCode:\s*openCode[\s\S]*ChanSectorFlow|ChanSectorFlow\.init\(\{\s*openCode:\s*openCode/, 'app.js 必须向 ChanSectorFlow 传入 openCode 以便点击个股跳 K 线');
assert.match(appJs, /ChanSectorFlow\.onSession/, 'app.js 必须向 ChanSectorFlow 同步交易时段与 demo 状态');
assert.match(appJs, /ChanSectorFlow\.redraw/, 'app.js 主题切换必须重绘板块资金图');
assert.match(mvJs, /ChanSectorFlow\.leave/, '切到大盘量能时必须退出板块资金视图');

console.log('sector flow UI & layout checks passed');
