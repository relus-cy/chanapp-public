import { test, expect, openChart, probedAppSource } from './support';

async function chartAction(browser, action, query: RegExp) {
  const response = browser.waitForResponse(query);
  await action();
  const result = await response;
  expect(result.status).toBe(200);
  const body = await result.json();
  await expect(browser.locator('#center')).toHaveAttribute('aria-busy', 'false');
  await expect(browser.locator('#chartError')).toBeHidden();
  return body;
}

test('day and night themes survive reload and retain a rendered chart', async ({ app, browser, screen }) => {
  await openChart({ app, browser });
  await expect(browser.locator('html')).toHaveAttribute('data-theme', 'light');
  await screen.getByRole('button', '切换日间/夜间主题').tap();
  await expect(browser.locator('html')).toHaveAttribute('data-theme', 'dark');
  await browser.reload();
  await expect(browser.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(browser.locator('#subNote')).toContainText('DIF');
  await screen.getByRole('button', '切换日间/夜间主题').tap();
  await browser.reload();
  await expect(browser.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(browser.locator('#chart canvas').first()).toBeVisible();
});

test('all six default moving-average controls toggle independently and survive period changes', async ({ app, browser, screen }) => {
  await openChart({ app, browser });
  for (const [period, selected] of [[5, true], [13, true], [20, true], [55, false], [144, false], [250, false]] as const) {
    const button = screen.getByRole('button', `MA${period}`);
    await expect.poll(async () => (await button.getAttribute('class') || '').split(' ').includes('active')).toBe(selected);
    await button.tap();
    await expect.poll(async () => (await button.getAttribute('class') || '').split(' ').includes('active')).toBe(!selected);
  }
  await chartAction(browser, () => screen.getByRole('button', '60分').tap(), /\/api\/chart\?.*freq=m60&/);
  for (const period of [5, 13, 20]) await expect(browser).toHaveClass(screen.getByRole('button', `MA${period}`), /^$/);
  for (const period of [55, 144, 250]) await expect(browser).toHaveClass(screen.getByRole('button', `MA${period}`), /active/);
});

test('a moving-average line takes its own color and width, keeps them across reload and period change', async ({ app, browser, screen }) => {
  const probe = `window.__maLines = function () { var o = {}; Object.keys(maSeries).forEach(function (n) {
    var q = maSeries[n].options(); o[n] = { color: q.color, width: q.lineWidth }; }); return o; };`;
  const source = await probedAppSource(probe);
  await browser.route(/\/app\.js(\?|$)/, route => route.fulfill({ body: source, contentType: 'application/javascript' }));
  await openChart({ app, browser });
  const lines = () => browser.evaluate(() => window.__maLines());
  const slot2 = await browser.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ma-2').trim());
  await expect.poll(lines).toEqual({
    5: { color: await browser.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ma-1').trim()), width: 1 },
    13: { color: slot2, width: 1 },
    20: { color: await browser.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ma-3').trim()), width: 1 },
  });
  await browser.locator('#maSetBtn').click();
  await browser.locator('#maRows .ma-row[data-ma="13"] .ma-sw').click();
  await browser.locator('#maRows .ma-picker .ma-hex').fill('#00AA55');
  await browser.locator('#maRows .ma-picker .ma-hex').press('Enter');
  await browser.locator('#maRows .ma-row[data-ma="13"] .ma-w').selectOption('4px');
  await expect.poll(async () => (await lines())[13]).toEqual({ color: '#00aa55', width: 4 });
  expect((await lines())[5].width).toBe(1);
  await browser.reload();
  await expect(browser.locator('#maSeg button[data-ma="13"]')).toBeVisible();
  await expect.poll(async () => (await lines())[13]).toEqual({ color: '#00aa55', width: 4 });
  await chartAction(browser, () => screen.getByRole('button', '60分').tap(), /\/api\/chart\?.*freq=m60&/);
  await expect.poll(async () => (await lines())[13]).toEqual({ color: '#00aa55', width: 4 });
});

test('four subchart indicators show the pinned sample values and remain selected across periods', async ({ app, browser, screen }) => {
  await openChart({ app, browser });
  await chartAction(browser, () => screen.getByRole('button', '不复权').tap(), /\/api\/chart\?.*adjust=raw&/);
  // Literal oracle for the bundled 2026-09-24 raw daily sample; no app calculation is reused.
  const readouts = [
    ['MACD', 'MACD · DIF -1.167 · DEA -9.208 · MACD 16.083 · hist=2×(DIF−DEA)'],
    ['KDJ', 'KDJ(9,3,3) · K 53.47 · D 62.08 · J 36.24 · 显示用'],
    ['RSI', 'RSI(14) · RSI 48.27 · 显示用'],
    ['BOLL', 'BOLL(20,2) · MID 884.96 · UP 960.85 · LOW 809.06 · C 895.86 · 显示用'],
  ];
  for (const [name, text] of readouts) {
    await browser.locator('#subSegBtn').tap();
    await browser.locator('#subSegPop').getByRole('button', name).tap();
    // Closing the menu can put the pointer over a historical candle; leave the chart
    // before checking the latest bar's readout.
    await screen.getByRole('button', '切换日间/夜间主题').hover();
    await expect(browser.locator('#subNote')).toHaveText(text);
    await expect(browser.locator('#subSegBtn')).toHaveAttribute('aria-expanded', 'false');
  }
  await chartAction(browser, () => screen.getByRole('button', '60分').tap(), /\/api\/chart\?.*freq=m60&/);
  await expect(browser.locator('#subNote')).toContainText('BOLL(20,2)');
  await chartAction(browser, () => screen.getByRole('button', '日线').tap(), /\/api\/chart\?.*freq=day&/);
  await expect(browser.locator('#subNote')).toHaveText(readouts[3][1]);
});

test('stroke rules and signal scope reach the real analysis and survive reload', async ({ app, browser, screen }) => {
  await openChart({ app, browser });
  await screen.getByRole('button', '缠论').tap();
  const relaxed = await chartAction(browser, () => screen.getByRole('button', '宽松').tap(), /\/api\/chart\?.*rule_profile=relaxed&/);
  expect(relaxed.rule_profile).toBe('relaxed');
  expect(relaxed.signal_scope).toBe('expanded');
  const standard = await chartAction(browser, () => screen.getByRole('button', '标准').tap(), /\/api\/chart\?.*signal_scope=standard/);
  expect(standard.rule_profile).toBe('relaxed');
  expect(standard.signal_scope).toBe('standard');
  await expect(browser.locator('#ruleSummary')).toHaveText('宽松成笔 · 标准提示');
  await browser.keyboard.press('Escape');
  await expect(screen.getByRole('button', '缠论')).toBeFocused();
  await chartAction(browser, () => browser.reload(), /\/api\/chart\?.*rule_profile=relaxed&signal_scope=standard/);
  await expect(browser.locator('#ruleSummary')).toHaveText('宽松成笔 · 标准提示');
  await screen.getByRole('button', '缠论').tap();
  const strict = await chartAction(browser, () => screen.getByRole('button', '严格').tap(), /\/api\/chart\?.*rule_profile=strict&/);
  expect(strict.rule_profile).toBe('strict');
  const expanded = await chartAction(browser, () => screen.getByRole('button', '扩展').tap(), /\/api\/chart\?.*signal_scope=expanded/);
  expect(expanded.signal_scope).toBe('expanded');
  await expect(browser.locator('#ruleSummary')).toHaveText('严格成笔 · 扩展提示');
});

test('structure layer toggle hides only the drawn analysis and survives reload', async ({ app, browser, screen }) => {
  const probe = `window.__structure = function () {
    var ma = Object.keys(maSeries).map(function (n) { return maSeries[n]; });
    var lines = charts.main.panes()[0].getSeries().filter(function (s) {
      return s.seriesType() === 'Line' && ma.indexOf(s) < 0 && s.options().visible && s.data().length > 0; });
    return { lines: lines.length, markers: charts.markers.shown().length };
  };`;
  const source = await probedAppSource(probe);
  await browser.route(/\/app\.js(\?|$)/, route => route.fulfill({ body: source, contentType: 'application/javascript' }));
  // The 60-minute sample has a zhongshu inside the initial visible window; the daily one does not.
  await openChart({ app, browser }, '/?code=sz300308&freq=m60');
  const cards = await browser.locator('#cardsCount').textContent();
  // The zhongshu overlay is the chart's own canvas child; count painted pixels in it.
  const zsInk = () => browser.evaluate(() => {
    const canvas = document.querySelector('#chart > canvas') as HTMLCanvasElement;
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let painted = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) painted++;
    return painted;
  });
  // Lines on the main pane other than candles and moving averages are structure (strokes, segments,
  // forming parts, channels); with the layer hidden none may stay visible, nor may any signal marker.
  const structureShown = () => browser.evaluate(() => window.__structure());
  await expect.poll(zsInk).toBeGreaterThan(0);
  const shown = await structureShown();
  expect(shown.lines).toBeGreaterThan(1);
  expect(shown.markers).toBeGreaterThan(0);
  await screen.getByRole('button', '缠论').tap();
  await screen.getByRole('button', '隐藏').tap();
  await expect.poll(zsInk).toBe(0);
  await expect.poll(structureShown).toEqual({ lines: 0, markers: 0 });
  await expect(browser.locator('#ruleSummary')).toHaveText('严格成笔 · 扩展提示 · 结构层隐藏');
  await expect(browser.locator('#cardsCount')).toHaveText(cards);
  await chartAction(browser, () => browser.reload(), /\/api\/chart\?/);
  await expect(browser.locator('#ruleSummary')).toHaveText('严格成笔 · 扩展提示 · 结构层隐藏');
  await expect.poll(zsInk).toBe(0);
  await expect.poll(structureShown).toEqual({ lines: 0, markers: 0 });
  await screen.getByRole('button', '缠论').tap();
  await screen.getByRole('button', '显示').tap();
  await expect.poll(zsInk).toBeGreaterThan(0);
  await expect.poll(structureShown).toEqual(shown);
  await expect(browser.locator('#ruleSummary')).toHaveText('严格成笔 · 扩展提示');
});

test('adjustment is persistent while an index forces raw without replacing the stock preference', async ({ app, browser, screen }) => {
  await openChart({ app, browser });
  const raw = await chartAction(browser, () => screen.getByRole('button', '不复权').tap(), /\/api\/chart\?.*adjust=raw&/);
  expect(raw.meta.fqf).toBe('不复权');
  await chartAction(browser, () => browser.reload(), /\/api\/chart\?.*adjust=raw&/);
  await expect(browser).toHaveClass(screen.getByRole('button', '不复权'), /active/);
  const adjusted = await chartAction(browser, () => screen.getByRole('button', '前复权').tap(), /\/api\/chart\?.*adjust=qfq&/);
  expect(adjusted.meta.fqf).toBe('前复权');
  expect(adjusted.kline[0].close).toBeLessThan(raw.kline[0].close);
  await openChart({ app, browser }, '/?code=sh000001&freq=day');
  await expect(screen.getByRole('button', '前复权')).toBeDisabled();
  await expect(screen.getByRole('button', '不复权')).toBeDisabled();
  await expect(browser).toHaveClass(screen.getByRole('button', '不复权'), /active/);
  await expect(browser.locator('#adjustTabs')).toHaveAttribute('title', '指数恒为不复权');
  await openChart({ app, browser });
  await expect(screen.getByRole('button', '前复权')).toBeEnabled();
  await expect(browser).toHaveClass(screen.getByRole('button', '前复权'), /active/);
});

test('evidence and resonance details return focus and close on a period change', async ({ app, browser, screen }) => {
  await openChart({ app, browser });
  await expect(browser.locator('#cardsCount')).toHaveText('1/5');
  await expect(screen.getByRole('button', '较新信号')).toBeDisabled();
  await screen.getByRole('button', '较早信号').tap();
  await expect(browser.locator('#cardsCount')).toHaveText('2/5');
  await browser.locator('#cards .card').focus();
  await browser.keyboard.press('ArrowLeft');
  await expect(browser.locator('#cardsCount')).toHaveText('1/5');
  await expect(browser.locator('#cards .card')).toBeFocused();
  await browser.keyboard.press('Enter');
  const evidence = screen.getByRole('button', '查看依据与识别时间›');
  await evidence.tap();
  await expect(browser.locator('#aiPop')).toHaveAttribute('aria-hidden', 'false');
  await expect(browser.locator('#aiPopBody')).toContainText('信号依据卡');
  await expect(browser.locator('#aiPopBody')).toContainText('793.03');
  await expect(browser.locator('#aiPopBody')).toContainText('07-30');
  await expect(screen.getByRole('button', '← 返回资料与研究')).toBeFocused();
  await browser.keyboard.press('Escape');
  await expect(evidence).toBeFocused();
  await expect(browser.locator('#aiPop')).toHaveAttribute('aria-hidden', 'true');
  const signal = screen.getByRole('button', '30分信号详情');
  await signal.tap();
  await expect(browser.locator('#aiPopBody')).toContainText('30分信号');
  await expect(browser.locator('#aiPopBody')).toContainText('895.86');
  await expect(browser.locator('#aiPopBody')).toContainText('09-24 15:00');
  await screen.getByRole('button', '← 返回资料与研究').tap();
  await expect(signal).toBeFocused();
  await signal.tap();
  await chartAction(browser, () => screen.getByRole('button', '60分').tap(), /\/api\/chart\?.*freq=m60&/);
  await expect(browser.locator('#aiPop')).toHaveAttribute('aria-hidden', 'true');
  await expect(browser.locator('#cardsDock')).not.toHaveAttribute('inert');
});

test('donchian toggle shows the pinned sample channel and rule-state card, ignores the structure layer, keeps its choice across reload and explains raw', async ({ app, browser, screen }) => {
  const probe = `window.__dc = function () {
    return [charts.dcEntry, charts.dcExit, charts.dcStop].filter(function (s) {
      return s.options().visible && s.data().length > 0; }).length;
  };
  window.__dcColors = function () {
    var css = getComputedStyle(document.documentElement);
    return {
      entry: charts.dcEntry.options().color,
      exit: charts.dcExit.options().color,
      stop: charts.dcStop.options().color,
      tokenLine: css.getPropertyValue('--dc-line').trim(),
      tokenAccent: css.getPropertyValue('--dc').trim(),
      tokenStop: css.getPropertyValue('--dc-stop').trim(),
    };
  };
  window.__dcStop = function () { return charts.dcOverlay._data && charts.dcOverlay._data.stop; };
  window.__dcStopAt = function (t) {
    var p = charts.dcStop.data().filter(function (d) { return d.time === t; })[0];
    return p ? { value: p.value, shown: p.color !== 'transparent' } : null;
  };
  // Pixels on the main pane at the stop price, halfway between bars t1 and t2 (where no candle is), that are the
  // stop colour blended over the chart background at one consistent ratio (the 1px line is antialiased).
  window.__dcStopInk = function (t1, t2, price) {
    var ts = charts.main.timeScale(), x = (ts.timeToCoordinate(t1) + ts.timeToCoordinate(t2)) / 2;
    var y = charts.candleSeries.priceToCoordinate(price), dpr = window.devicePixelRatio || 1;
    var rgb = function (hex) { return [1, 3, 5].map(function (k) { return parseInt(hex.substr(k, 2), 16); }); };
    var want = rgb(charts.dcStop.options().color), bg = rgb(charts.main.options().layout.background.color);
    var hits = 0;
    document.querySelectorAll('#chart canvas').forEach(function (c) {
      var ctx = c.getContext('2d'); if (!ctx || c.width < 200) return;
      var d = ctx.getImageData(Math.round(x * dpr) - 1, Math.round(y * dpr) - 4, 3, 9).data;
      for (var i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 250) continue;
        var a = [0, 1, 2].map(function (k) { return (bg[k] - d[i + k]) / (bg[k] - want[k]); });
        if (Math.min.apply(null, a) > 0.2 && Math.max.apply(null, a) - Math.min.apply(null, a) < 0.1) hits++;
      }
    });
    return hits;
  };
  window.__dcShow = function (t) { locateBar(t); };   // the evidence-card path that centres a bar
  window.__dcX = function (t) { return charts.main.timeScale().timeToCoordinate(t); };`;
  const source = await probedAppSource(probe);
  await browser.route(/\/app\.js(\?|$)/, route => route.fulfill({ body: source, contentType: 'application/javascript' }));
  await openChart({ app, browser });
  // The chart's own canvas children are overlays: the zhongshu one first, the Donchian one second.
  const dcInk = () => browser.evaluate(() => {
    const canvas = document.querySelectorAll('#chart > canvas')[1] as HTMLCanvasElement;
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let painted = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) painted++;
    return painted;
  });
  const dcLines = () => browser.evaluate(() => window.__dc());
  await expect(browser.locator('#dcSegCur')).toHaveText('唐奇安');
  await expect(browser.locator('#dcSegState')).toHaveText('');
  await expect(browser.locator('#ohlc .dc-legend')).toHaveCount(0);
  await expect(browser.locator('#dcSec')).toBeHidden();
  expect(await dcLines()).toBe(0);
  await expect.poll(dcInk).toBe(0);
  await browser.locator('#dcSegBtn').tap();
  await browser.locator('#dcSegPop [data-dc="20/10"]').tap();
  // The menu stays open for the mode choice; Esc closes it without touching the drawing tools.
  await expect(browser.locator('#dcSegPop')).toBeVisible();
  await browser.keyboard.press('Escape');
  await expect(browser.locator('#dcSegBtn')).toHaveAttribute('aria-expanded', 'false');
  await screen.getByRole('button', '切换日间/夜间主题').hover();
  // Literal oracle for the bundled 2026-09-24 qfq daily sample, computed outside the app:
  // previous-20 high, previous-10 low, Wilder ATR(20), 1% / (2N / close); the close-mode rule is flat.
  await expect(browser.locator('#ohlc .dc-legend')).toHaveText('DC20/10 入974.99 出858.00 N53.19');
  // The rule state lives in the rail card: flat, watching the next bar's entry line 974.99, 8.8% above the 895.86 close.
  await expect(browser.locator('#dcSecTitle')).toHaveText('唐奇安 20/10 · 收盘确认');
  await expect(browser.locator('#dcState')).toHaveText('规则空仓');
  await expect(browser.locator('#dcWatchK')).toHaveText('收盘高于此价入场');
  await expect(browser.locator('#dcWatchV')).toHaveText('974.99');
  await expect(browser.locator('#dcWatchD')).toHaveText('距收盘 +8.8%');
  await expect(browser.locator('#dcGrid .kv .v')).toHaveText(['8.4%', '53.19']);
  // Entry and exit lines, plus the stop lines of the closed close-mode trades; no stop dash past the last bar
  // while flat. The next-bar dashes and markers are on the overlay.
  expect(await dcLines()).toBe(3);
  const colors = await browser.evaluate(() => window.__dcColors());
  expect(colors.entry).toBe(colors.tokenLine);
  expect(colors.exit).toBe(colors.tokenLine);
  expect(colors.entry).not.toBe(colors.tokenAccent);
  expect(colors.stop).toBe(colors.tokenStop);
  expect(await browser.evaluate(() => window.__dcStop())).toBeNull();
  await expect.poll(dcInk).toBeGreaterThan(0);
  // A closed trade keeps its own stop line: bought on the 2026-01-30 close 648.2329 with Wilder N(20) 32.5101
  // (computed outside the app), stop 648.2329 − 2 × 32.5101 = 583.2127, drawn from the entry bar to the exit bar
  // 2026-02-04 (close 559.34 below the stop, which is above that bar's 10-bar low) and cut off on both sides.
  // The chart library colours a segment by its starting point, so "shown" is the segment leaving that bar.
  const stopAt = (t: string) => browser.evaluate((d) => window.__dcStopAt(d), t);
  expect((await stopAt('2026-01-29')).shown).toBe(false);
  for (const t of ['2026-01-30', '2026-02-03']) {
    expect((await stopAt(t)).shown).toBe(true);
    expect((await stopAt(t)).value).toBeCloseTo(583.2127, 3);
  }
  expect((await stopAt('2026-02-04')).shown).toBe(false);
  expect((await stopAt('2026-02-05')).shown).toBe(false);
  await browser.evaluate(() => window.__dcShow('2026-02-04'));
  await expect.poll(() => browser.evaluate(() => window.__dcX('2026-02-04'))).toBeGreaterThan(100);
  // On screen: the stop is painted between the entry and exit bars and not after the exit bar.
  const ink = (a: string, b: string) => browser.evaluate(([x, y]) => window.__dcStopInk(x, y, 583.2127), [a, b]);
  await expect.poll(() => ink('2026-02-03', '2026-02-04')).toBeGreaterThan(0);
  expect(await ink('2026-02-04', '2026-02-05')).toBe(0);
  expect(await ink('2026-01-29', '2026-01-30')).toBe(0);
  // Hovering the exit bar shows that trade's stop and says the close broke the stop, not the exit line.
  const exitX = await browser.evaluate(() => window.__dcX('2026-02-04'));
  const chartBox = await browser.evaluate(() => {
    const r = document.querySelector('#chart').getBoundingClientRect();
    return { x: r.left, y: r.top, h: r.height };
  });
  await browser.mouse.move(chartBox.x + exitX, chartBox.y + chartBox.h * 0.4);
  await expect(browser.locator('#ohlc .dc-legend')).toContainText('止损583.21');
  await expect(browser.locator('#ohlc .dc-legend')).toContainText('收盘跌破止损 583.21');
  await screen.getByRole('button', '切换日间/夜间主题').hover();
  await screen.getByRole('button', '缠论').tap();
  await screen.getByRole('button', '隐藏').tap();
  await expect(browser.locator('#ruleSummary')).toContainText('结构层隐藏');
  expect(await dcLines()).toBe(3);
  await expect.poll(dcInk).toBeGreaterThan(0);
  await screen.getByRole('button', '显示').tap();
  await browser.keyboard.press('Escape');
  // Keyboard: arrows move the choice within a radio group; tabbing out of the menu closes it.
  await browser.locator('#dcSegBtn').tap();
  await browser.locator('#dcSegPop [data-dcmode="close"]').tap();
  await browser.keyboard.press('ArrowDown');
  await expect(browser.locator('#dcSegPop [data-dcmode="touch"]')).toHaveAttribute('aria-checked', 'true');
  await browser.keyboard.press('Tab');
  await expect(browser.locator('#dcSegBtn')).toHaveAttribute('aria-expanded', 'false');
  // The button stays a plain "唐奇安" like its toolbar neighbours; the choice is announced through hidden text.
  await expect(browser.locator('#dcSegCur')).toHaveText('唐奇安');
  await expect(browser.locator('#dcSegState')).toHaveText('（已打开 20/10 · 盘中触价）');
  // The touch-mode rule holds since 2026-09-21 (entry 949.73, stop = 949.73 − 2 × previous N): the stop line
  // is drawn and also continued one slot right of the last bar on the overlay. The card now watches the
  // effective exit max(next 10-bar low 858.00, stop), 4.2% below the close.
  await expect(browser.locator('#dcSecTitle')).toHaveText('唐奇安 20/10 · 盘中触价');
  await expect(browser.locator('#dcState')).toHaveText('规则持有');
  await expect(browser.locator('#dcWatchK')).toHaveText('盘中低于此价离场');
  await expect(browser.locator('#dcWatchV')).toHaveText('858.00');
  await expect(browser.locator('#dcWatchD')).toHaveText('距收盘 -4.2%');
  await expect(browser.locator('#dcGrid .kv .v')).toHaveText(['949.73', '835.94', '53.19']);
  expect(await dcLines()).toBe(3);
  expect(await browser.evaluate(() => window.__dcStop())).toBe(835.9386);
  await chartAction(browser, () => browser.reload(), /\/api\/chart\?.*freq=day&/);
  await expect(browser.locator('#dcSegState')).toHaveText('（已打开 20/10 · 盘中触价）');
  await expect(browser.locator('#dcSegPop [data-dcmode="touch"]')).toHaveAttribute('aria-checked', 'true');
  await chartAction(browser, () => screen.getByRole('button', '不复权').tap(), /\/api\/chart\?.*adjust=raw&/);
  await screen.getByRole('button', '切换日间/夜间主题').hover();
  await expect(browser.locator('#ohlc .dc-legend')).toHaveText('唐奇安仅前复权下显示');
  await expect(browser.locator('#dcSegCur')).toHaveText('唐奇安 · 仅前复权');
  await expect(browser.locator('#dcSec')).toBeHidden();
  expect(await dcLines()).toBe(0);
  await expect.poll(dcInk).toBe(0);
});

test('right rail collapses into the icon strip, switches tabs, persists across reload, and keeps quote in header', async ({ app, browser }) => {
  await openChart({ app, browser }, '/?code=sz300308&freq=day');
  await expect(browser.locator('header #quoteSec')).toBeVisible();
  await expect(browser.locator('#railStrip')).toBeVisible();
  await expect(browser.locator('#rail')).toBeVisible();
  const chartWideBefore = await browser.evaluate(() => document.getElementById('chart').getBoundingClientRect().width);

  // Switch to AI tab via the icon strip: F10 hides, AI panel stays visible.
  await browser.locator('#railStrip [data-rail-strip="ai"]').tap();
  await expect(browser.locator('#rail')).toHaveAttribute('data-tab', 'ai');
  await expect(browser.locator('#f10Sec')).toBeHidden();
  await expect(browser.locator('#aiSec')).toBeVisible();

  // Clicking the active icon collapses the rail and gives its width back to the chart; header quote stays visible.
  await browser.locator('#railStrip [data-rail-strip="ai"]').tap();
  await expect(browser.locator('#rail')).toBeHidden();
  await expect(browser.locator('header #quoteSec')).toBeVisible();
  await expect.poll(() => browser.evaluate(() => document.getElementById('chart').getBoundingClientRect().width))
    .toBeGreaterThan(chartWideBefore + 200);

  // Collapsed state survives reload; clicking another icon re-opens to that tab.
  await chartAction(browser, () => browser.reload(), /\/api\/chart\?.*freq=day&/);
  await expect(browser.locator('#rail')).toBeHidden();
  await browser.locator('#railStrip [data-rail-strip="info"]').tap();
  await expect(browser.locator('#rail')).toBeVisible();
  await expect(browser.locator('#rail')).toHaveAttribute('data-tab', 'info');
  await expect(browser.locator('#f10Sec')).toBeVisible();
});
