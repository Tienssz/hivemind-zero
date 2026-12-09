// Run against a standalone production build with Playwright installed separately.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';

if (!process.argv[2]) throw Error('Usage: node frontend/test/overnight-ui.mjs <built output directory>');
const root = resolve(process.argv[2]);
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.DIRECTOR_PLAYWRIGHT_DIR
  ? join(process.env.DIRECTOR_PLAYWRIGHT_DIR, 'playwright-core')
  : 'playwright-core');

const contentTypes = { html: 'text/html', css: 'text/css', js: 'application/javascript' };
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const file = resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (req.method !== 'GET' || !file.startsWith(root + sep)) return res.writeHead(404).end();
  try {
    const bytes = await readFile(file);
    res.writeHead(200, { 'Content-Type': contentTypes[file.split('.').at(-1)] || 'application/octet-stream' });
    res.end(bytes);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = 'http://127.0.0.1:' + server.address().port;
const globalPaths = [
  '/api/status', '/api/household/summary', '/api/unifi/overview',
  '/api/cameras', '/api/household/cinemind', '/api/heartbeat'
];
let browser;
try {
  browser = await chromium.launch({ headless: true });
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    const requests = [], writes = [], errors = [];
    const graphQueries = [];
    let releaseSlow;
    const slowGraph = new Promise(resolve => { releaseSlow = resolve; });
    const threads = ['Base', 'Slow', 'Fast'].map(title => ({ id: title.toLowerCase(), title: title + ' fixture thread' }));
    let failThreadList = true;
    let failFastThread = true;
    const proposal = id=>({id:'fixture-'+id,tool:'fixture.test',summary:id+' fixture proposal',status:'pending'});
    let releaseDecision;
    const holdDecision = new Promise(resolve=>{ releaseDecision=resolve; });
    let releaseSlowThread;
    const slowThread = new Promise(resolve => { releaseSlowThread = resolve; });
    let healthReport = { services: [] };
    let incidentItems = [];
    let lastMarked;
    const captured = [];
    let rooms = [{ entity_id: 'light.fixture', name: 'Fixture room', state: 'unavailable' }];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
      if (sessionStorage.getItem('camera-cache-fixture-added')) return;
      sessionStorage.setItem('camera-cache-fixture-added','1');
      localStorage.setItem('hivemind.swr.v2',JSON.stringify({cameras:{legacy:'stale camera fixture'}}));
    });
    await page.route('**/*', async route => {
      const req = route.request();
      const requestURL = new URL(req.url());
      if (requestURL.origin !== url) return route.abort();
      if (!requestURL.pathname.startsWith('/api/')) return route.continue();
      if (requestURL.pathname === '/api/incidents') {
        assert.equal(req.headers()['x-hivemind'],'1');
        if (req.method() === 'GET') return route.fulfill({ json:{items:incidentItems} });
        if (req.method() === 'POST') {
          captured.push(req.postDataJSON());
          return route.fulfill({ json:{ok:true,code:'HM-ACAB'} });
        }
      }
      if (requestURL.pathname === '/api/incidents/HM-ABCD/status' && req.method() === 'POST') {
        assert.equal(req.headers()['x-hivemind'],'1');
        lastMarked = req.postDataJSON().status;
        incidentItems = [];
        return route.fulfill({json:{ok:true}});
      }
      if (requestURL.pathname === '/api/chat/actions/fixture-base/cancel' && req.method() === 'POST') {
        assert.equal(req.headers()['x-hivemind'],'1');
        await holdDecision;
        return route.fulfill({ json:{...proposal('base'),status:'cancelled'} });
      }
      if (req.method() !== 'GET') {
        writes.push(requestURL.pathname);
        return route.abort();
      }
      const path = requestURL.pathname;
      requests.push(path);
      if (path === '/api/conversations') {
        if (failThreadList) {
          failThreadList = false;
          return route.fulfill({ status: 503, json: { error: 'Fixture list offline' } });
        }
        return route.fulfill({ json: { items: threads, active_id: 'base' } });
      }
      if (path === '/api/chat') {
        const id = requestURL.searchParams.get('conversation_id');
        const conversation = threads.find(thread => thread.id === id);
        if (id === 'slow') await slowThread;
        if (id === 'fast' && failFastThread) {
          failFastThread = false;
          return route.fulfill({ status: 503, json: { error: 'Fixture history offline' } });
        }
        return route.fulfill({ json: {
          items: [{ role:'user', content:id+' fixture history' },
            {role:'assistant',content:'Synthetic only',proposal:proposal(id)}],
          conversation,
        } }).catch(() => {});
      }
      if (path === '/api/vault/search') {
        const query = requestURL.searchParams.get('q');
        if (query === 'offline') return route.fulfill({ status: 503, json: { error: 'Fixture offline' } });
        const items = query === 'match' ? [{
          id: 1, title: 'Matching fixture memory', content: 'Synthetic only', category: 'general',
          source: 'fixture', importance: 3,
        }] : [];
        return route.fulfill({ json: { items } });
      }
      if (path === '/api/vault/graph') {
        const query = requestURL.searchParams.get('q');
        graphQueries.push(query);
        if (query === 'slow') await slowGraph;
        const relations = query ? [{ id: 1, src: query + ' fixture entity', rel: 'example_of', dst: 'Synthetic graph' }] : [];
        return route.fulfill({ json: { relations } }).catch(() => {});
      }
      const data = path === '/api/unifi/overview' ? { aps: [], clients: [], hue: { rooms } } :
        path === '/api/status' ? healthReport : path === '/api/heartbeat' ? { history: [] } : {};
      return route.fulfill({ json: data });
    });
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/heartbeat')),page.goto(url)]);
    await page.getByText('Light status unavailable', { exact: true }).waitFor();
    await page.getByText('Camera details are unavailable.',{exact:true}).waitFor();
    assert.ok(await page.evaluate(()=>!('cameras' in JSON.parse(localStorage.getItem('hivemind.swr.v2')??'{}'))));
    assert.deepEqual(requests.filter(p => globalPaths.includes(p)).sort(), [...globalPaths].sort());
    const standby = page.getByRole('button', { name: 'StandBy', exact: true });
    await standby.focus();
    await page.keyboard.press('Enter');
    const ambient = page.getByRole('dialog', { name: 'StandBy', exact: true });
    const exit = ambient.getByRole('button', { name: 'Exit StandBy' });
    await exit.waitFor();
    assert.ok(await exit.evaluate(el => el === document.activeElement), 'StandBy should take focus');
    await ambient.getByText('Light status unavailable', { exact: true }).waitFor();
    await ambient.getByText('Service status unavailable', { exact: true }).waitFor();
    await ambient.getByText('No recent household update', { exact: true }).waitFor();
    for (const key of ['Tab', 'Shift+Tab', 'Tab', '4', 'Control+k']) {
      await page.keyboard.press(key);
      assert.ok(await ambient.evaluate(el => el.contains(document.activeElement) ||
        document.activeElement === document.body), 'StandBy must block background focus');
    }
    await page.keyboard.press('Escape');
    await ambient.waitFor({ state: 'hidden' });
    assert.ok(await standby.evaluate(el => el === document.activeElement), 'StandBy should restore the opener');
    await page.keyboard.press('Enter');
    await exit.click();
    await ambient.waitFor({ state: 'hidden' });
    assert.ok(await standby.evaluate(el => el === document.activeElement));
    const nav = page.getByRole('navigation', { name: width === 390 ? 'Mobile Navigation' : 'Primary' });
    const before = requests.length;
    await nav.getByRole('button', { name: 'Memory', exact: true }).click();
    await page.getByRole('heading', { name: 'Memory', exact: true }).waitFor();
    assert.ok(!requests.slice(before).some(p => globalPaths.includes(p)), 'Memory should not reload global data');
    const checkTabs = async (label, startingName, nextName, lastName) => {
      const tabs = page.getByRole('tablist', { name: label });
      const first = tabs.getByRole('tab', { name: startingName, exact: true });
      const next = tabs.getByRole('tab', { name: nextName, exact: true });
      const last = tabs.getByRole('tab', { name: lastName, exact: true });
      await first.waitFor();
      await first.focus();
      const beforeArrows = requests.length;
      await page.keyboard.press('End');
      assert.ok(await last.evaluate(el => el === document.activeElement));
      await page.keyboard.press('ArrowRight');
      assert.ok(await first.evaluate(el => el === document.activeElement), 'Arrow navigation wraps');
      await page.keyboard.press('ArrowRight');
      assert.ok(await next.evaluate(el => el === document.activeElement));
      assert.equal(await first.getAttribute('aria-selected'), 'true');
      assert.equal(await next.getAttribute('aria-selected'), 'false');
      assert.equal(requests.length, beforeArrows, 'Reading the tabs must not load another panel');
      await page.keyboard.press('Tab');
      const firstPanel = page.getByRole('tabpanel', { name: startingName, exact: true });
      assert.ok(await firstPanel.evaluate(el => el === document.activeElement));
      await page.keyboard.press('Shift+Tab');
      assert.ok(await first.evaluate(el => el === document.activeElement));
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Enter');
      const nextPanel = page.getByRole('tabpanel', { name: nextName, exact: true });
      assert.equal(await next.getAttribute('aria-selected'), 'true');
      assert.equal(await next.getAttribute('aria-controls'), await nextPanel.getAttribute('id'));
      await firstPanel.waitFor({ state: 'hidden' });
      await page.keyboard.press('Home');
      await page.keyboard.press('Space');
      await firstPanel.waitFor();
    };
    const matches = page.getByPlaceholder('Type to search memories', { exact: false });
    await page.getByText('No memories yet', { exact: true }).waitFor();
    assert.equal(requests.filter(path => path === '/api/vault/stats').length, 1);
    await matches.fill('match');
    await matches.press('Enter');
    await page.getByText('Matching fixture memory', { exact: true }).waitFor();
    assert.equal(requests.filter(path => path === '/api/vault/stats').length, 1);
    await matches.fill('offline');
    await page.getByText('Couldn’t load memories', { exact: true }).waitFor();
    assert.ok(await page.getByText('Matching fixture memory', { exact: true }).isVisible(),
      'A read failure keeps the last successful list visible');
    await matches.fill('none');
    await page.getByText('No matching memories', { exact: true }).waitFor();
    assert.equal(await page.getByText('Matching fixture memory', { exact: true }).count(), 0);
    assert.equal(requests.filter(path => path === '/api/vault/stats').length, 1, 'Filters should not reload counts');
    assert.equal(requests.filter(path => path === '/api/vault/search').length, 3, 'Enter should flush without duplicating search');
    await checkTabs('Memory sections', 'Memories', 'Knowledge Graph', 'Identity & Skills');
    const memoryTabs = page.getByRole('tablist', { name: 'Memory sections' });
    await memoryTabs.getByRole('tab', { name: 'Knowledge Graph' }).click();
    const graph = page.getByRole('tabpanel', { name: 'Knowledge Graph' });
    const filter = graph.getByPlaceholder('Filter entities or relations', { exact: false });
    await Promise.all([
      page.waitForRequest(r => r.url().endsWith('/api/vault/graph?q=slow')),
      filter.fill('slow'),
    ]);
    const cancelled = page.waitForEvent('requestfailed', { predicate: r => r.url().endsWith('/api/vault/graph?q=slow') });
    try {
      await filter.fill('n');
      await filter.fill('ne');
      await filter.fill('new');
      await graph.getByText('new fixture entity', { exact: true }).waitFor();
      await cancelled;
      assert.deepEqual(graphQueries.filter(Boolean), ['slow', 'new']);
    } finally {
      releaseSlow();
    }
    assert.equal(await graph.getByText('slow fixture entity', { exact: true }).count(), 0);
    await memoryTabs.getByRole('tab', { name: 'Memories' }).click();

    await nav.getByRole('button', { name: 'System', exact: true }).click();
    await checkTabs('System sections', 'Health', 'Network', 'Endpoints');
    const healthPanel = page.getByRole('tabpanel', { name: 'Health', exact: true });
    const incidentPanel = healthPanel.getByRole('region',{name:'Incidents'});
    await incidentPanel.getByText('No open incidents',{exact:true}).waitFor();
    incidentItems = [{code:'HM-ABCD',message:'Fixture error only',count:3,last_seen:'2026-12-04T06:00:00Z'}];
    const systemTabs = page.getByRole('tablist',{name:'System sections'});
    await systemTabs.getByRole('tab',{name:'Network'}).click();
    await systemTabs.getByRole('tab',{name:'Health'}).click();
    const disclosure = incidentPanel.getByText('1 open',{exact:true});
    await disclosure.waitFor();
    assert.equal(await incidentPanel.getByText('HM-ABCD: Fixture error only',{exact:true}).isVisible(),false);
    await disclosure.click();
    await incidentPanel.getByText('HM-ABCD: Fixture error only',{exact:true}).waitFor();
    await incidentPanel.getByRole('button',{name:'Mark HM-ABCD fixed'}).click();
    await incidentPanel.getByText('No open incidents',{exact:true}).waitFor();
    assert.equal(lastMarked,'fixed');
    assert.ok(await incidentPanel.evaluate(el=>document.activeElement===el),'Focus returns to the incident region after removing an item');
    await healthPanel.getByText('GPU telemetry unavailable', { exact: true }).waitFor();
    await healthPanel.getByText('Memory telemetry unavailable', { exact: true }).waitFor();
    await healthPanel.getByText('Service status unavailable', { exact: true }).waitFor();
    await healthPanel.getByText('No heartbeat reported', { exact: true }).waitFor();
    assert.equal(await healthPanel.getByText(/GPU|4096 MiB|0% allocated/).count(), 0);
    healthReport = { services: [{ name: 'Fixture service', ok: false }], gpu: {
      name: 'Fixture GPU', temp_c: 25, util_pct: 0,
    }, ram: { used_gb: 0, total_gb: 8, percent: 0 } };
    await healthPanel.getByRole('button', { name: 'Refresh', exact: true }).click();
    await healthPanel.getByText('GPU · Fixture GPU', { exact: true }).waitFor();
    await healthPanel.getByText('Util 0%', { exact: true }).waitFor();
    await healthPanel.getByText('0% allocated', { exact: true }).waitFor();
    await healthPanel.getByRole('heading', { name: 'Services (0/1)', exact: true }).waitFor();
    healthReport = { services: [] };
    await healthPanel.getByRole('button', { name: 'Refresh', exact: true }).click();
    await healthPanel.getByText('Service status unavailable', { exact: true }).waitFor();
    await nav.getByRole('button', { name: 'Memory', exact: true }).click();
    const edit = page.getByRole('button', { name: 'Remember', exact: true });
    await edit.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Save Memory' });
    const close = dialog.getByRole('button', { name: 'Close', exact: true });
    await close.waitFor();
    assert.ok(await close.evaluate(el => el === document.activeElement));
    for (let i = 0; i < 9; i++) {
      await page.keyboard.press('Tab');
      assert.ok(await dialog.evaluate(el => el.contains(document.activeElement) || document.activeElement === document.body));
    }
    await close.focus();
    await page.keyboard.press('Control+k');
    await page.keyboard.press('4');
    assert.ok(await dialog.isVisible());
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.ok(await edit.evaluate(el => el === document.activeElement), 'Escape should restore the opener');
    await page.keyboard.press('4');
    assert.ok(await page.getByRole('heading', { name: 'Memory', exact: true }).isVisible(),
      'A single digit outside navigation must not switch views');

    const beforeHide = requests.length;
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal(requests.length, beforeHide);
    rooms = [{ entity_id: 'light.fixture', name: 'Fixture room', state: 'on' },
      { entity_id: 'light.unavailable', name: 'Unavailable fixture', state: 'unavailable' }];
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/heartbeat')),page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('visibilitychange'));
    })]);
    assert.deepEqual(requests.slice(beforeHide).filter(p => globalPaths.includes(p)).sort(), [...globalPaths].sort());
    await nav.getByRole('button', { name: 'Home', exact: true }).click();
    await page.getByText('1 of 1 reporting rooms lit (1 unknown)', { exact: true }).waitFor();
    const floors = page.getByRole('radiogroup', { name: 'Floor plan view' });
    const startingFloor = floors.getByRole('radio', { name: width === 390 ? 'Ground' : 'All', exact: true });
    const nextFloor = floors.getByRole('radio', { name: width === 390 ? '1st' : 'Ground', exact: true });
    await startingFloor.waitFor();
    assert.ok(await startingFloor.isChecked(), 'Keep the existing responsive floor default');
    await startingFloor.focus();
    await page.keyboard.press('ArrowRight');
    assert.ok(await nextFloor.isChecked());
    assert.ok(await nextFloor.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Tab');
    assert.ok(await floors.evaluate(el => !el.contains(document.activeElement)), 'One Tab stop for floor selection');
    await page.keyboard.press('Shift+Tab');
    assert.ok(await nextFloor.evaluate(el => el === document.activeElement));
    await page.keyboard.press('ArrowLeft');
    assert.ok(await startingFloor.isChecked());
    await floors.getByText('2nd', { exact: true }).click();
    assert.ok(await floors.getByRole('radio', { name: '2nd', exact: true }).isChecked());
    const commands = page.getByRole('button', { name: 'Commands', exact: true });
    await commands.focus();
    await page.keyboard.press('Enter');
    const palette = page.getByRole('dialog', { name: 'Quick Find', exact: true });
    const search = palette.getByRole('textbox', { name: 'Search commands' });
    await search.waitFor();
    assert.ok(await search.evaluate(el => el === document.activeElement));
    await search.fill('health');
    await page.keyboard.press('ArrowDown');
    const health = palette.getByRole('button', { name: /System · Health/ });
    assert.ok(await health.evaluate(el => el === document.activeElement));
    await page.keyboard.press('ArrowDown');
    assert.ok(await palette.getByRole('button', { name: /Ask Hivemind/ }).evaluate(el => el === document.activeElement));
    await page.keyboard.press('Escape');
    await palette.waitFor({ state: 'hidden' });
    assert.ok(await commands.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Enter');
    await palette.getByRole('button', { name: 'Close Quick Find' }).click();
    await palette.waitFor({ state: 'hidden' });
    await commands.click();
    await search.fill('standby');
    await page.keyboard.press('Enter');
    await exit.waitFor();
    await ambient.getByText('1 of 1 reporting rooms lit (1 unknown)', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await ambient.waitFor({ state: 'hidden' });
    assert.ok(await standby.evaluate(el => el === document.activeElement),
      'StandBy opened from Quick Find should return focus to a visible StandBy control');
    await nav.getByRole('button', { name: 'Ask', exact: true }).click();
    await page.getByText('Couldn’t load conversations', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await page.getByText('base fixture history', { exact: true }).waitFor();
    const pickThread = async title => {
      if (width === 390) await page.getByRole('button', { name: 'Open conversations' }).click();
      await page.getByText(title, { exact: true }).last().click();
    };
    await Promise.all([
      page.waitForRequest(r => r.url().endsWith('/api/chat?conversation_id=slow')),
      pickThread('Slow fixture thread'),
    ]);
    const composer = page.getByPlaceholder('Ask anything or control your home...');
    await composer.fill('Draft fixture only');
    const send = page.getByRole('button', { name: 'Send', exact: true });
    try {
      assert.ok(await send.isDisabled(), 'The composer must not send while switching history');
      assert.equal(await page.getByText('base fixture history', { exact: true }).count(), 0,
        'Never present the previous thread under the new selection');
      const cancelledThread = page.waitForEvent('requestfailed', { predicate: r => r.url().endsWith('/api/chat?conversation_id=slow') });
      await pickThread('Fast fixture thread');
      await page.getByText('Couldn’t load this thread', { exact: true }).waitFor();
      assert.ok(await send.isDisabled(), 'The composer must not send when history is unavailable');
      assert.equal(await composer.inputValue(), 'Draft fixture only');
      await page.getByRole('button', { name: 'Retry', exact: true }).click();
      await page.getByText('fast fixture history', { exact: true }).waitFor();
      await cancelledThread;
      assert.equal(await page.getByRole('heading', { name: 'Fast fixture thread' }).count(), 1);
      assert.ok(await send.isEnabled());
      assert.equal(await composer.inputValue(), 'Draft fixture only');
    } finally {
      releaseSlowThread();
    }
    await pickThread('Base fixture thread');
    await page.getByText('base fixture proposal',{exact:true}).waitFor();
    const cancelDecision=page.getByRole('button',{name:'Cancel',exact:true});
    try {
      await Promise.all([
        page.waitForRequest(r=>r.url().endsWith('/api/chat/actions/fixture-base/cancel')),
        cancelDecision.click(),
      ]);
      assert.ok(await cancelDecision.isDisabled(),'An action is not re-submitted while pending');
      await pickThread('Fast fixture thread');
      await page.getByText('fast fixture proposal',{exact:true}).waitFor();
      releaseDecision();
      await page.getByText('Action cancelled',{exact:true}).waitFor();
      assert.equal(await page.getByText('base fixture proposal',{exact:true}).count(),0);
      assert.ok(await page.getByText('fast fixture proposal',{exact:true}).isVisible());
    } finally {releaseDecision();}
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    await page.evaluate(()=>localStorage.setItem('incident-fixture-user-setting','keep me'));
    healthReport = { services: {malformed:'deliberately invalid fixture'} };
    await page.goto(url);
    await page.getByRole('heading',{name:'The portal couldn’t load'}).waitFor();
    await page.getByText('Ref: HM-ACAB',{exact:true}).waitFor();
    const renderCaptures = captured.filter(item=>item.kind==='render_crash');
    assert.equal(renderCaptures.length,1);
    assert.doesNotMatch(JSON.stringify(renderCaptures),/deliberately invalid fixture|\.filter is not a function/);
    healthReport = { services: [] };
    await Promise.all([
      page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame() }),
      page.getByRole('button',{name:'Reload portal'}).click(),
    ]);
    await page.getByRole('heading',{name:'The portal couldn’t load'}).waitFor({state:'hidden'});
    await page.getByRole('button',{name:/Quick Find/}).waitFor();
    assert.equal(await page.evaluate(()=>localStorage.getItem('incident-fixture-user-setting')),'keep me');
    assert.equal(captured.filter(item=>item.kind==='render_crash').length,1);
    assert.deepEqual(writes,[]);
    console.log('PASS Director at ' + width + 'px: health disclosure, crash reference, reload, and existing UX regressions.');
    await page.close();
  }
} finally {
  await browser?.close();
  await new Promise(r => server.close(r));
}
