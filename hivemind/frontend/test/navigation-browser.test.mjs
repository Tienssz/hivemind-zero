// Playwright/Chromium fixture only. Configure DIRECTOR_DIST, PLAYWRIGHT_MODULE and CHROMIUM_EXECUTABLE.
// DIRECTOR_NAV_BASELINE=1 enables measurements against the pre-split build without new-behavior checks.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';

const dist = process.env.DIRECTOR_DIST;
const executablePath = process.env.CHROMIUM_EXECUTABLE;
const baseline = process.env.DIRECTOR_NAV_BASELINE === '1';
const require = createRequire(import.meta.url);
const origin = 'http://director-navigation-fixture.invalid';
const skip = !dist || !executablePath;

async function fixture(page, {failAsk = false, lighting = false} = {}) {
  const javascript = new Map(), api = [], forbidden = [];
  await page.addInitScript(() => {
    window.fixtureCommits = 0;
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber:true, inject:() => 1,
      onCommitFiberRoot: () => { window.fixtureCommits++; },
      onCommitFiberUnmount: () => {},
    };
  });
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    const json = (body, status = 200) => route.fulfill({ json:body, status });
    if (req.method() === 'POST' && path === '/api/incidents') return json({code:'HM-1234'});
    if (req.method() !== 'GET') { forbidden.push(path); return route.abort(); }
    if (path.startsWith('/api/')) {
      api.push(path);
      if (path === '/api/status') return json({services:[{name:'Mock',ok:true}]});
      if (path === '/api/heartbeat') return json({history:[]});
      if (path === '/api/unifi/overview') {
        return json({
          aps:[],clients:[],
          hue:{rooms:lighting ? [{entity_id:'light.fixture',name:'Fixture Room',state:'off'}] : []},
          floorplan:{ap_positions:{},light_positions:lighting ? {'light.fixture':{floor:'bg',x:54,y:38}} : {},probes:[]},
        });
      }
      if (path === '/api/climate') return json({available:true,items:[]});
      if (path === '/api/cameras') return json({go2rtc:{online:false,streams:{}},ha_cameras:[]});
      if (path === '/api/conversations') return json({items:[{id:'one',title:'Fixture Thread'}]});
      if (path === '/api/chat') return json({items:[],conversation:{id:'one', title:'Fixture Thread'}});
      return json({items:[]});
    }
    if (path === '/' || /^\/assets\/[\w-]+\.(?:js|css)$/.test(path)) {
      if (failAsk && /^\/assets\/AskView-/.test(path)) return route.fulfill({status:404});
      const body = await readFile(join(dist, path === '/' ? 'index.html' : path.slice(1)));
      const contentType = path === '/' ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/css';
      if (path.endsWith('.js')) javascript.set(path, { bytes:body.length,gzip:gzipSync(body).length });
      return route.fulfill({body,contentType});
    }
    return route.fulfill({status:404});
  });
  return {javascript,api,forbidden};
}

function sums(js) {
  return [...js.values()].reduce((acc,file) => ({
    bytes:acc.bytes+file.bytes,gzip:acc.gzip+file.gzip,
  }), {bytes:0,gzip:0});
}

