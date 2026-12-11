'use strict';
/* 主图均线设置（web/ma.js）：周期可改、逐条开关、颜色按色位自动分配（可逐条覆盖）、线宽可选、至多 10 条。
   实现前列出的失败方式：
   - 本地保存缺失、损坏、条数超限、周期重复或越界时页面报错，或画出超过 10 条、重复的均线；
   - 改周期或开关一条线时，其他线换了颜色（色位跟着排序位置走）；新加的线与已有线撞色；
   - 输入非整数、过小过大或重复的周期仍被接受，或拒绝后原设置被改坏；
   - 满 10 条仍能添加；删光后无法再添加，或重载后删光的设置又变回默认；
   - 逐条颜色、线宽：非法值（非 #rrggbb、线宽越界或非整数）被存下后画出坏线；非法值连带丢掉整条线；
     旧版保存（无颜色、线宽字段）读不回；恢复默认没有清掉逐条样式；
   - 均线数值错位（前 n-1 根应无值，第 n 根起为 n 根收盘均值）。 */
const assert = require('node:assert/strict');
const ma = require('../web/ma.js');

const store = value => key => (key === ma.STORE_KEY ? value : null);
const periods = cfg => cfg.map(l => l.n);

// 默认：5、13、20、55、144、250，前三条打开；色位 0..5
{
  const cfg = ma.readConfig(store(null));
  assert.deepEqual(periods(cfg), [5, 13, 20, 55, 144, 250]);
  assert.deepEqual(cfg.map(l => l.on), [true, true, true, false, false, false]);
  assert.deepEqual(cfg.map(l => l.slot), [0, 1, 2, 3, 4, 5]);
  assert.equal(ma.MAX, 10);
  assert.ok(cfg.every(l => l.color === undefined && l.width === undefined), '默认不带逐条样式');
}

// 损坏或类型不对的保存值、全部无效的条目回到默认；读取抛错也回到默认；删光后保存的空数组照样空着
{
  assert.deepEqual(ma.readConfig(store('[]')), []);
  for (const bad of ['{', '"x"', '{"a":1}', '[{"n":1}]', 'null']) {
    assert.deepEqual(periods(ma.readConfig(store(bad))), [5, 13, 20, 55, 144, 250], bad);
  }
  assert.deepEqual(periods(ma.readConfig(() => { throw new Error('blocked'); })), [5, 13, 20, 55, 144, 250]);
}

// 逐条清洗：越界、非整数、重复周期丢弃；色位越界或重复的重新分配最小空位；超过 10 条截断；结果按周期升序
{
  const saved = JSON.stringify([
    { n: 30, on: true, slot: 2 }, { n: 10, on: false, slot: 2 }, { n: 1, on: true, slot: 0 },
    { n: 1000, on: true, slot: 1 }, { n: 7.5, on: true, slot: 1 }, { n: 30, on: false, slot: 4 },
    { n: 60, on: 'yes', slot: 9 }, { n: 99, slot: 0 }, { n: 120, on: true, slot: 1 },
    { n: 200, on: true, slot: 3 }, { n: 250, on: true, slot: 5 }, { n: 300, on: true, slot: 6 },
    { n: 400, on: true, slot: 0 }, { n: 500, on: true, slot: 7 }, { n: 600, on: true, slot: 8 }, { n: 700, on: true, slot: 9 },
  ]);
  const cfg = ma.readConfig(store(saved));
  assert.deepEqual(periods(cfg), [10, 30, 60, 99, 120, 200, 250, 300, 400, 500]);
  assert.deepEqual(cfg.map(l => l.on), [false, true, false, false, true, true, true, true, true, true]);
  const slots = cfg.map(l => l.slot);
  assert.equal(new Set(slots).size, 10, '色位互不相同');
  assert.ok(slots.every(s => s >= 0 && s < 10));
  assert.equal(cfg.find(l => l.n === 30).slot, 2, '先到的有效色位保留');
}

// 开关与改周期不改变任何一条线的色位；改周期后重新按周期排序
{
  let cfg = ma.readConfig(store(null));
  const before = Object.fromEntries(cfg.map(l => [l.n, l.slot]));
  cfg = ma.toggle(cfg, 144);
  assert.equal(cfg.find(l => l.n === 144).on, true);
  const r = ma.setPeriod(cfg, 13, 60);
  assert.equal(r.error, null);
  assert.deepEqual(periods(r.config), [5, 20, 55, 60, 144, 250]);
  assert.equal(r.config.find(l => l.n === 60).slot, before[13], '改周期保留原色位');
  assert.equal(r.config.find(l => l.n === 60).on, true, '改周期保留开关');
  assert.equal(r.config.find(l => l.n === 144).slot, before[144]);
}

