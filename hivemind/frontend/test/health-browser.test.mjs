// Production Vite build only. DIRECTOR_DIST, PLAYWRIGHT_MODULE, CHROMIUM_EXECUTABLE
// configure the fixture; no real Director, credentials, vendor links, or network APIs are used.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const dist = process.env.DIRECTOR_DIST;
const executablePath = process.env.CHROMIUM_EXECUTABLE;
const require = createRequire(import.meta.url);
const origin = 'http://director-health-fixture.invalid';
const ownRows = [
  {kind:'weight',timestamp:'2026-03-16T08:30:00+01:00',value:78.4,source:'withings'},
  {kind:'weight',timestamp:'2026-03-18T08:30:00+01:00',value:77.2,source:'file'},
  {kind:'blood_pressure',timestamp:'2026-03-16T08:35:00+01:00',value:120,secondary:79,pulse:63,source:'withings'},
  {kind:'temperature',timestamp:'2026-03-16T08:35:00+01:00',value:36.4,source:'manual'},
  {kind:'sleep',timestamp:'2026-03-16T08:35:00+01:00',value:462,source:'health_connect'},
];
const sharedRows = [{kind:'weight',timestamp:'2026-03-16T08:30:00+01:00',value:69.9,source:'manual'}];
const csv = 'kind,timestamp,value,secondary,pulse\nweight,2026-03-16T08:30:00+01:00,78.4,,';

async function fixture(page) {
  let profile = null;
  let records = ownRows;
  let kinds = [];
  let connected = true;
  let googleConnected = true;
  const calls = new Map(), hazards = [], unexpectedOrigins = [];
  await page.route('**/*',async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (url.origin !== origin) {
      // The portal's static font resources are not used in this fixture.
      if (/^(?:accounts\.google\.com|account\.withings\.com|example\.invalid)$/.test(url.hostname)) unexpectedOrigins.push(url.hostname);
      return route.abort();
    }
    const json = (body,status = 200) => route.fulfill({ json:body,status });
    if (path.startsWith('/api/health/')) {
      const body = req.postDataJSON();
      calls.set(path,[...(calls.get(path) ?? []),{body,query:url.search,method:req.method()}]);
      if (req.method() !== 'GET') assert.equal(req.headers()['x-hivemind'],'1');
      if (path === '/api/health/entry') return json({url:null});
      if (path === '/api/health/session') return json(profile ? {
        available:true, profile, subjects:[
          {id:'own-fixture',name:'Private Fixture',own:true},{id:'shared-fixture',name:'Shared Fixture',own:false},
        ], peers:[{id:'shared-fixture',name:'Shared Fixture',share_kinds:kinds}],
        providers:{withings:{available:true,connected,last_sync:'2026-03-18T10:00:00+01:00'},google:{available:true,connected:googleConnected}},
      } : {available:true,profile:null});
      if (path === '/api/health/enroll') {
        assert.deepEqual(body,{invite:'x'.repeat(43),password:'fixture private passphrase'});
        profile = {id:'own-fixture',username:'fixture-user',name:'Private Fixture'};
        records = [];
        return json({ok:true});
      }
      if (path === '/api/health/login') {
        if (body.password !== 'fixture-password') return json({detail:'Invalid credentials'},401);
        assert.equal(body.username,'fixture-user');
        profile = {id:'own-fixture',username:'fixture-user',name:'Private Fixture'};
        return json({ok:true});
      }
      if (!profile) return json({},401);
      if (path === '/api/health/logout') { profile = null; return json({ok:true}); }
      if (path === '/api/health/records' && req.method() === 'GET') {
        if (url.searchParams.get('subject') === 'shared-fixture') return json({records:sharedRows});
        if (url.searchParams.get('days') === '7') return json({records:[]});
        return json({records});
      }
      if (path === '/api/health/records' && req.method() === 'POST') {
        assert.deepEqual({...body,timestamp:'fixture'},{kind:'blood_pressure',timestamp:'fixture',value:125,secondary:80,pulse:65});
        assert.match(body.timestamp,/Z$/);
        records=[...records,{...body,source:'manual'}];
        return json({added:1});
      }
      if (path === '/api/health/records' && req.method() === 'DELETE') {
        assert.deepEqual(body,{confirm:true});
        records = []; connected = false;
        return json({ok:true});
      }
      if (path === '/api/health/import') {
        assert.equal(body.text,csv);
        if (!body.commit) return json({count:1,kinds:['weight']});
        records = [...records,{...ownRows[0],source:'file'}];
        return json({added:1});
      }
      if (path === '/api/health/export')
        return route.fulfill({body:'kind,timestamp,value,secondary,pulse,source\n',contentType:'text/csv'});
      if (path === '/api/health/share') { assert.equal(body.peer_id,'shared-fixture'); kinds = body.kinds; return json({ok:true}); }
      if (path === '/api/health/withings/sync') return json({ok:true});
      if (path === '/api/health/google/sync') {
        googleConnected = false;
        return json({},410);
      }
      if (path === '/api/health/google/connect') return json({url:'https://example.invalid/not-a-provider'});
      hazards.push(path);
      return route.abort();
    }
    if (req.method() !== 'GET') { hazards.push(path); return route.abort(); }
    if (path === '/api/status') return json({services:[]});
    if (path.startsWith('/api/')) return json({},404);
    if (path === '/' || /^\/assets\/[\w-]+\.(?:js|css)$/.test(path)) {
      const contentType = path === '/' ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/css';
      return route.fulfill({ contentType,body:await readFile(join(dist,path === '/' ? 'index.html' : path.slice(1))) });
    }
    return route.fulfill({status:404});
  });
  return {calls,hazards,unexpectedOrigins};
}

