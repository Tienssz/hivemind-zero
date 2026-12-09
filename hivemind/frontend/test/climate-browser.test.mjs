// Run against a Vite build with fixture-only Playwright (no server or real browser network).
// DIRECTOR_DIST=... PLAYWRIGHT_MODULE=... CHROMIUM_EXECUTABLE=... node --test test/climate-browser.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const dist = process.env.DIRECTOR_DIST;
const executablePath = process.env.CHROMIUM_EXECUTABLE;
const require = createRequire(import.meta.url);
const origin = 'http://director-climate-fixture.invalid';

function device(value) {
  return {
    entity_id:'climate.test_air', name:'Fixture Air Conditioner', room_id:'living_room',
    available:true, state:'cool', modes:['off','cool','heat','fan_only','heat_cool'],
    target_temperature:20, can_set_temperature:true, current_temperature:21.5,
    min_temp:18, max_temp:22, target_temp_step:0.5, unit:'°C',
    fan_mode:'auto', fan_modes:['auto','low','high'], indoor_temperature:{value:22.2,unit:'°C'},
    outdoor_temperature:{value:5.7,unit:'°C'}, energy:{value:0,unit:'kWh'}, ...value,
  };
}

async function fixture(page) {
  const air = device();
  const heat = device({
    entity_id:'climate.test_thermostat', name:'Fixture Thermostat', room_id:'unmapped_area',
    state:'heat', modes:['off','heat'], target_temperature:19, min_temp:5, max_temp:35, target_temp_step:1,
    fan_mode:null, fan_modes:[], indoor_temperature:null, outdoor_temperature:null, energy:null,
  });
  const third = device({
    entity_id:'climate.test_radiator', name:'Fixture Radiator', room_id:'kitchen',
    available:false, state:'unavailable',
  });
  const askCommands = [], confirmed = [];
  const proposal = {id:'fixture-proposal', tool:'climate.set', status:'pending',
    args:{entity_id:air.entity_id, temperature:21.5}, summary:'Set Fixture Air Conditioner to 21.5°C'};
  const posts = [];
  const hazards = [];
  const controls = { online:true, failMode:true, failFan:true, writes:posts, hazards, askCommands, confirmed };
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    const json = (body, status = 200) => route.fulfill({ json:body, status });
    if (req.method() === 'POST' && path === '/api/climate/set') {
      const body = req.postDataJSON();
      posts.push(body);
      assert.equal(req.headers()['x-hivemind'], '1');
      const target = body.entity_id === air.entity_id ? air : body.entity_id === heat.entity_id ? heat : null;
      assert.ok(target, 'Never mutate unavailable radiator');
      if (body.mode && controls.failMode) {
        controls.failMode = false;
        return json({ detail:'the upstream service failed' }, 409);
      }
      if (body.fan_mode && controls.failFan) {
        controls.failFan = false;
        return json({ detail:'the upstream service failed' }, 409);
      }
      if (body.temperature !== undefined) target.target_temperature = body.temperature;
      if (body.fan_mode) target.fan_mode = body.fan_mode;
      if (body.mode) {
        target.state = body.mode;
        target.can_set_fan_mode = body.mode !== 'off';
        target.can_set_temperature = ['heat','cool'].includes(body.mode);
        target.target_low = body.mode === 'heat_cool' ? 18 : null;
        target.target_high = body.mode === 'heat_cool' ? 22 : null;
      }
      return json({ok:true});
    }
    if (req.method() === 'POST' && path === '/api/chat/stream') {
      askCommands.push(req.postDataJSON().message);
      assert.equal(req.headers()['x-hivemind'],'1');
      const reply = proposal.summary + '. Confirm or cancel below. Nothing has changed yet.';
      const newline = String.fromCharCode(10);
      const event = (type, payload) => ['event: ' + type, 'data: ' + JSON.stringify(payload), '', ''].join(newline);
      return route.fulfill({ contentType:'text/event-stream',
        body:event('action_proposal',proposal) + event('delta',{text:reply}) +
          event('done',{conversation_id:'fixture-chat',reply,action_proposal:proposal}) });
    }
    if (req.method() === 'POST' && path === '/api/chat/actions/fixture-proposal/confirm') {
      assert.equal(req.headers()['x-hivemind'],'1');
      confirmed.push(proposal.id);
      return json({...proposal,status:'executed'});
    }
    if (req.method() !== 'GET') {
      hazards.push(path);
      return route.abort();
    }
    if (path === '/api/conversations') return json({items:[{id:'fixture-chat',title:'Fixture Chat'}]});
    if (path === '/api/chat') return json({items:[],conversation:{id:'fixture-chat',title:'Fixture Chat'}});
    if (path === '/api/climate') return json(controls.online ? {available:true,items:[air,heat,third]} : {available:false,items:[]});
    if (path === '/api/status') return json({services:[]});
    if (path === '/api/heartbeat') return json({history:[]});
    if (path.startsWith('/api/')) return json({},404);
    if (path === '/' || /^\/assets\/[\w-]+\.(?:js|css)$/.test(path)) {
      const contentType = path === '/' ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/css';
      return route.fulfill({body:await readFile(join(dist, path === '/' ? 'index.html' : path.slice(1))), contentType});
    }
    return route.fulfill({status:404});
  });
  return controls;
}

