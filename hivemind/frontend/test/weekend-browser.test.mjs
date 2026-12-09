// Run against a Vite build with fixture-only Playwright (no server or real browser network).
// DIRECTOR_DIST=... PLAYWRIGHT_MODULE=... CHROMIUM_EXECUTABLE=... node --test test/weekend-browser.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const dist = process.env.DIRECTOR_DIST;
const executablePath = process.env.CHROMIUM_EXECUTABLE;
const require = createRequire(import.meta.url);
const origin = 'http://director-fixture.invalid';
const privateMarker = 'person@example.invalid?token=short-secret';

async function fixture(page) {
  const conversations = [{id:'first',title:'Fixture One'}, {id:'second',title:'Fixture Two'}];
  const deletions = [], reports = [], history = [], unexpectedWrites = [];
  let failOnce = true;
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    const json = (body, status = 200) => route.fulfill({ json:body, status });
    if (req.method() === 'POST' && path === '/api/incidents') {
      reports.push(req.postDataJSON());
      return json({code:'HM-ABCD'});
    }
    if (req.method() === 'DELETE' && /^\/api\/conversations\/(?:first|second)$/.test(path)) {
      const id = path.split('/').at(-1);
      deletions.push(id);
      assert.equal(req.headers()['x-hivemind'], '1');
      await delay(120);
      if (failOnce) {
        failOnce = false;
        return json({detail:'Mock deletion failure'}, 409);
      }
      conversations.splice(conversations.findIndex(item => item.id === id), 1);
      return json({ok:true});
    }
    if (req.method() !== 'GET') {
      unexpectedWrites.push(path);
      return route.abort();
    }
    if (path === '/api/conversations') return json({items:conversations});
    if (path === '/api/chat') {
      const cid = url.searchParams.get('conversation_id');
      history.push(cid);
      return json({items:[],conversation:conversations.find(item => item.id === cid)});
    }
    if (path === '/api/status') return json({services:[]});
    if (path === '/api/heartbeat') return json({history:[]});
    if (path === '/api/incidents') return json({items:[]});
    if (path.startsWith('/api/')) return json({}, 404);
    if (path === '/' || /^\/assets\/[\w-]+\.(?:js|css)$/.test(path)) {
      const contentType = path === '/' ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/css';
      return route.fulfill({body:await readFile(join(dist, path === '/' ? 'index.html' : path.slice(1))), contentType});
    }
    return route.fulfill({status:404});
  });
  return {deletions, reports, history, unexpectedWrites};
}

function waitForReadyThread(page, name) {
  return page.getByRole('heading', {name, exact:true}).waitFor();
}

function assertDiagnostics(report, kind, message) {
  assert.equal(report.kind, kind);
  assert.equal(report.error_name, 'TypeError');
  assert.equal(report.error_message, message);
  assert.ok(report.error_message.length <= 140);
  assert.ok(!JSON.stringify(report).includes(privateMarker));
}