for (const width of [1440,390]) {
  test('Health privacy, readings, CSV, sharing, and deletion at ' + width + 'px',
    {skip:!dist || !executablePath}, async () => {
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath,args:['--no-sandbox']});
    try {
      const mobile = width === 390;
      const context = await browser.newContext({viewport:{width,height:844},hasTouch:mobile,acceptDownloads:true,serviceWorkers:'block',reducedMotion:'reduce',locale:'en-GB'});
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      const f = await fixture(page);
      await page.goto(mobile ? origin : origin + '/#health');
      if (mobile) await page.getByRole('navigation',{name:'Mobile Navigation'}).getByRole('button',{name:'Health',exact:true}).tap();
      const signIn = page.getByRole('region',{name:'Sign in to your health profile'});
      await signIn.waitFor();
      assert.equal(new URL(page.url()).hash,'');
      assert.equal(f.calls.has('/api/health/records'),false);
      assert.equal(await page.getByText('Shared Fixture',{exact:true}).count(),0);
      await page.getByRole('textbox',{name:'Username',exact:true}).fill('fixture-user');
      await page.getByLabel('Password',{exact:true}).fill('wrong');
      await page.getByRole('button',{name:'Sign in',exact:true}).click();
      await page.getByText('Couldn’t sign in.',{exact:false}).waitFor();
      assert.equal(f.calls.has('/api/health/records'),false);
      await page.getByLabel('Password',{exact:true}).fill('fixture-password');
      await page.getByRole('button',{name:'Sign in',exact:true}).click();
      const weight = page.getByRole('region',{name:'Weight',exact:true});
      const bp = page.getByRole('region',{name:'Blood pressure',exact:true});
      await weight.getByText('77.2',{exact:true}).waitFor();
      assert.match(await weight.innerText(),/CSV import/);
      assert.match(await bp.innerText(),/120\/79[\s\S]*Pulse 63 bpm[\s\S]*Withings/);
      assert.match(await page.getByRole('region',{name:'Thermometer',exact:true}).innerText(),/36\.4[\s\S]*Manual entry/);
      assert.match(await page.getByRole('region',{name:'Sleep',exact:true}).innerText(),/7 h 42 min[\s\S]*Health Connect/);
      await page.getByRole('radio',{name:'7 days',exact:true}).press('Space');
      await page.getByText('No readings in this period.',{exact:false}).waitFor();
      await page.getByRole('radio',{name:'30 days',exact:true}).press('Space');
      await weight.getByText('77.2',{exact:true}).waitFor();
      const subjects = page.getByRole('combobox',{name:'Profile',exact:true});
      await subjects.selectOption('shared-fixture');
      await weight.getByText('69.9',{exact:true}).waitFor();
      assert.equal(await bp.count(),0);
      assert.equal(await page.getByRole('region',{name:'Manage your health data'}).count(),0);
      await subjects.selectOption('own-fixture');
      await weight.getByText('77.2',{exact:true}).waitFor();
      await page.getByText('Data sources and sync',{exact:true}).click();
      await page.getByRole('button',{name:'Sync Withings',exact:true}).click();
      await page.getByText('Sync finished. Refreshing readings.',{exact:true}).waitFor();
      await page.getByRole('button',{name:'Sync Google Health',exact:true}).click();
      await page.getByText('Reconnect Google Health to sync again. Your saved readings are still here.',{exact:true}).waitFor();
      await weight.getByText('77.2',{exact:true}).waitFor();
      await page.getByRole('button',{name:'Connect Google Health',exact:true}).click();
      await page.getByText('Couldn’t open the provider sign-in. Please try again.',{exact:true}).waitFor();
      await page.getByText('Sharing',{exact:true}).click();
      await page.getByRole('checkbox',{name:'Weight',exact:true}).check();
      await page.getByRole('button',{name:'Save sharing',exact:true}).click();
      await page.getByText('Sharing updated for the selected profile.',{exact:true}).waitFor();
      assert.deepEqual(f.calls.get('/api/health/share')[0].body,{peer_id:'shared-fixture',kinds:['weight']});
      await page.getByText('Import, export and delete',{exact:true}).click();
      const upload = page.getByRole('button',{name:'Import CSV',exact:true});
      await upload.click();
      const importer = page.getByRole('dialog',{name:'Import readings'});
      await importer.getByRole('textbox',{name:'CSV text'}).fill(csv);
      await importer.getByRole('button',{name:'Preview import',exact:true}).click();
      await importer.getByText('1 reading ready to import',{exact:true}).waitFor();
      assert.deepEqual(f.calls.get('/api/health/import').map(call => call.body.commit),[false]);
      await importer.getByRole('button',{name:'Import readings',exact:true}).click();
      await page.getByText('1 reading imported.',{exact:true}).waitFor();
      assert.deepEqual(f.calls.get('/api/health/import').map(call => call.body.commit),[false,true]);
      const downloadable = page.waitForEvent('download');
      await page.getByRole('button',{name:'Export CSV',exact:true}).click();
      assert.equal((await downloadable).suggestedFilename(),'health-readings.csv');
      const del = page.getByRole('button',{name:'Delete all readings',exact:true});
      await del.click();
      const confirmation = page.getByRole('dialog',{name:'Delete all your readings?'});
      const cancel = confirmation.getByRole('button',{name:'Cancel',exact:true});
      await cancel.waitFor();
      assert.ok(await cancel.evaluate(el => document.activeElement === el));
      await cancel.press('Enter');
      await confirmation.waitFor({state:'hidden'});
      assert.ok(await del.evaluate(el => document.activeElement === el));
      assert.equal(f.calls.get('/api/health/records').filter(item => item.method === 'DELETE').length,0);
      await del.click();
      await confirmation.getByRole('button',{name:'Delete all readings',exact:true}).click();
      await page.getByText('Stored readings deleted and local provider links disconnected.',{exact:true}).waitFor();
      await page.getByText('No readings in this period.',{exact:false}).waitFor();
      assert.equal(f.calls.get('/api/health/records').filter(item => item.method === 'DELETE').length,1);
      await page.getByRole('button',{name:'Sign out',exact:true}).click();
      await signIn.waitFor();
      assert.equal(await page.getByText('Private Fixture',{exact:true}).count(),0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
      assert.equal(await page.evaluate(() => (JSON.stringify(localStorage) + JSON.stringify(sessionStorage)).includes('Private Fixture')),false);
      assert.deepEqual(f.hazards,[]);
      assert.deepEqual(f.unexpectedOrigins,[]);
    } finally { await browser.close(); }
  });
}

