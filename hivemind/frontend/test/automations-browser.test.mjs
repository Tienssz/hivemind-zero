// Production Vite build + synthetic HTTP handlers. Uses DIRECTOR_DIST,
// PLAYWRIGHT_MODULE and CHROMIUM_EXECUTABLE. Never starts Director or calls HA.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const dist = process.env.DIRECTOR_DIST;
const executablePath = process.env.CHROMIUM_EXECUTABLE;
const require = createRequire(import.meta.url);
const origin = 'http://director-automations-fixture.invalid';
const mockId = 'c0ffeec0ffeec0ffeec0';
const activeId = 'abcdeabcdeabcdeabcde';
const base = {
  name:'Fixture arrival scene', condition:null, cooldown_minutes:0,
  trigger:{kind:'arrival',entity:'person.fixture'},
  actions:[{kind:'scene',entity:'scene.fixture'}],
};

async function fixture(page, {live = false, manualOnly = false} = {}) {
  const calls = new Map(), unknown = [], requested = new Set();
  let releaseRun;
  const untilStopped = new Promise(resolve => { releaseRun = resolve; });
  const rules = manualOnly ? [{...base, name:"Fixture manual", id:activeId, revision:1, trigger:{kind:"manual"}, enabled:false}] : [
    { ...base, name:'Operator fixture', id:activeId, revision:1, enabled:true },
    { ...base, name:'Second enabled fixture', id:'badf0badf0badf0badf0', revision:1, enabled:true },
  ];
  await page.route('**/*',async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (url.origin !== origin) return route.abort();
    const json = (body,status = 200) => route.fulfill({ json:body,status });
    if (req.method() !== 'GET') {
      if (!path.startsWith('/api/automations')) { unknown.push(path); return route.abort(); }
      assert.equal(req.headers()['x-hivemind'],'1');
      const body = req.postDataJSON();
      calls.set(path,[...(calls.get(path) ?? []), body]);
      if (path === '/api/automations' && req.method() === 'POST') {
        const previous = rules.find(rule => rule.id === body.id);
        const saved = { ...body.rule,id:body.id ?? mockId,revision:previous ? previous.revision + 1 : 1,enabled:false };
        if (previous) rules[rules.indexOf(previous)] = saved;
        else rules.push(saved);
        return json(saved);
      }
      if (live && path === '/api/automations/' + activeId + '/run') {
        assert.deepEqual(body,{confirm:true,revision:1});
        await untilStopped;
        return json({ok:false,outcome:'cancelled',executed:1,total:2});
      }
      if (path === '/api/automations/pause-all') {
        assert.deepEqual(body,{confirm:true});
        const paused = rules.filter(rule => rule.enabled).length;
        rules.forEach((rule,index) => { if (rule.enabled) rules[index] = {...rule,enabled:false,revision:rule.revision + 1}; });
        releaseRun();
        return json({paused});
      }
      if (path === '/api/automations/preview') return json({
        matched:true,steps:[{label:'Trigger matched',status:'passed'},{label:'Nothing sent',status:'passed'}],
        actions:body.rule.actions,
      });
      if (path === '/api/automations/import') return json({rules:[base],warnings:['One unsupported group was skipped.']});
      if (path === '/api/automations/' + activeId + '/enabled') {
        assert.deepEqual(body,{enabled:false,revision:1});
        rules[0] = {...rules[0],enabled:false,revision:2};
        return json(rules[0]);
      }
      unknown.push(path);
      return route.abort();
    }
    requested.add(path);
    if (path === '/api/automations') return json({ rules, live_available:live, runner_enabled:live, entities:[
      {entity_id:'scene.fixture',name:'Fixture scene',domain:'scene'},
      {entity_id:'light.fixture',name:'Fixture light',domain:'light'},
      {entity_id:'climate.fixture',name:'Fixture climate',domain:'climate'},
      {entity_id:'person.fixture',name:'Fixture person',domain:'person'},
      {entity_id:'device_tracker.fixture_phone',name:'Fixture phone',domain:'device_tracker'},
    ] });
    if (path === '/api/automations/light-sweep') return json({
      available:false,floors:[{label:'Ground floor'},{label:'First floor'},{label:'Top floor'}],
    });
    if (path === '/api/automations/' + mockId + '/history') return json({runs:[]});
    if (path === '/api/status') return json({services:[]});
    if (path === '/api/climate') return json({available:true,items:[]});
    if (path.startsWith('/api/')) return json({},404);
    if (path === '/' || /^\/assets\/[\w-]+\.(?:js|css)$/.test(path)) {
      const contentType = path === '/' ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/css';
      return route.fulfill({contentType,body:await readFile(join(dist,path === '/' ? 'index.html' : path.slice(1)))});
    }
    return route.fulfill({status:404});
  });
  return { calls,unknown,requested };
}