for (const width of [1440,390]) {
  test('Director weekend controls and diagnostics at ' + width + 'px',
    {skip:!dist || !executablePath}, async () => {
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath, args:['--no-sandbox']});
    try {
      const mobile = width === 390;
      const context = await browser.newContext({viewport:{width,height:900}, hasTouch:mobile, serviceWorkers:'block'});
      const page = await context.newPage();
      const f = await fixture(page);
      await page.goto(origin);
      await page.getByRole('navigation', {name:mobile ? 'Mobile Navigation' : 'Primary'}).getByRole('button', {name:'Ask', exact:true}).click();
      await waitForReadyThread(page, 'Fixture One');
      const draft = page.getByPlaceholder('Ask anything or control your home...');
      await draft.fill('keep this fixture draft');
      const opener = page.getByRole('button', {name:'Delete conversation: Fixture One', exact:true});
      const showThreads = () => page.getByRole('button', {name:'Open conversations'}).click();
      if (mobile) await showThreads();
      await opener.click();
      const dialog = page.getByRole('dialog', {name:'Delete this conversation?'});
      const cancel = dialog.getByRole('button', {name:'Cancel'});
      const confirm = dialog.getByRole('button', {name:'Delete conversation', exact:true});
      assert.ok(await cancel.evaluate(el => document.activeElement === el));
      assert.equal(f.deletions.length, 0);
      assert.match(await dialog.innerText(), /Fixture One.*permanently deleted/s);
      await page.keyboard.press('Tab');
      assert.ok(await confirm.evaluate(el => document.activeElement === el));
      for (let i=0;i<4;i++) {
        await page.keyboard.press('Tab');
        assert.equal(await dialog.evaluate(el => el.contains(document.activeElement) ||
          document.activeElement === document.body), true);
      }
      await page.keyboard.press('Escape');
      await dialog.waitFor({state:'hidden'});
      assert.ok(await opener.evaluate(el => document.activeElement === el));
      assert.equal(f.deletions.length, 0);
      await opener.click();
      await cancel.press('Enter');
      await dialog.waitFor({state:'hidden'});
      assert.equal(f.deletions.length, 0);
      await opener.click();
      await confirm.click();
      await dialog.getByText('Couldn’t delete this conversation. Try again.').waitFor();
      assert.deepEqual(f.deletions, ['first']);
      assert.equal(await draft.inputValue(), 'keep this fixture draft');
      await confirm.evaluate(el => { el.click(); el.click(); });
      await dialog.waitFor({state:'hidden'});
      await waitForReadyThread(page, 'Fixture Two');
      assert.equal(await page.getByRole('heading', {name:'Fixture Two'}).evaluate(el => document.activeElement === el), true);
      assert.deepEqual(f.deletions, ['first','first']);
      assert.equal(await draft.inputValue(), 'keep this fixture draft');
      if (mobile) await showThreads();
      await page.getByRole('button', {name:'Delete conversation: Fixture Two'}).click();
      await confirm.click();
      await waitForReadyThread(page, 'Hivemind');
      assert.deepEqual(f.deletions, ['first','first','second']);
      assert.ok(f.history.every(Boolean), 'Never fetch default chat (it can create a thread)');
      assert.deepEqual(f.unexpectedWrites, []);

      const scriptCrash = page.waitForRequest(req => req.method() === 'POST' && req.postDataJSON()?.kind === 'unhandled_error');
      await page.evaluate(marker => setTimeout(() => { throw new TypeError('Cannot read properties of undefined (reading ' + marker + ')'); }, 0), privateMarker);
      assertDiagnostics((await scriptCrash).postDataJSON(), 'unhandled_error', 'Cannot read a property of undefined');

      const unknownCrash = page.waitForRequest(req => req.method() === 'POST' && req.postDataJSON()?.error_name === 'UnknownError');
      await page.evaluate(marker => setTimeout(() => {
        const error = new Error(marker);
        error.name = marker;
        throw error;
      }, 0), privateMarker);
      const unknownReport = (await unknownCrash).postDataJSON();
      assert.equal(unknownReport.error_message, 'Unclassified client exception');
      assert.ok(!JSON.stringify(unknownReport).includes(privateMarker));

      const reactFault = page.waitForRequest(req => req.method() === 'POST' && req.postDataJSON()?.error_message?.startsWith('React '));
      await page.evaluate(marker => setTimeout(() => {
        throw new Error('Minified React error #310; visit https://react.dev/errors/310?args[]=' + marker);
      }, 0), privateMarker);
      const reactReport = (await reactFault).postDataJSON();
      assert.equal(reactReport.error_name, 'Error');
      assert.equal(reactReport.error_message, 'React rendered more hooks than expected');
      assert.ok(!JSON.stringify(reactReport).includes(privateMarker));

      const crashPage = await context.newPage();
      const c = await fixture(crashPage);
      await crashPage.addInitScript(() => {
        if (sessionStorage.getItem('fixture-injected')) return;
        sessionStorage.setItem('fixture-injected','1');
        localStorage.setItem('hivemind.swr.v2', JSON.stringify({status:{services:[null]}}));
        localStorage.setItem('unrelated','preserved');
      });
      await crashPage.goto(origin);
      await crashPage.getByText('Ref: HM-ABCD', {exact:true}).waitFor();
      assertDiagnostics(c.reports.find(report => report.kind === 'render_crash'), 'render_crash', 'Cannot read a property of null');
      await crashPage.getByRole('button', {name:'Reload portal'}).click();
      await crashPage.getByRole('navigation', {name:mobile ? 'Mobile Navigation' : 'Primary'}).waitFor();
      assert.equal(await crashPage.evaluate(() => localStorage.getItem('unrelated')), 'preserved');
      assert.deepEqual(c.unexpectedWrites, []);
    } finally { await browser.close(); }
  });
}
