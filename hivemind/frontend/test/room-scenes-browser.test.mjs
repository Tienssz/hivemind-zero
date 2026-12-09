// Production Vite build with intercepted local HTTP, never a live HA/Hue server.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const dist = process.env.DIRECTOR_DIST;
const executablePath = process.env.CHROMIUM_EXECUTABLE;
const origin = 'http://director-scenes-fixture.invalid';
const skip = !dist || !executablePath;

async function fixture(page, applyEnabled = true) {
  const events = [], unauthorized = [], studioEvents = [], recipes = [];
  const lights = [
    {id:'light.backyard_string',name:'String lights',available:true,modes:['hs','brightness']},
    {id:'light.backyard_post',name:'Porch post',available:true,modes:['color_temp','brightness'],min_kelvin:2500,max_kelvin:5500},
  ];
  let refreshed = false, fail = true;
  const room = (id,name,scenes) => ({entity_id:id,name,state:'off',brightness_pct:0,scenes});
  const scenes = () => ({available:true,rooms:[
    room('light.backyard','Backyard',[
      {entity_id:'scene.backyard_bright',name:'Bright',room_verified:true},
      {entity_id:'scene.backyard_cancun',name:'Cancún',room_verified:true},
      {entity_id:'scene.backyard_old',name:'Legacy shortcut',room_verified:false},
      ...(refreshed ? [{entity_id:'scene.backyard_winter',name:'Winter Lights',room_verified:true}] : []),
    ]),
    room('light.front','Front yard',[{entity_id:'scene.front_fire',name:'Front only',room_verified:true}]),
  ]});
  await page.route('**/*',async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (url.origin !== origin) return route.abort();
    const json = (body,status = 200) => route.fulfill({ json:body,status });
    if (req.method() === 'POST' && path === '/api/household/hue/scene') {
      events.push(req.postDataJSON());
      assert.equal(req.headers()['x-hivemind'],'1');
      if (fail) { fail = false; return json({detail:'Fixture failure'},409); }
      return json({ok:true});
    }
    if (path === '/api/scene-studio' && req.method() === 'GET') return json({
      available:true,apply_enabled:applyEnabled,rooms:[{id:'light.backyard',name:'Backyard',lights}],
      recipes:[...recipes,{id:'front',revision:1,room_id:'light.front',name:'Not for Backyard',lights:[]}],
    });
    if (path.startsWith('/api/scene-studio/') && req.method() === 'POST') {
      assert.equal(req.headers()['x-hivemind'],'1');
      const body = req.postDataJSON();
      studioEvents.push({path,body});
      if (path.endsWith('/save')) {
        const recipe = {...body,id:'local-scene',revision:1};
        recipes.push(recipe);
        return json({recipe});
      }
      if (path.endsWith('/apply')) return json({ok:true,applied:2});
      if (path.endsWith('/delete')) return json({ok:true});
    }
    if (req.method() !== 'GET') { unauthorized.push(path); return route.abort(); }
    if (path === '/api/status') return json({services:[]});
    if (path === '/api/climate') return json({available:true,items:[]});
    if (path === '/api/unifi/overview') return json({aps:[],clients:[],hue:scenes(),floorplan:{ap_positions:{},light_positions:{},probes:[]}});
    if (path === '/api/household/hue') { refreshed = true; return json(scenes()); }
    if (path.startsWith('/api/')) return json({},404);
    if (path === '/' || /^\/assets\/[\w-]+\.(?:js|css)$/.test(path)) {
      const type = path === '/' ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/css';
      return route.fulfill({contentType:type,body:await readFile(join(dist,path === '/' ? 'index.html' : path.slice(1)))});
    }
    return route.fulfill({status:404});
  });
  return {events,unauthorized,studioEvents};
}

for (const width of [1440,390]) {
  test('Room Scene Browser matches the room and writes only on Apply at ' + width + 'px', {skip}, async () => {
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath,args:['--no-sandbox']});
    try {
      const mobile = width === 390;
      const context = await browser.newContext({viewport:{width,height:844},hasTouch:mobile,serviceWorkers:'block'});
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      const f = await fixture(page);
      await page.goto(origin);
      const opener = page.getByRole('button',{name:'Inspect Backyard',exact:true});
      await opener.press('Enter');
      const room = page.getByRole('dialog',{name:'Backyard'});
      const browse = room.getByRole('button',{name:'Browse Scenes',exact:true});
      assert.ok(await room.getByRole('button',{name:'Legacy shortcut',exact:true}).isVisible());
      if (mobile) await browse.tap(); else await browse.press('Enter');
      const panel = room.getByRole('region',{name:'Saved for Backyard'});
      const search = panel.getByRole('searchbox',{name:'Search saved scenes',exact:true});
      const apply = panel.getByRole('button',{name:'Apply scene',exact:true});
      await search.waitFor();
      assert.ok(await search.evaluate(el => document.activeElement === el));
      assert.equal(await panel.getByRole('radio',{name:'Front only',exact:true}).count(),0);
      assert.equal(await panel.getByRole('radio',{name:'Legacy shortcut',exact:true}).count(),0);
      assert.ok(await apply.isDisabled());
      await search.fill('not present');
      await panel.getByText('No saved scenes match your search.',{exact:true}).waitFor();
      await search.fill('cancun');
      await panel.getByRole('radio',{name:'Cancún',exact:true}).check();
      assert.deepEqual(f.events,[],'Browsing and picking are read-only');
      await apply.click();
      await panel.getByText('Couldn’t confirm the change. Check the lights before trying again.',{exact:true}).waitFor();
      await apply.click();
      await panel.getByText('Sent Cancún to Backyard.',{exact:true}).waitFor();
      assert.deepEqual(f.events,[{entity_id:'scene.backyard_cancun'},{entity_id:'scene.backyard_cancun'}]);
      await search.fill('');
      await panel.getByRole('button',{name:'Refresh scenes',exact:true}).click();
      await panel.getByRole('radio',{name:'Winter Lights',exact:true}).waitFor();
      await panel.getByText('Add more scenes',{exact:true}).click();
      assert.ok(await panel.getByText('Third-party apps work here only', {exact:false}).isVisible());
      await search.press('Escape');
      await panel.waitFor({state:'hidden'});
      assert.ok(await browse.evaluate(el => document.activeElement === el));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true);
      assert.deepEqual(f.unauthorized,[]);
    } finally { await browser.close(); }
  });
}