for (const width of [1440,390]) {
  test('Automations Studio builds, previews, saves and imports safely at ' + width + 'px',
    {skip:!dist || !executablePath}, async () => {
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath,args:['--no-sandbox']});
    try {
      const mobile = width === 390;
      const context = await browser.newContext({viewport:{width,height:844},hasTouch:mobile,serviceWorkers:'block',reducedMotion:'reduce'});
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      const f = await fixture(page);
      await page.goto(origin);
      const studio = page.getByRole('navigation',{name:mobile?'Mobile Navigation':'Primary'}).getByRole('button',{name:'Automations',exact:true});
      await studio.press('Enter');
      await page.getByRole('heading',{name:'Automations',exact:true}).waitFor();
      assert.equal(await studio.getAttribute('aria-current'),'page');
      assert.ok(await page.getByText('Engine offline or draft-only',{exact:true}).isVisible());
      await page.getByText('Hardware diagnostic: Guarded Light Sweep',{exact:true}).click();
      await page.getByRole('button',{name:'Preview sweep',exact:true}).click();
      await page.getByText('Live sweep needs setup.',{exact:true}).waitFor();
      const sweep = page.getByRole('list',{name:'Sweep order'});
      assert.deepEqual((await sweep.getByRole('listitem').allTextContents()).map(text => text.match(/(?:Ground|First|Top) floor/)?.[0]),
        ['Ground floor','First floor','Top floor']);
      assert.ok(f.requested.has('/api/automations/light-sweep'));
      assert.equal(await page.getByRole('button',{name:'Run sweep once',exact:true}).count(),0);
      assert.equal(f.calls.has('/api/automations/light-sweep'),false);
      await page.getByRole('button',{name:'Close preview',exact:true}).click();
      await page.getByRole('button',{name:'New automation',exact:true}).press('Enter');
      const editor = page.getByRole('heading',{name:'New automation',exact:true});
      await editor.waitFor();
      await page.waitForFunction(() => document.activeElement?.textContent === 'New automation');
      await page.getByRole('textbox',{name:'Automation name'}).fill('Fixture evening');
      await page.getByRole('radio',{name:/Schedule/}).click();
      await page.getByLabel('Time',{exact:true}).fill('20:05');
      await page.getByRole('button',{name:'Monday',exact:true}).press('Space');
      assert.equal(await page.getByRole('button',{name:'Monday',exact:true}).getAttribute('aria-pressed'),'false');
      await page.getByRole('button',{name:/Only run inside a time window/}).click();
      await page.getByLabel('Earliest start',{exact:true}).fill('19:00');
      await page.getByLabel('Latest end',{exact:true}).fill('22:00');
      const select = async (label, name) => {
        await page.getByRole('button',{name:label,exact:true}).click();
        await page.getByRole('button',{name,exact:true}).click();
      };
      await select('Room or light','Fixture light');
      await page.getByRole('button',{name:'Add climate',exact:true}).click();
      await select('Climate device','Fixture climate');
      const stepper = page.getByRole('button',{name:'Increase target temperature'});
      await page.getByRole('button',{name:'21°C',exact:true}).click();
      await stepper.click();
      const ordered = page.locator('[data-action-row]');
      const values = () => ordered.evaluateAll(rows => rows.map(row => row.textContent.includes('Fixture climate')?'climate.fixture':'light.fixture'));
      assert.deepEqual(await values(),['light.fixture','climate.fixture']);
      const move = page.getByRole('button',{name:'Move step 2 up'});
      if (mobile) await move.tap();
      else await move.press('Enter');
      assert.deepEqual(await values(),['climate.fixture','light.fixture']);
      await page.getByRole('navigation',{name:mobile?'Mobile Navigation':'Primary'}).getByRole('button',{name:'Home',exact:true}).click();
      await page.getByRole('heading',{name:/Good (morning|afternoon|evening)/}).waitFor();
      await studio.click();
      assert.equal(await page.getByRole('textbox',{name:'Automation name'}).inputValue(),'Fixture evening');
      assert.deepEqual(await values(),['climate.fixture','light.fixture']);
      const dryRun = page.getByRole('button',{name:'Dry run',exact:true});
      await dryRun.click();
      const drySheet = page.getByRole('dialog',{name:'Dry run simulation'});
      await drySheet.getByRole('button',{name:'Run dry run'}).click();
      await drySheet.getByText('This event matches',{exact:true}).waitFor();
      const example = f.calls.get('/api/automations/preview')[0];
      assert.deepEqual(example.event,{kind:'schedule'});
      assert.match(example.at,/Z$/);
      assert.equal(example.rule.trigger.time,'20:05');
      assert.deepEqual(example.rule.condition,{start:'19:00',end:'22:00',timezone:'Europe/Amsterdam'});
      assert.equal(example.rule.actions[0].temperature,21.5);
      assert.equal(f.calls.has('/api/automations'),false,'Simulation did not store anything');
      await page.keyboard.press('Escape');
      assert.ok(await dryRun.evaluate(el => document.activeElement === el));
      await page.getByRole('button',{name:'Save automation',exact:true}).click();
      await page.getByText('Saved.',{exact:true}).waitFor();
      assert.equal(await page.getByRole('button',{name:'Enable live',exact:true}).isDisabled(),true);
      assert.equal(f.calls.get('/api/automations').length,1);
      await page.getByText('Recent run history',{exact:true}).click();
      await page.getByText('No live runs recorded yet. Dry runs never appear here.',{exact:true}).waitFor();

      await page.getByRole('button',{name:/Operator fixture/}).click();
      assert.equal(await page.getByRole('textbox',{name:'Automation name'}).isDisabled(),true);
      await page.getByRole('button',{name:'Pause to edit',exact:true}).click();
      const pause = page.getByRole('dialog',{name:'Pause “Operator fixture”?'});
      const cancel = pause.getByRole('button',{name:'Cancel',exact:true});
      await cancel.waitFor();
      assert.ok(await cancel.evaluate(el => document.activeElement === el));
      assert.equal(f.calls.has('/api/automations/' + activeId + '/enabled'),false);
      await pause.getByRole('button',{name:'Pause automation',exact:true}).click();
      await page.getByText('“Operator fixture” paused.',{exact:true}).waitFor();

      await page.getByRole('button',{name:/Pause all \(/}).click();
      const pauseAll = page.getByRole('dialog',{name:'Pause all live automations?'});
      await pauseAll.getByRole('button',{name:'Cancel',exact:true}).waitFor();
      assert.equal(f.calls.has('/api/automations/pause-all'),false);
      await pauseAll.getByRole('button',{name:'Pause all',exact:true}).click();
      await page.getByText('1 automation paused. Stop requested for active runs.',{exact:true}).waitFor();
      assert.equal(await page.getByRole('button',{name:/Pause all \(/}).count(),0);
      assert.equal(await page.getByRole('textbox',{name:'Automation name'}).inputValue(),'Operator fixture');
      const importer = page.getByRole('button',{name:'Import',exact:true});
      await importer.click();
      const importSheet = page.getByRole('dialog',{name:'Import automations'});
      await importSheet.getByRole('combobox',{name:'Import source'}).selectOption('hue');
      await importSheet.getByRole('textbox',{name:/Export data/}).fill('{"fixture":"safe"}');
      await importSheet.getByRole('button',{name:'Add mapping'}).click();
      await importSheet.getByRole('textbox',{name:'Exported name 1'}).fill('Fixture scene');
      await importSheet.getByRole('textbox',{name:'HA entity 1'}).fill('scene.fixture');
      await importSheet.getByRole('button',{name:'Preview import'}).click();
      await importSheet.getByText('One unsupported group was skipped.',{exact:true}).waitFor();
      assert.deepEqual(f.calls.get('/api/automations/import')[0],{source:'hue',text:'{"fixture":"safe"}',mapping:{'Fixture scene':'scene.fixture'}});
      await importSheet.getByRole('button',{name:'Open draft: Fixture arrival scene'}).click();
      assert.equal(await page.getByRole('textbox',{name:'Automation name'}).inputValue(),'Fixture arrival scene');
      assert.equal(await page.getByRole('radio',{name:/Arrival/}).getAttribute('aria-checked'),'true');
      await page.getByRole('button',{name:'Add another person',exact:true}).click();
      await select('Or arrives 2','Fixture phone');
      await dryRun.click();
      await drySheet.getByLabel('Simulated arrival entity',{exact:true}).fill('device_tracker.fixture_phone');
      await drySheet.getByRole('button',{name:'Run dry run'}).click();
      await drySheet.getByText('This event matches',{exact:true}).waitFor();
      const alternative = f.calls.get('/api/automations/preview').at(-1);
      assert.deepEqual(alternative.rule.trigger,{kind:'arrival',entity:'person.fixture',or_entities:['device_tracker.fixture_phone']});
      assert.deepEqual(alternative.event,{kind:'arrival',entity:'device_tracker.fixture_phone'});
      await page.keyboard.press('Escape');
      assert.equal(f.calls.get('/api/automations').length,1,'Import stages one editable draft, with no writes to the rule collection');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
      assert.deepEqual(f.unknown,[]);
    } finally { await browser.close(); }
  });
}