for (const width of [1440,390]) {
  test('Director cold Home and route/focus behavior at ' + width + 'px', {skip}, async () => {
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath,args:['--no-sandbox']});
    try {
      const mobile = width === 390;
      const context = await browser.newContext({viewport:{width,height:844},hasTouch:mobile,serviceWorkers:'block'});
      const page = await context.newPage();
      page.setDefaultTimeout(4500);
      await page.clock.install();
      const f = await fixture(page);
      await page.goto(origin);
      const nav = page.getByRole('navigation',{name:mobile?'Mobile Navigation':'Primary'});
      const home = nav.getByRole('button',{name:'Home',exact:true});
      const ask = nav.getByRole('button',{name:'Ask',exact:true});
      await page.getByRole('heading',{name:/Good (morning|afternoon|evening)/}).waitFor();
      await page.waitForLoadState('networkidle');
      const cold = {files:[...f.javascript.keys()],...sums(f.javascript),api:[...f.api]};
      if (!baseline) {
        assert.ok(!cold.files.some(file => /(?:AskView|MemoryView|SystemView)/.test(file)), 'Do not fetch secondary routes on Home');
        assert.ok(!cold.api.includes('/api/household/summary'));
        assert.ok(!cold.api.includes('/api/heartbeat'));
        assert.equal(await home.getAttribute('aria-current'),'page');
      }
      const commits = () => page.evaluate(() => window.fixtureCommits);
      const beforePoll = await commits();
      const beforePollReads = f.api.length;
      const status = page.waitForResponse(origin + '/api/status');
      const unifi = page.waitForResponse(origin + '/api/unifi/overview');
      await page.clock.fastForward(16000);
      await Promise.all([status, unifi]);
      await page.waitForLoadState('networkidle');
      const polling = {requests:f.api.slice(beforePollReads),commits:(await commits())-beforePoll};
      assert.deepEqual([...polling.requests].sort(), ['/api/status','/api/unifi/overview']);
      console.log(JSON.stringify({width,cold,polling}));
      if (!baseline) assert.ok(polling.commits <= 1,'Identical polling should not commit on every read');
      const immediateHomeJs = new Set(f.javascript.keys());
      await ask.press('Enter');
      await page.getByRole('heading',{name:'Fixture Thread'}).waitFor();
      const firstRoute = {files:[...f.javascript.keys()].filter(file => !immediateHomeJs.has(file))};
      if (!baseline) {
        assert.ok(firstRoute.files.some(file => /AskView-/.test(file)));
        assert.ok(!firstRoute.files.some(file => /(?:MemoryView|SystemView)-/.test(file)));
        assert.equal(await ask.getAttribute('aria-current'),'page');
        assert.ok(await ask.evaluate(el => document.activeElement === el));
      }
      await nav.getByRole('button',{name:'Memory',exact:true}).press('Enter');
      const memoryTab = page.getByRole('tab',{name:'Memories',exact:true});
      if ((await memoryTab.count()) === 0) await memoryTab.waitFor();
      await memoryTab.focus();
      await page.keyboard.press('ArrowRight');
      const graph = page.getByRole('tab',{name:/graph/i});
      assert.ok(await graph.evaluate(el => document.activeElement === el));
      assert.equal(await graph.getAttribute('aria-selected'),'false');
      await page.keyboard.press('Enter');
      assert.equal(await graph.getAttribute('aria-selected'),'true');
      await nav.getByRole('button',{name:'System',exact:true}).press('Enter');
      const health = page.getByRole('tab',{name:'Health',exact:true});
      await health.waitFor();
      await health.focus();
      await page.keyboard.press('End');
      const preferences = page.getByRole('tab',{name:'Endpoints',exact:true});
      assert.ok(await preferences.evaluate(el => document.activeElement === el));
      await page.keyboard.press('Enter');
      assert.equal(await preferences.getAttribute('aria-selected'),'true');
      assert.deepEqual(f.forbidden, []);
      console.log(JSON.stringify({width,firstRoute,allRoutes:[...f.javascript.keys()] }));
    } finally { await browser.close(); }
  });
}

test('A missing route chunk keeps navigation recoverable and reports a reference', {skip:skip || baseline}, async () => {
  const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({executablePath,args:['--no-sandbox']});
  try {
    const context = await browser.newContext({serviceWorkers:'block'});
    const page = await context.newPage();
    await fixture(page,{failAsk:true});
    await page.goto(origin);
    const nav = page.getByRole('navigation',{name:'Primary'});
    await nav.getByRole('button',{name:'Ask',exact:true}).press('Enter');
    await page.getByRole('heading',{name:'Couldn’t load Ask'}).waitFor();
    await page.getByText('Ref: HM-1234',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Back to Home'}).press('Enter');
    await page.getByRole('heading',{name:/Good (morning|afternoon|evening)/}).waitFor();
    assert.ok(await nav.getByRole('button',{name:'Home',exact:true}).evaluate(el => document.activeElement === el));
  } finally { await browser.close(); }
});

test('Keyboard lighting pin, sheet focus, and on-demand StandBy heartbeat', {skip:skip || baseline}, async () => {
  const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
  const browser = await chromium.launch({executablePath,args:['--no-sandbox']});
  try {
    const context = await browser.newContext({viewport:{width:1440,height:844},serviceWorkers:'block'});
    const page = await context.newPage();
    page.setDefaultTimeout(4500);
    const f = await fixture(page,{lighting:true});
    await page.goto(origin);
    const pin = page.getByRole('button',{name:'Inspect Fixture Room lighting'});
    await pin.press('Space');
    const sheet = page.getByRole('dialog',{name:'Fixture Room'});
    const close = sheet.getByRole('button',{name:'Close',exact:true});
    await close.waitFor();
    assert.ok(await close.evaluate(el => document.activeElement === el));
    await page.keyboard.press('Escape');
    await sheet.waitFor({state:'hidden'});
    assert.ok(await pin.evaluate(el => document.activeElement === el));
    assert.equal(await pin.evaluate(el => getComputedStyle(el).outlineStyle),'solid');
    const quickFind = page.getByRole('button',{name:/Quick Find/});
    await quickFind.press('Enter');
    const search = page.getByRole('textbox',{name:'Search commands'});
    await search.waitFor();
    assert.equal(await search.evaluate(el => getComputedStyle(el,'::placeholder').color),'rgb(144, 151, 166)');
    await page.keyboard.press('Escape');
    assert.ok(await quickFind.evaluate(el => document.activeElement === el));
    assert.equal(f.api.includes('/api/heartbeat'),false);
    const standby = page.getByRole('button',{name:'StandBy',exact:true});
    const pulse = page.waitForRequest(origin + '/api/heartbeat');
    await standby.press('Enter');
    await pulse;
    await page.keyboard.press('Escape');
    assert.ok(await standby.evaluate(el => document.activeElement === el));
    assert.deepEqual(f.forbidden, []);
  } finally { await browser.close(); }
});
