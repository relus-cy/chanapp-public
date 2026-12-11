// Real API acceptance. One command: bash chanapp/scripts/test_browser.sh (starts
// tests/support/demo_offline_server.py on a free port, runs this file, cleans up).
// No business API is intercepted or mocked; app.js only gains a read-only chart probe.
// Run separately from the fixture UI regression.
async page => {
  await page.unrouteAll({behavior: 'wait'});
  await page.setViewportSize({width: 1440, height: 900});
  const origin = await page.evaluate(() => location.origin);
  // Read-only probe into the real closures: visible time ranges and bar count, no state writes.
  await page.route('**/app.js', async route => {
    const response = await route.fetch();
    const source = await response.text();
    if (!/\}\)\(\);\s*$/.test(source)) throw new Error('app entry point changed');
    const probe = 'window.__chartProbe = function () { if (!charts) return null; var m = charts.main.timeScale(), s = charts.macdChart.timeScale();' +
      ' return {bars: klineData.length, main: m.getVisibleRange(), sub: s.getVisibleRange(),' +
      ' mainLogical: m.getVisibleLogicalRange(), subLogical: s.getVisibleLogicalRange(), mainWidth: m.width(), subWidth: s.width(),' +
      ' mainHorz: charts.main.options().crosshair.horzLine.visible, subHorz: charts.macdChart.options().crosshair.horzLine.visible}; };' +
      // Counts crosshair events on both charts (an extra listener, no state writes): a resting pointer must go quiet.
      ' window.__watchCross = function () { window.__crossEvents = 0; var n = function () { window.__crossEvents++; };' +
      ' charts.main.subscribeCrosshairMove(n); charts.macdChart.subscribeCrosshairMove(n); };' +
      // Drawn moving-average series as the chart holds them: period -> color, pixel width, point count.
      ' window.__maLines = function () { var o = {}; Object.keys(maSeries).forEach(function (n) { var q = maSeries[n].options();' +
      ' o[n] = {color: q.color, width: q.lineWidth, points: maSeries[n].data().length}; }); return o; };';
    await route.fulfill({response, body: source.replace(/\}\)\(\);\s*$/, probe + '})();')});
  });
  const probe = () => page.evaluate(() => window.__chartProbe && window.__chartProbe());
  // Install before navigation so the application's own intervals use this clock.
  await page.clock.install();
  const requests = [], failures = [], charts = [];
  const observe = request => requests.push(request.url());
  page.on('request', observe);
  const missing = [];
  const notFound = response => { if (response.status() === 404) missing.push(response.url()); };
  page.on('response', notFound);
  const check = (ok, message) => { if (!ok) failures.push(message); };
  const waitChart = async (action, expected = "") => {
    const response = page.waitForResponse(r => r.url().includes('/api/chart?') && !r.url().includes('before=') && r.url().includes(expected));
    await action();
    const r = await response;
    const body = await r.json();
    charts.push({url: r.url(), status: r.status(), bars: (body.kline || []).length});
    check(r.ok() && body.kline.length > 0, 'sample chart must contain bars: ' + r.status());
    if (r.status() === 502) {
      await page.locator('#chartError').waitFor({state:'visible'});
      check((await page.locator('#chartError').innerText()).trim().length > 0, 'missing sample must explain failure');
    }
    await page.waitForFunction(() => !document.getElementById('status').textContent.includes('加载中'));
  };
  await page.goto(origin + '/?code=sz300308&freq=day');
  await page.locator('#f10Sec').waitFor({state:'visible'});
  check(await page.locator('#periodDialog').isHidden(), 'fresh demo must not open period dialog');
  check(await page.locator('#freqTabs button').count() === 6, 'fresh demo must preset all six periods (A share has 15 min and 120 min)');
  await page.waitForFunction(() => document.getElementById('status').textContent.includes('历史'));
  await page.waitForFunction(() => document.body.innerText.includes('历史样本仅 243 根'));
  check((await page.locator('body').innerText()).includes('243'), 'short day history must disclose 243 bars');
  check((await page.locator('#f10Sec').innerText()).includes('样本未提供基本资料'), 'F10 must explain missing sample');
  // The quote table arrives embedded in the chart response; wait for the card before reading.
  await page.locator('#quoteSec').filter({hasText: '历史'}).waitFor({timeout: 5000}).catch(() => {});
  check((await page.locator('#quoteSec').innerText()).includes('历史'), 'quote must be marked historical');
  for (const freq of ['week', 'm30', 'm15', 'm120', 'm60', 'day']) {
    await waitChart(() => page.locator('#freqTabs [data-freq="' + freq + '"]').click(), 'freq=' + freq + '&');
  }
  // 120 min is derived from the sample m15 facts: two bars per A-share session day (11:30, 15:00), no resonance entry.
  const m120 = await page.evaluate(async () => (await fetch('/api/chart?code=sz300308&freq=m120&adjust=qfq')).json());
  const m120Day = m120.kline.at(-1).time.slice(0, 10);
  check(JSON.stringify(m120.kline.filter(b => b.time.startsWith(m120Day)).map(b => b.time.slice(11))) === '["11:30","15:00"]',
    'm120 sample day must be 11:30 and 15:00 bars: ' + m120.kline.slice(-3).map(b => b.time));
  check(!m120.resonance.some(r => r.freq === 'm120'), 'm120 must stay out of the resonance summary');
  check(await page.locator('#freqTabs [data-freq="m120"]').count() === 1, 'period tabs must offer 120 min');
  // The top progress line belongs to the finished request: hidden again, busy state cleared.
  const progressIdle = await page.waitForFunction(() => {
    const bar = document.getElementById('loadBar');
    return !!bar && bar.getAttribute('role') === 'progressbar' && !bar.classList.contains('on') &&
      getComputedStyle(bar).opacity === '0' && document.getElementById('center').getAttribute('aria-busy') === 'false';
  }, null, {timeout: 3000}).then(() => true, () => false);
  check(progressIdle, 'after a period switch the progress line must be hidden and #center aria-busy="false"');
  // Header toolbar: segmented controls and buttons share one control height.
  const headerHeights = await page.evaluate(() => [...document.querySelectorAll('header > *')]
    .filter(e => e.id !== 'status' && e.id !== 'loadBar' && getComputedStyle(e).display !== 'none')
    .map(e => e.id + ' ' + getComputedStyle(e).height));
  check(headerHeights.length >= 5 && headerHeights.every(h => h.endsWith(' 28px')), 'header controls must all be 28px high: ' + headerHeights.join(', '));
  // Crosshair on the main chart drives the subchart readout; leaving restores the latest values.
  {
    const note = () => page.locator('#subNote').innerText();
    const latest = await note();
    const box = await page.locator('#chart').boundingBox();
    await page.evaluate(() => window.__watchCross());
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(300);
    const settled = await page.evaluate(() => window.__crossEvents);
    await page.waitForTimeout(500);
    const resting = await page.evaluate(() => window.__crossEvents) - settled;
    check(resting === 0, 'a resting pointer must not keep the two charts re-setting each other: ' + resting + ' crosshair events in 500ms');
    const hovered = await note();
    const owner = await probe();
    check(owner.mainHorz === true && owner.subHorz === false, 'hovering main: only the main chart keeps its horizontal line: ' + JSON.stringify({main: owner.mainHorz, sub: owner.subHorz}));
    check(hovered !== latest && /\d\.\d{3}/.test(hovered), 'hovering the main chart must show that bar\'s MACD readout: ' + JSON.stringify({latest, hovered}));
    const head = await page.locator('header').boundingBox();
    await page.mouse.move(head.x + head.width / 2, head.y + head.height / 2);
    await page.waitForTimeout(150);
    check(await note() === latest, 'leaving the chart must restore the latest readout: ' + JSON.stringify({latest, now: await note()}));
  }
  // History paging: drag the main chart right like a user until older bars are prepended;
  // the subchart must then show exactly the same time span as the main chart.
  await waitChart(() => page.locator('#freqTabs [data-freq="m60"]').click(), 'freq=m60&');
  {
    const box = await page.locator('#chart').boundingBox();
    const first = await probe();
    for (let i = 0; i < 12 && (await probe()).bars === first.bars; i++) {
      await page.mouse.move(box.x + 60, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 80, box.y + box.height / 2, {steps: 12});
      await page.mouse.up();
      await page.waitForTimeout(400);
    }
    await page.waitForFunction(() => !document.getElementById('status').textContent.includes('加载历史'));
    await page.waitForTimeout(300);
    const paged = await probe();
    check(paged.bars > first.bars, 'm60 drag must prepend history: ' + first.bars + ' -> ' + paged.bars);
    check(JSON.stringify(paged.main) === JSON.stringify(paged.sub),
      'after paging subchart must show the main chart time span: ' + JSON.stringify({main: paged.main, sub: paged.sub}));
  }
  await waitChart(() => page.locator('#freqTabs [data-freq="day"]').click(), 'freq=day&');
  await waitChart(() => page.locator('#adjustTabs [data-adjust="raw"]').click());
  await waitChart(() => page.locator('#adjustTabs [data-adjust="qfq"]').click());
  await page.locator('#rulesBtn').click();
  await waitChart(() => page.locator('#ruleProfile button:not(.active)').click());
  await page.keyboard.press('Escape');
  await waitChart(() => page.locator('#refetchBtn').click());
  await page.locator('#aiRefresh').click();
  await page.locator('#aiPanel').filter({hasText:'demo 模式不调用 AI'}).waitFor();
  await page.evaluate(() => localStorage.setItem('chanapp-sidebar', 'pinned'));
  await page.reload();
  if (await page.locator('body.sb-rail').count()) await page.locator('#sidebarPin').click();
  const chartReady = () => page.waitForFunction(() => {
    const p = window.__chartProbe && window.__chartProbe();
    return p && p.bars > 0 && document.querySelectorAll('.res-chip').length > 0;
  });
  const isPinned = () => page.waitForFunction(() => !document.body.classList.contains('sb-rail') &&
    !document.body.classList.contains('sb-open'), null, {timeout: 3000}).then(() => true, () => false);
  const sidebarOverlap = () => page.evaluate(() => {
    const s = document.getElementById('sidebar'), a = s.getBoundingClientRect();
    const b = document.getElementById('chart').getBoundingClientRect();
    const w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return getComputedStyle(s).visibility !== 'hidden' && w > 0 && h > 0 ? Math.round(w) + 'x' + Math.round(h) : '';
  });
  // Narrow windows: a pin saved on a wide screen must neither open the drawer over the chart nor be overwritten.
  for (const size of [{width: 820, height: 900}, {width: 390, height: 844}]) {
    await page.setViewportSize(size);
    await page.reload();
    await chartReady();
    await page.waitForTimeout(600);  // drawer slide and visibility transition
    const overlap = await sidebarOverlap();
    check(overlap === '', size.width + 'px: saved pinned sidebar must not cover the chart, overlap ' + overlap);
    check(await page.evaluate(() => localStorage.getItem('chanapp-sidebar')) === 'pinned',
      size.width + 'px: the wide-screen pin preference must be kept');
    if (size.width === 390) {
      // Phones: the resonance row scrolls sideways and every chip keeps its full text (time included).
      const row = await page.evaluate(() => {
        const r = document.getElementById('resonance'), cut = [];
        for (const chip of r.querySelectorAll('.res-chip')) {
          const c = chip.getBoundingClientRect();
          for (const e of chip.querySelectorAll('.lv, .res-detail > *, .res-state')) {
            const b = e.getBoundingClientRect(), cs = getComputedStyle(e);
            if (cs.display === 'none' || b.top < c.top - .5 || b.bottom > c.bottom + .5 || e.scrollWidth > e.clientWidth) {
              cut.push(chip.dataset.freq + ' "' + e.textContent + '"');
            }
          }
        }
        const scrollable = r.scrollWidth > r.clientWidth && ['auto', 'scroll'].includes(getComputedStyle(r).overflowX);
        r.scrollLeft = r.scrollWidth;
        const last = r.querySelector('.res-chip:last-of-type').getBoundingClientRect();
        const end = last.right <= r.getBoundingClientRect().right + .5;
        r.scrollLeft = 0;
        return {scrollable, end, cut};
      });
      check(row.scrollable && row.end && row.cut.length === 0, '390px resonance row must scroll with complete chips: ' + JSON.stringify(row));
    }
  }
  await page.setViewportSize({width: 1440, height: 900});
  check(await isPinned() && await page.locator('#sidebarPin[aria-pressed="true"]').count() === 1,
    'back at 1440px the sidebar must be pinned again');
  await page.waitForTimeout(400);
  check(await sidebarOverlap() === '', '1440px pinned sidebar must sit beside the chart');
  // Resonance chips: when space runs out the time goes first, then the label ellipsizes; no glyph is cut.
  const chipIssues = () => page.evaluate(() => {
    const issues = [];
    const chips = [...document.querySelectorAll('.res-chip')];
    const shown = e => { const cs = getComputedStyle(e); return cs.display !== 'none' && cs.visibility !== 'hidden'; };
    const inside = (r, c) => r.left >= c.left - .5 && r.right <= c.right + .5 && r.top >= c.top - .5 && r.bottom <= c.bottom + .5;
    const outside = (r, c) => r.left >= c.right - .5 || r.right <= c.left + .5 || r.top >= c.bottom - .5 || r.bottom <= c.top + .5;
    // Visible area of an element inside the chip: intersection of the padding boxes of its clipping ancestors.
    const clipOf = (e, chip) => {
      let c = {left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity};
      for (let a = e.parentElement; a; a = a.parentElement) {
        const cs = getComputedStyle(a);
        if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') {
          const r = a.getBoundingClientRect(), left = r.left + a.clientLeft, top = r.top + a.clientTop;
          c = {left: Math.max(c.left, left), top: Math.max(c.top, top),
            right: Math.min(c.right, left + a.clientWidth), bottom: Math.min(c.bottom, top + a.clientHeight)};
        }
        if (a === chip) break;
      }
      return c;
    };
    for (const chip of chips) {
      const name = chip.dataset.freq;
      for (const e of [chip, ...chip.querySelectorAll('*')]) {
        if (!shown(e) || !e.textContent.trim()) continue;
        const cs = getComputedStyle(e);
        if (cs.display === 'inline') continue;  // inline boxes have no scrollWidth; their block ancestor is measured
        if (e !== chip && outside(e.getBoundingClientRect(), clipOf(e, chip))) continue;  // wholly clipped away
        if (e.scrollWidth > e.clientWidth && cs.textOverflow !== 'ellipsis') {
          issues.push(name + ' ' + (e.className || e.tagName) + ' clips "' + e.textContent.trim() + '" ' + e.scrollWidth + '>' + e.clientWidth);
        }
      }
      const times = [...chip.querySelectorAll('.res-time')].filter(t => shown(t) && !outside(t.getBoundingClientRect(), clipOf(t, chip)));
      for (const t of times) {
        if (!inside(t.getBoundingClientRect(), clipOf(t, chip))) issues.push(name + ' time partly visible "' + t.textContent + '"');
      }
      if (times.length && [...chip.querySelectorAll('.res-sig')].some(s => s.scrollWidth > s.clientWidth)) {
        issues.push(name + ' label ellipsized while its time is still shown');
      }
    }
    return {chips: chips.length, signals: chips.filter(c => c.classList.contains('has-signal')).length, issues};
  });
  for (const width of [1440, 1100]) {
    await page.setViewportSize({width, height: 900});
    if (width === 1440) check(await isPinned(), '1440px chip check runs with the sidebar pinned');
    await page.waitForTimeout(400);
    const chips = await chipIssues();
    check(chips.chips === 3 && chips.signals > 0, width + 'px: day view must show three resonance chips with signals: ' + JSON.stringify(chips));
    check(chips.issues.length === 0, width + 'px resonance chips: ' + chips.issues.join('; '));
    if (width === 1440) {
      // A chip that drops its time shrinks with it: no blank tail where the time used to be.
      const tails = await page.evaluate(() => [...document.querySelectorAll('.res-chip .res-detail')].map(d => {
        const box = d.getBoundingClientRect();
        const rights = [...d.children].filter(k => getComputedStyle(k).display !== 'none')
          .map(k => k.getBoundingClientRect()).filter(r => r.width > 0 && r.top < box.bottom - .5).map(r => r.right);
        return Math.round(box.right - Math.max(box.left, ...rights));
      }));
      check(tails.length === 3 && tails.every(t => t <= 8), '1440px pinned: resonance details must not keep a blank tail: ' + tails);
    }
  }
  // Resizing keeps bar density (bars per pixel) and keeps both charts on one logical range; the
  // sidebar and layout transitions must not freeze the bar count at a transient narrow width.
  await page.setViewportSize({width: 1440, height: 900});
  await isPinned();
  await page.waitForTimeout(600);
  {
    const density = p => (p.mainLogical.to - p.mainLogical.from) / p.mainWidth;
    const base = await probe();
    for (const size of [{width: 820, height: 900}, {width: 390, height: 844}, {width: 1440, height: 900}]) {
      await page.setViewportSize(size);
      await page.waitForTimeout(800);
      const now = await probe();
      const drift = Math.abs(density(now) / density(base) - 1);
      check(drift < 0.1, size.width + 'px resize changed bar density by ' + Math.round(drift * 100) + '%: ' +
        JSON.stringify({before: base.mainLogical, beforeWidth: base.mainWidth, after: now.mainLogical, afterWidth: now.mainWidth}));
      check(Math.abs(now.mainLogical.from - now.subLogical.from) < .5 && Math.abs(now.mainLogical.to - now.subLogical.to) < .5,
        size.width + 'px resize must keep subchart on the main logical range: ' + JSON.stringify({main: now.mainLogical, sub: now.subLogical}));
    }
  }
  await isPinned();
  // The F10 empty note spans the whole grid row instead of wrapping inside one column.
  const f10Lines = await page.evaluate(() => {
    const n = document.querySelector('#f10Grid > .ai-note');
    if (!n) return -1;
    const r = document.createRange();
    r.selectNodeContents(n);
    return new Set([...r.getClientRects()].map(x => Math.round(x.top))).size;
  });
  check(f10Lines === 1, 'F10 empty note must fit on one line, lines: ' + f10Lines);
  // The popovers share one material: radius, border and shadow.
  const popStyle = sel => page.evaluate(s => {
    const cs = getComputedStyle(document.querySelector(s));
    return {radius: [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius].join(' '),
      border: cs.borderTopWidth + ' ' + cs.borderTopStyle + ' ' + cs.borderTopColor, shadow: cs.boxShadow};
  }, sel);
  const pops = {};
  await page.locator('#rulesBtn').click();
  await page.locator('#rulesPop.open').waitFor();
  pops.rules = await popStyle('#rulesPop');
  await page.keyboard.press('Escape');
  await page.locator('#periodBtn').click();
  await page.locator('#periodDialog[open]').waitFor();
  pops.period = await popStyle('#periodDialog');
  await page.locator('#periodCancel').click();
  await page.locator('#subSegBtn').click();
  await page.locator('#subSegPop:not([hidden])').waitFor();
  pops.indicator = await popStyle('#subSegPop');
  await page.keyboard.press('Escape');
  // MA settings: defaults, edit a period in place (color slot kept), reject a duplicate, fill to 10, persist across reload.
  const maChips = () => page.$$eval('#maSeg button[data-ma]', bs => bs.map(b =>
    (b.classList.contains('active') ? '+' : '-') + b.textContent + '@' + b.querySelector('.dot').style.background));
  check(JSON.stringify(await maChips()) === JSON.stringify(['+MA5@var(--ma-1)', '+MA13@var(--ma-2)', '+MA20@var(--ma-3)',
    '-MA55@var(--ma-4)', '-MA144@var(--ma-5)', '-MA250@var(--ma-6)']), 'MA defaults: ' + JSON.stringify(await maChips()));
  // The settings button stays clickable where the MA switches share the subchart bar with the indicator menu.
  for (const width of [1280, 1366]) {
    await page.setViewportSize({width, height: 768});
    await page.waitForTimeout(300);
    const hit = await page.evaluate(() => {
      const r = document.getElementById('maSetBtn').getBoundingClientRect();
      const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return !!at && at.closest('#maSetBtn') !== null;
    });
    check(hit, width + 'px: MA settings button must not be covered');
  }
  await page.setViewportSize({width: 1440, height: 900});
  await page.locator('#maSetBtn').click();
  await page.locator('#maPop:not([hidden])').waitFor();
  pops.ma = await popStyle('#maPop');
  const n13 = page.locator('#maRows .ma-row[data-ma="13"] .ma-n');
  await n13.fill('20');
  await n13.press('Enter');
  check((await page.locator('#maErr').innerText()).includes('已有 MA20'), 'duplicate MA period must be refused with a reason');
  await n13.fill('21');
  await n13.press('Enter');
  check((await maChips()).includes('+MA21@var(--ma-2)'), 'edited MA keeps its color slot and switch: ' + JSON.stringify(await maChips()));
  check((await page.locator('#maErr').innerText()) === '', 'a successful Enter leaves no error: ' + await page.locator('#maErr').innerText());
  check(await page.locator('#maRows .ma-row[data-ma="21"] .ma-n').evaluate(e => e === document.activeElement),
    'focus stays on the edited period');
  while (await page.locator('#maAdd').isEnabled()) await page.locator('#maAdd').click();
  check(!(await page.locator('#maAdd').isEnabled()) && (await page.locator('#maRows .ma-row').count()) === 10,
    'MA list stops at 10 and disables adding');
  await page.locator('#maRows .ma-row[data-ma="144"] .ma-on').check();
  // Deleting keeps the settings open, so several lines can be removed in a row.
  await page.locator('#maRows .ma-row[data-ma="250"] .ma-del').click();
  check(await page.locator('#maPop').isVisible(), 'deleting a line keeps MA settings open');
  await page.locator('#maRows .ma-row[data-ma="55"] .ma-del').click();
  check(await page.locator('#maRows .ma-row').count() === 8 && await page.locator('#maAdd').isEnabled(),
    'second delete works and frees a slot');
  await page.locator('#maAdd').click();
  await page.locator('#maAdd').click();
  // Escape cancels a period being typed instead of saving it, and leaves no stale error.
  const n144 = page.locator('#maRows .ma-row[data-ma="144"] .ma-n');
  await n144.fill('150');
  await page.keyboard.press('Escape');
  check(await page.locator('#maPop').isHidden(), 'Escape closes MA settings');
  check((await maChips()).some(c => c.includes('MA144')) && !(await maChips()).some(c => c.includes('MA150')),
    'Escape discards the typed period: ' + JSON.stringify(await maChips()));
  await page.locator('#maSetBtn').click();
  check((await page.locator('#maErr').innerText()) === '', 'reopened MA settings show no stale error');
  await page.keyboard.press('Escape');
  await page.locator('#maSeg button[data-ma="5"]').click();
  const maBefore = await maChips();
  await page.reload();
  await page.locator('#maSeg button[data-ma="21"]').waitFor();
  check(JSON.stringify(await maChips()) === JSON.stringify(maBefore), 'MA settings persist across reload: ' + JSON.stringify(await maChips()));
  await page.locator('#maSetBtn').click();
  await page.locator('#maReset').click();
  await page.keyboard.press('Escape');
  check((await maChips())[0] === '+MA5@var(--ma-1)' && (await maChips()).length === 6, 'reset restores MA defaults');
  // Per-line color and width: set through the popover, read back from the drawn series, kept across reload,
  // applied without refetching chart data, and cleared by "恢复默认".
  const maLines = () => page.evaluate(() => window.__maLines());
  const slotColor = i => page.evaluate(n => getComputedStyle(document.documentElement).getPropertyValue('--ma-' + n).trim(), i);
  const chartFetches = charts.length;
  const defaultLines = await maLines();
  check(JSON.stringify(Object.keys(defaultLines)) === JSON.stringify(['5', '13', '20']) &&
    defaultLines[5].color === await slotColor(1) && defaultLines[13].color === await slotColor(2) &&
    [5, 13, 20].every(n => defaultLines[n].width === 1 && defaultLines[n].points > 200), 'MA lines default to slot color and 1px: ' + JSON.stringify(defaultLines));
  await page.locator('#maSetBtn').click();
  await page.locator('#maRows .ma-row[data-ma="13"] .ma-sw').click();
  await page.locator('#maRows .ma-picker .ma-hex').fill('#FF8800');
  await page.locator('#maRows .ma-picker .ma-hex').press('Enter');
  await page.locator('#maRows .ma-row[data-ma="13"] .ma-w').selectOption('3');
  const styled = await maLines();
  check(styled[13].color === '#ff8800' && styled[13].width === 3 && styled[5].color === defaultLines[5].color &&
    styled[5].width === 1 && styled[20].width === 1, 'MA13 draws #ff8800 at 3px, others untouched: ' + JSON.stringify(styled));
  check(await page.locator('#maRows .ma-row[data-ma="13"] .ma-sw').evaluate(e => e.style.background) === 'rgb(255, 136, 0)',
    'swatch shows the chosen color');
  check(await page.locator('#maSeg button[data-ma="13"] .dot').evaluate(e => e.style.background) === 'rgb(255, 136, 0)',
    'switch dot follows the chosen color');
  await page.locator('#maRows .ma-row[data-ma="20"] .ma-sw').click();
  const swatchBtn = page.locator('#maRows .ma-picker .ma-pal-top button').nth(12);
  const swatchHex = await swatchBtn.getAttribute('data-color');
  await swatchBtn.click();
  const picked = await maLines();
  check(picked[20].color === swatchHex, 'preset swatch applies the chosen palette color: ' + JSON.stringify(picked[20]));
  await page.locator('#maRows .ma-picker .ma-alpha-range').fill('50');
  await page.locator('#maRows .ma-picker .ma-alpha-range').dispatchEvent('change');
  const translucent = await maLines();
  check(translucent[20].color.startsWith('rgba(') && translucent[20].color.includes('0.5'),
    'opacity slider renders translucent MA line: ' + JSON.stringify(translucent[20]));
  check(charts.length === chartFetches, 'styling MA lines must not refetch chart data');
  await page.reload();
  await page.locator('#maSeg button[data-ma="13"]').waitFor();
  await page.waitForFunction(() => window.__maLines && Object.keys(window.__maLines()).length === 3);
  const after = await maLines();
  check(after[13].color === '#ff8800' && after[13].width === 3 && after[20].color === translucent[20].color,
    'MA styles persist across reload: ' + JSON.stringify(after));
  await page.locator('#maSetBtn').click();
  check(await page.locator('#maRows .ma-row[data-ma="13"] .ma-w').inputValue() === '3', 'width select shows the saved width');
  await page.locator('#maReset').click();
  const cleared = await maLines();
  check(cleared[13].color === await slotColor(2) && cleared[13].width === 1 && cleared[20].color === await slotColor(3),
    'reset clears per-line color and width: ' + JSON.stringify(cleared));
  await page.keyboard.press('Escape');
  await page.locator('#wlForm input').fill('上证');
  await page.locator('.wl-drop .cand').first().waitFor();
  pops.search = await popStyle('#sidebar .wl-drop');
  check(pops.rules.radius === '12px 12px 12px 12px' && pops.rules.shadow !== 'none' &&
    Object.values(pops).every(p => JSON.stringify(p) === JSON.stringify(pops.rules)),
    'popovers must share radius 12px, border and shadow: ' + JSON.stringify(pops));
  await page.locator('.wl-drop .cand').first().click();
  await page.locator('#trackBtn').waitFor({state:'visible'});
  await page.locator('#trackBtn').click();
  await page.locator('#wlItems .item[data-code="sh000001"]').waitFor();
  for (const freq of ['m30', 'm120', 'm60', 'week', 'day']) {
    await waitChart(() => page.locator('#freqTabs [data-freq="' + freq + '"]').click(), 'freq=' + freq + '&');
  }
  await page.locator('#wlItems .item[data-code="sh000001"]').hover();
  await page.locator('#wlItems .item[data-code="sh000001"] .del').click();
  await page.locator('#wlItems .item[data-code="sh000001"]').waitFor({state:'detached'});
  await page.locator('#wlTabRecent').click();
  await page.locator('#wlItems .item[data-code="sh000001"]').waitFor();
  await page.locator('#wlTabWatch').click();
  for (const code of ['sz300308', 'sh000001']) {
    for (const freq of ['day', 'week', 'm30', 'm120', 'm60']) {
      check(charts.some(c => c.url.includes(code) && c.url.includes('freq=' + freq + '&') && c.status === 200 && c.bars > 0), code + ' ' + freq + ' must render');
    }
  }
  await page.waitForTimeout(500);
  const before = requests.length;
  // Virtual passage of time runs the actual timer callbacks without a minute-long sleep.
  await page.evaluate(() => {
    window.__offlineTimerTicks = 0;
    window.__offlineTimer = setInterval(() => window.__offlineTimerTicks++, 1000);
  });
  await page.clock.fastForward(65000);
  await page.waitForTimeout(500);
  check(await page.evaluate(() => window.__offlineTimerTicks > 0), 'virtual time must execute registered interval callbacks');
  await page.evaluate(() => clearInterval(window.__offlineTimer));
  check(requests.length === before, 'demo must not poll after 65 seconds: ' + requests.slice(before));
  const external = requests.filter(url => !url.startsWith(origin + '/'));
  check(external.length === 0, 'browser requested external resources: ' + external);
  // No 404 during the whole run, and the page declares an icon so browsers stop asking for /favicon.ico.
  const icon = await page.evaluate(() => {
    const link = document.querySelector('link[rel~="icon"]');
    return link ? link.getAttribute('href').slice(0, 19) : '';
  });
  check(icon === 'data:image/svg+xml,', 'page must declare an inline SVG icon, got ' + JSON.stringify(icon));
  check(missing.length === 0, 'requests answered 404: ' + missing);
  page.off('response', notFound);
  const text = await page.locator('body').innerText();
  check(!/抓取[:：]\s*null/.test(text), 'historical footer must not show null fetch time');
  check(!text.includes('加入自选以补完整历史'), 'demo pagination must not promise online backfill');
  check(await page.locator('#flowSec').isHidden(), 'missing sample flow must stay hidden');
  await page.screenshot({path:'tmp/demo-offline-browser/demo.png', fullPage:true});
  page.off('request', observe);
  const result = {passed:failures.length === 0, failures, charts, requests:requests.length, external};
  if (failures.length) throw new Error(JSON.stringify(result));
  return result;
}