for (const width of [1440,390]) {
  test('Scene Studio previews, saves, and handles portable JSON without light writes until explicit Apply at '+width+'px', {skip}, async () => {
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath,args:['--no-sandbox']});
    try {
      const mobile = width === 390;
      const context = await browser.newContext({viewport:{width,height:844},hasTouch:mobile,acceptDownloads:true,serviceWorkers:'block'});
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      const f = await fixture(page,!mobile);
      await page.goto(origin);
      await page.getByRole('button',{name:'Inspect Backyard',exact:true}).press('Enter');
      const room = page.getByRole('dialog',{name:'Backyard'});
      const opener = room.getByRole('button',{name:'Scene Studio',exact:true});
      if (mobile) await opener.tap(); else await opener.press('Enter');
      const studio = room.getByRole('region',{name:'Scene Studio',exact:true});
      const focus = studio.getByRole('button',{name:'Focus',exact:true});
      await focus.click();
      assert.equal(await studio.getByRole('button',{name:'Preview Ember Hour',exact:true}).count(),0);
      await studio.getByRole('searchbox',{name:'Find scenes',exact:true}).fill('north');
      assert.equal(await studio.getByRole('button',{name:'Preview North Window',exact:true}).count(),1);
      assert.equal(await studio.getByRole('button',{name:'Not for Backyard',exact:true}).count(),0);
      await studio.getByRole('button',{name:'Preview North Window',exact:true}).click();
      const review = studio.getByRole('region',{name:'Recipe preview',exact:true});
      const apply = review.getByRole('button',{name:'Apply to Backyard',exact:true});
      await review.locator('summary').filter({hasText:'String lights'}).click();
      const slider = review.getByRole('slider',{name:'String lights brightness',exact:true});
      await slider.press('ArrowLeft');
      assert.equal(await slider.inputValue(),'84');
      const name = review.getByRole('textbox',{name:'Recipe name',exact:true});
      await name.fill('Reading outside');
      assert.deepEqual(f.studioEvents,[],'Picking a preset and editing affect nothing');
      assert.ok(await apply.isDisabled());
      const save = review.getByRole('button',{name:'Save recipe',exact:true});
      await save.click();
      await studio.getByText('Saved to Backyard. No lights changed.',{exact:true}).waitFor();
      assert.equal(f.studioEvents[0].body.room_id,'light.backyard');
      assert.deepEqual(f.studioEvents[0].body.lights.map(x=>x.id),['light.backyard_string','light.backyard_post']);
      assert.deepEqual(f.studioEvents.map(x=>x.path),['/api/scene-studio/save']);
      const download = page.waitForEvent('download');
      await review.getByRole('button',{name:'Export JSON',exact:true}).click();
      const exported = JSON.parse(await readFile(await (await download).path(),'utf8'));
      assert.equal(exported.name,'Reading outside');
      assert.equal(exported.settings[0].brightness,84);
      assert.ok(!JSON.stringify(exported).includes('light.backyard'),'Portable JSON excludes source room and device IDs');
      if (mobile) {
        assert.ok(await apply.isDisabled());
        await studio.getByText('Applying is disabled here.',{exact:false}).waitFor();
      } else {
        await apply.click();
        await studio.getByText('Sent Reading outside to Backyard (2 lights).',{exact:true}).waitFor();
        assert.deepEqual(f.studioEvents[1],{path:'/api/scene-studio/apply',body:{id:'local-scene',revision:1}});
      }
      const file = studio.locator('input[type=file]');
      await file.setInputFiles({name:'invalid.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({...exported,url:'https://invalid.example'}))});
      await studio.getByRole('alert').getByText('This is not a supported Hivemind scene file.',{exact:true}).waitFor();
      await file.setInputFiles({name:'scene.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({...exported,name:'Imported scene'}))});
      await review.getByText('File settings are mapped to the lights below in order.',{exact:false}).waitFor();
      assert.equal(await name.inputValue(),'Imported scene');
      assert.ok(await apply.isDisabled());
      assert.equal(f.studioEvents.length,mobile?1:2);
      assert.deepEqual(f.events,[]);
      assert.deepEqual(f.unauthorized,[]);
      await name.press('Escape');
      await studio.waitFor({state:'hidden'});
      assert.ok(await opener.evaluate(el=>document.activeElement===el));
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true);
    } finally {await browser.close();}
  });
}