for (const width of [1440,390]) {
  test('Health invitation and first manual reading at ' + width + 'px',
    {skip:!dist || !executablePath}, async () => {
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath,args:['--no-sandbox']});
    try {
      const context = await browser.newContext({viewport:{width,height:844},hasTouch:width === 390,serviceWorkers:'block'});
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      const f = await fixture(page);
      await page.goto(origin + '/#health');
      await page.getByRole('button',{name:'I have a setup invitation'}).click();
      const setup = page.getByRole('region',{name:'Set up your private Health profile'});
      await setup.getByLabel('Invitation code').fill('x'.repeat(43));
      await setup.getByLabel('Choose a passphrase').fill('fixture private passphrase');
      await setup.getByLabel('Confirm passphrase').fill('fixture wrong passphrase');
      await setup.getByRole('button',{name:'Set up Health',exact:true}).click();
      await setup.getByRole('alert').getByText('The passphrases must match.').waitFor();
      assert.equal(f.calls.has('/api/health/enroll'),false);
      await setup.getByLabel('Confirm passphrase').fill('fixture private passphrase');
      await setup.getByRole('button',{name:'Set up Health',exact:true}).click();
      await page.getByText('Your private profile is ready.',{exact:false}).waitFor();
      assert.equal(f.calls.get('/api/health/enroll').length,1);
      await page.getByRole('button',{name:'Import a CSV',exact:true}).waitFor();
      await page.getByRole('button',{name:'Add a reading',exact:true}).click();
      const entry = page.getByRole('dialog',{name:'Add a reading'});
      await entry.getByLabel('Measurement').selectOption('blood_pressure');
      await entry.getByLabel('Systolic (mmHg)',{exact:true}).fill('125');
      await entry.getByLabel('Diastolic (mmHg)',{exact:true}).fill('80');
      await entry.getByLabel('Pulse (bpm, optional)',{exact:true}).fill('65');
      await entry.getByRole('button',{name:'Save reading',exact:true}).click();
      await page.getByText('Reading saved to your private profile.').waitFor();
      await page.getByRole('region',{name:'Blood pressure'}).getByText('125/80',{exact:true}).waitFor();
      assert.deepEqual(f.hazards,[]);
      assert.deepEqual(f.unexpectedOrigins,[]);
    } finally { await browser.close(); }
  });
}