// 非法周期拒绝并说明原因，原设置不变
{
  const cfg = ma.readConfig(store(null));
  const snapshot = JSON.stringify(cfg);
  for (const [value, pattern] of [['abc', /整数/], ['7.5', /整数/], ['1', /2/], ['1000', /999/], ['20', /已有/], ['', /整数/]]) {
    const r = ma.setPeriod(cfg, 13, value);
    assert.match(r.error, pattern, value);
    assert.equal(r.config, cfg, value);
  }
  assert.equal(JSON.stringify(cfg), snapshot);
  assert.equal(ma.setPeriod(cfg, 13, ' 21 ').error, null, '两端空白可接受');
  assert.equal(ma.setPeriod(cfg, 13, '13').error, null, '改成自己不算重复');
}

// 添加：取最小空色位、选一个未用的周期、默认打开；满 10 条不再添加；删除释放色位
{
  let cfg = ma.readConfig(store(null));
  cfg = ma.add(cfg);
  assert.equal(cfg.length, 7);
  const added = cfg.find(l => [5, 13, 20, 55, 144, 250].indexOf(l.n) < 0);
  assert.equal(added.slot, 6);
  assert.equal(added.on, true);
  while (ma.canAdd(cfg)) cfg = ma.add(cfg);
  assert.equal(cfg.length, 10);
  assert.deepEqual(cfg.map(l => l.slot).sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(ma.add(cfg), cfg, '满 10 条不再添加');
  assert.equal(ma.canAdd(cfg), false);
  cfg = ma.remove(cfg, 13);
  assert.equal(cfg.length, 9);
  assert.equal(ma.canAdd(cfg), true);
  const before = periods(cfg);
  cfg = ma.add(cfg);
  assert.equal(cfg.find(l => before.indexOf(l.n) < 0).slot, 1, '复用删掉的色位');
  for (const n of periods(cfg)) cfg = ma.remove(cfg, n);
  assert.deepEqual(cfg, []);
  cfg = ma.add(cfg);
  assert.equal(cfg.length, 1, '删光后仍能添加');
  assert.equal(cfg[0].slot, 0);
}

// 保存再读回得到同一设置
{
  let saved = null;
  const cfg = ma.setPeriod(ma.toggle(ma.readConfig(store(null)), 5), 250, 233).config;
  ma.writeConfig((k, v) => { assert.equal(k, ma.STORE_KEY); saved = v; }, cfg);
  assert.deepEqual(ma.readConfig(store(saved)), cfg);
  ma.writeConfig(() => { throw new Error('quota'); }, cfg);   // 写失败不抛出
}

// 简单移动平均：前 n-1 根为 null，之后为最近 n 根收盘均值
{
  assert.deepEqual(ma.sma([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
  assert.deepEqual(ma.sma([10, 20], 3), [null, null]);
  assert.deepEqual(ma.sma([], 5), []);
}

// 逐条样式：色值只认 #rrggbb（存小写），线宽只认 1–4 的整数；非法值丢成默认，线本身保留
{
  const saved = JSON.stringify([
    { n: 5, on: true, slot: 0, color: '#FF8800', width: 3 },
    { n: 13, on: true, slot: 1, color: 'red', width: 5 },
    { n: 20, on: true, slot: 2, color: '#abc', width: 0 },
    { n: 55, on: true, slot: 3, color: 123, width: 2.5 },
    { n: 144, on: true, slot: 4, color: '#12345g', width: '2' },
    { n: 250, on: true, slot: 5, color: null, width: 4 },
  ]);
  const cfg = ma.readConfig(store(saved));
  assert.deepEqual(periods(cfg), [5, 13, 20, 55, 144, 250], '非法样式不丢线');
  const by = n => cfg.find(l => l.n === n);
  assert.equal(by(5).color, '#ff8800');
  assert.equal(by(5).width, 3);
  for (const n of [13, 20, 55, 144]) {
    assert.equal(by(n).color, undefined, 'MA' + n);
    assert.equal(by(n).width, undefined, 'MA' + n);
  }
  assert.equal(by(250).color, undefined);
  assert.equal(by(250).width, 4);
}

// 旧版保存（没有 color、width）原样读回，且不凭空长出样式字段
{
  const old = JSON.stringify([{ n: 5, on: true, slot: 0 }, { n: 21, on: false, slot: 3 }]);
  assert.deepEqual(ma.readConfig(store(old)), [{ n: 5, on: true, slot: 0 }, { n: 21, on: false, slot: 3 }]);
}

// 设置颜色、线宽：只改目标线；null 回到默认；非法值被拒绝并原样返回；改周期、开关、保存读回都带着样式
{
  let cfg = ma.readConfig(store(null));
  const c1 = ma.setColor(cfg, 13, '#AABBCC');
  assert.equal(c1.find(l => l.n === 13).color, '#aabbcc');
  assert.equal(c1.find(l => l.n === 13).slot, 1, '换色不动色位');
  assert.equal(c1.find(l => l.n === 5).color, undefined);
  assert.equal(cfg.find(l => l.n === 13).color, undefined, '不改原对象');
  for (const bad of ['red', '#abc', '#12345', '', 5, undefined]) assert.equal(ma.setColor(c1, 13, bad), c1, String(bad));
  assert.equal(ma.setColor(c1, 13, null).find(l => l.n === 13).color, undefined);
  const w1 = ma.setWidth(c1, 13, 4);
  assert.equal(w1.find(l => l.n === 13).width, 4);
  for (const bad of [0, 5, 2.5, '2', null, undefined]) assert.equal(ma.setWidth(w1, 13, bad), w1, String(bad));
  assert.equal(ma.setWidth(w1, 13, 1).find(l => l.n === 13).width, 1, '显式 1px 与默认等宽但照存');
  const moved = ma.setPeriod(ma.toggle(w1, 13), 13, 21).config.find(l => l.n === 21);
  assert.deepEqual(moved, { n: 21, on: false, slot: 1, color: '#aabbcc', width: 4 });
  let saved = null;
  ma.writeConfig((k, v) => { saved = v; }, w1);
  assert.deepEqual(ma.readConfig(store(saved)), w1);
  assert.equal(ma.DEFAULT_WIDTH, 1);
}

// 透明度：只认 0–100 整数；100 时省略字段；非法值拒绝或丢弃不丢线；随改周期与持久化保留
{
  let cfg = ma.readConfig(store(null));
  const op1 = ma.setOpacity(cfg, 5, 65);
  assert.equal(op1.find(l => l.n === 5).opacity, 65);
  assert.equal(op1.find(l => l.n === 13).opacity, undefined);
  assert.equal(ma.setOpacity(op1, 5, 100).find(l => l.n === 5).opacity, undefined, '100% 不落盘冗余字段');
  for (const bad of [-1, 101, 50.5, '60', null, undefined]) assert.equal(ma.setOpacity(op1, 5, bad), op1, String(bad));
  let saved = null;
  ma.writeConfig((k, v) => { saved = v; }, op1);
  assert.deepEqual(ma.readConfig(store(saved)), op1);
  const badSaved = JSON.stringify([
    { n: 5, on: true, slot: 0, opacity: 40 },
    { n: 13, on: true, slot: 1, opacity: 100 },
    { n: 20, on: true, slot: 2, opacity: 120 },
    { n: 55, on: false, slot: 3, opacity: 'bad' },
  ]);
  const clean = ma.readConfig(store(badSaved));
  assert.equal(clean.find(l => l.n === 5).opacity, 40);
  assert.equal(clean.find(l => l.n === 13).opacity, undefined);
  assert.equal(clean.find(l => l.n === 20).opacity, undefined);
  assert.equal(clean.find(l => l.n === 55).opacity, undefined);
}

// 恢复默认：颜色、线宽、透明度一并清掉
{
  const styled = ma.setOpacity(ma.setWidth(ma.setColor(ma.readConfig(store(null)), 5, '#ff0000'), 5, 3), 5, 50);
  const cfg = ma.defaults();
  assert.deepEqual(cfg, ma.readConfig(store(null)));
  assert.ok(styled.find(l => l.n === 5).color && styled.find(l => l.n === 5).opacity === 50 &&
    cfg.every(l => l.color === undefined && l.width === undefined && l.opacity === undefined));
}

console.log('ma settings checks passed');