test('a pending manual run leaves the stop control usable without an armed rule',
  {skip:!dist || !executablePath}, async () => {
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath,args:['--no-sandbox']});
    try {
      const page = await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block',reducedMotion:'reduce'});
      page.setDefaultTimeout(7500);
      const f = await fixture(page,{live:true,manualOnly:true});
      await page.goto(origin);
      await page.getByRole('navigation',{name:'Mobile Navigation'}).getByRole('button',{name:'Automations',exact:true}).click();
      const run = page.getByRole('button',{name:'Run now',exact:true});
      await run.click();
      const approval = page.getByRole('dialog',{name:'Run “Fixture manual” now?'});
      await approval.getByText(/without waiting for the trigger or checking the time window/).waitFor();
      assert.equal(f.calls.has('/api/automations/' + activeId + '/run'),false);
      await approval.getByRole('button',{name:'Run now',exact:true}).click();
      assert.equal(await run.isDisabled(),true);
      await page.getByRole('button',{name:'Stop active runs',exact:true}).click();
      const stop = page.getByRole('dialog',{name:'Pause all live automations?'});
      await stop.getByRole('button',{name:'Pause all',exact:true}).click();
      assert.deepEqual(f.calls.get('/api/automations/pause-all'),[{confirm:true}]);
      assert.deepEqual(f.calls.get('/api/automations/' + activeId + '/run'),[{confirm:true,revision:1}]);
      assert.deepEqual(f.unknown,[]);
      await run.waitFor({state:'visible'});
      await page.waitForFunction(() => !Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'Run now')?.disabled);
    } finally { await browser.close(); }
  });
