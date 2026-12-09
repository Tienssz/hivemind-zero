import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const dist = process.env.DIRECTOR_DIST;
const executablePath = process.env.CHROMIUM_EXECUTABLE;
const require = createRequire(import.meta.url);
const portal = 'http://director.fixture.invalid';
const health = 'https://health.fixture.invalid';

test('Health opens a separate first-party browser space without calling shared portal features',
  {skip:!dist || !executablePath}, async () => {
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({executablePath,args:['--no-sandbox']});
    try {
      const context = await browser.newContext({viewport:{width:390,height:844},serviceWorkers:'block'});
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      const requests = [], writes = [];
      await page.route('**/*',async route => {
        const req = route.request(), url = new URL(req.url()), path = url.pathname;
        if (![portal,health].includes(url.origin)) return route.abort();
        if (req.method() !== 'GET') { writes.push(req.url()); return route.abort(); }
        requests.push(req.url());
        if (path === '/api/health/entry') return route.fulfill({json:{url:health}});
        if (url.origin === health && path === '/api/health/session') return route.fulfill({json:{available:true,profile:null}});
        if (path.startsWith('/api/')) return route.fulfill({json:{},status:404});
        if (path === '/' || /^\/assets\/[\w-]+\.(?:js|css)$/.test(path)) {
          const contentType = path === '/' ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/css';
          const asset = path === '/' ? (url.origin === health?'health.html':'index.html'):path.slice(1);
          return route.fulfill({contentType,body:await readFile(join(dist,asset))});
        }
        return route.fulfill({status:404});
      });
      await page.goto(portal);
      await page.getByRole('navigation',{name:'Mobile Navigation'}).getByRole('button',{name:'Health',exact:true}).click();
      const launcher = page.getByRole('link',{name:'Open Health',exact:true});
      await launcher.waitFor();
      assert.equal(await launcher.getAttribute('href'),health+'/');
      assert.ok(!requests.includes(portal+'/api/health/session'));
      await launcher.click();
      await page.getByRole('heading',{name:'Health',exact:true}).waitFor();
      await page.getByRole('button',{name:'Sign in',exact:true}).waitFor();
      assert.deepEqual(requests.filter(s=>s.startsWith(health+'/api/')),[health+'/api/health/session']);
      assert.deepEqual(writes,[]);
      assert.equal(await page.getByRole('navigation',{name:'Mobile Navigation'}).count(),0);
      await page.goto(portal);
      const token = 'i'.repeat(43);
      await page.goto(health + '/#health-setup=' + token);
      await page.getByRole('heading',{name:'Set up your private Health profile',exact:true}).waitFor();
      assert.equal(new URL(page.url()).hash,'');
      assert.equal(await page.getByText('Invitation code',{exact:true}).count(),0);
      assert.ok(requests.every(url => !url.includes(token)));
      assert.deepEqual(writes,[],'Opening the invitation does not send its token or create a profile');

    } finally { await browser.close(); }
  });