for (const width of [1440,390]) {
  test('Director climate glance, edits, and unavailable states at ' + width + 'px',
    {skip:!dist || !executablePath}, async () => {
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath,args:['--no-sandbox']});
    try {
      const mobile = width === 390;
      const context = await browser.newContext({viewport:{width,height:844},hasTouch:mobile,serviceWorkers:'block',locale:'en-GB'});
      const page = await context.newPage();
      const f = await fixture(page);
      page.setDefaultTimeout(10000);
      await page.goto(origin);
      const badge = page.getByRole('button',{name:'Living Room climate: 22.2°C'});
      await badge.waitFor();
      assert.equal(await page.getByRole('button',{name:/unmapped area climate/i}).count(),0);
      assert.equal(f.writes.length,0);
      const rect = await badge.boundingBox();
      assert.ok(rect && rect.width >= 24 && rect.height >= 24);
      if (mobile) await badge.tap();
      else await badge.press('Enter');
      const sheet = page.getByRole('dialog',{name:'Climate'});
      const close = sheet.getByRole('button',{name:'Close',exact:true});
      const picker = sheet.getByRole('combobox',{name:'Climate device'});
      const fan = sheet.getByRole('combobox',{name:'Fan mode'});
      const target = sheet.getByRole('status',{name:'Target temperature'});
      const apply = sheet.getByRole('button',{name:'Apply',exact:true});
      const increase = sheet.getByRole('button',{name:'Raise target temperature'});
      await close.waitFor();
      assert.ok(await close.evaluate(el => document.activeElement === el));
      assert.equal(await picker.inputValue(),'climate.test_air');
      assert.match(await sheet.innerText(),/22\.2°C[\s\S]*5\.7°C[\s\S]*0 kWh/);
      assert.equal(await target.innerText(),'20°C');
      await increase.click();
      assert.equal(await target.innerText(),'20.5°C');
      assert.equal(f.writes.length,0,'Step controls only stage a change');
      await apply.click();
      await sheet.getByText('Request sent.',{exact:false}).waitFor();
      await page.waitForFunction(() => !document.body.innerText.includes('Not sent yet.'));
      await fan.selectOption('low');
      await sheet.getByText('Change couldn’t be confirmed. Check the current setting before retrying.').waitFor();
      assert.equal(await fan.inputValue(),'auto','Failed fan request rolls back to device state');
      await fan.selectOption('low');
      await page.waitForFunction(() => document.querySelector('select[aria-label="Fan mode"]')?.value === 'low');
      const dualMode = sheet.getByRole('button',{name:'Heat / Cool',exact:true});
      await dualMode.click();
      await sheet.getByText('Change couldn’t be confirmed. Check the current setting before retrying.').waitFor();
      assert.equal(await dualMode.getAttribute('aria-pressed'),'false','Failed request does not change mode');
      await dualMode.click();
      await sheet.getByText('Range shown from Home Assistant.').waitFor();
      assert.match(await sheet.innerText(),/18°C to 22°C/);
      assert.equal(await apply.count(),0,'Range-only mode cannot submit a single target');
      assert.deepEqual(f.writes,[
        {entity_id:'climate.test_air',temperature:20.5},
        {entity_id:'climate.test_air',fan_mode:'low'},
        {entity_id:'climate.test_air',fan_mode:'low'},
        {entity_id:'climate.test_air',mode:'heat_cool'},
        {entity_id:'climate.test_air',mode:'heat_cool'},
      ]);
      await sheet.getByRole('button',{name:'Off',exact:true}).click();
      await sheet.getByText('Select an active HVAC mode to adjust the fan.').waitFor();
      assert.equal(await fan.isDisabled(),true);
      assert.equal(await fan.getByRole('option',{name:'Low',exact:true}).count(),1);
      await picker.selectOption('climate.test_thermostat');
      assert.equal(await fan.count(),0,'No fan capability on this thermostat');
      await increase.click();
      assert.equal(await target.innerText(),'20°C','Uses the supported device-native step');
      await picker.selectOption('climate.test_radiator');
      await sheet.getByText('Device unavailable. Controls are paused.').waitFor();
      assert.equal(await increase.count(),0);
      await page.keyboard.press('Escape');
      await sheet.waitFor({state:'hidden'});
      assert.ok(await badge.evaluate(el => document.activeElement === el));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

      f.online = false;
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.getByRole('button',{name:'Living Room climate: Unavailable'}).waitFor();
      await page.reload();
      const header = page.getByRole('button',{name:'Climate',exact:true});
      await header.click();
      await sheet.getByText('Climate unavailable',{exact:true}).waitFor();
      assert.equal(await picker.count(),0);
      f.online = true;
      await sheet.getByRole('button',{name:'Retry'}).click();
      await picker.waitFor();
      assert.deepEqual(f.hazards, []);
      assert.equal(f.writes.length,6);

      await page.keyboard.press('Escape');
      await sheet.waitFor({state:'hidden'});
      await page.getByRole('navigation',{name:mobile?'Mobile Navigation':'Primary'}).getByRole('button',{name:'Ask',exact:true}).click();
      const input = page.getByPlaceholder('Ask anything or control your home...');
      await page.getByText('Live smart-home control, memory recall, and deep Layer 2 escalation.',{exact:true}).waitFor();
      await input.fill('Set Fixture Air Conditioner to 21.5°C');
      await page.getByRole('button',{name:'Send',exact:true}).click();
      const confirm = page.getByRole('button',{name:'Confirm',exact:true});
      await confirm.waitFor();
      assert.deepEqual(f.askCommands,['Set Fixture Air Conditioner to 21.5°C']);
      assert.deepEqual(f.confirmed,[],'A chat turn by itself must not confirm a climate action');
      assert.equal(f.writes.length,6,'No direct climate write during Ask');
      await confirm.click();
      await page.getByText('Climate request sent to Home Assistant',{exact:true}).waitFor();
      assert.deepEqual(f.confirmed,['fixture-proposal']);
      assert.deepEqual(f.hazards, []);

    } finally { await browser.close(); }
  });
}
