import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { launchBrowser } from '../browser-smoke/bootstrap.mjs';
import { isHydrated, pages } from './pages.mjs';

/**
 * @typedef {import('playwright').Page} BrowserPage
 * @typedef {import('./pages.mjs').Hydration} Hydration
 * @typedef {import('./pages.mjs').Page} DocumentPage
 * @typedef {{init(shared:object): Promise<void>, get(name:string):Promise<() => object>}} Container
 */

/**
 * Each visit gets a cold cache. Count actual requests as well as downloaded
 * bytes: an unsuccessful script fetch must not look like a zero-JS page.
 * @param {BrowserPage} tab
 * @param {string} baseURL
 * @param {DocumentPage} document
 * @param {Hydration} hydration
 */
async function visit(tab, baseURL, document, hydration) {
  /** @type {string[]} */
  const errors = [];
  /** @type {import('playwright').Request[]} */
  const scripts = [];
  tab.on('pageerror', error => errors.push(error.message));
  tab.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  tab.on('request', request => {
    if (request.resourceType() === 'script') scripts.push(request);
  });
  const response = await tab.goto(new URL(document.path, baseURL).href, {
    waitUntil: 'networkidle',
  });
  assert.equal(response?.status(), 200);
  assert.equal(await tab.locator('main h1').innerText(), document.heading);
  assert.equal(await tab.title(), document.title);
  assert.equal(await tab.locator('html').getAttribute('lang'), document.lang);
  assert.equal(
    await tab
      .locator('main.static-site')
      .evaluate(element =>
        getComputedStyle(element).getPropertyValue('--website-accent').trim(),
      ),
    '#186545',
  );
  const hydrated = isHydrated(document, hydration);
  const counter = tab.getByTestId('counter');
  await counter.click();
  if (hydrated) await tab.getByRole('button', { name: '1' }).waitFor();
  assert.equal(await counter.innerText(), hydrated ? '1' : '0');
  assert.equal(scripts.length > 0, hydrated, `JS requests: ${document.path}`);
  let raw = 0;
  let gzip = 0;
  for (const script of scripts) {
    const result = await script.response();
    assert(result && result.ok(), `Script failed: ${script.url()}`);
    const bytes = await result.body();
    raw += bytes.length;
    gzip += gzipSync(bytes).length;
  }
  process.stdout.write(
    `${JSON.stringify({
      page: document.path,
      hydration,
      requests: scripts.length,
      raw,
      gzip,
    })}\n`,
  );
  if (document.path === '/' && hydration === 'mixed') {
    const before = scripts.length;
    await Promise.all([
      tab.waitForEvent(
        'response',
        r => r.request().isNavigationRequest() && r.status() === 200,
      ),
      tab.getByTestId('read-post').click(),
    ]);
    await tab.waitForLoadState('networkidle');
    assert.equal(await tab.locator('main h1').innerText(), pages[3].heading);
    assert.equal(
      scripts.length,
      before,
      'static destination must not request JS',
    );
    await tab.locator('main a[href="/"]').click();
    await tab.waitForLoadState('networkidle');
    await counter.click();
    await tab.getByRole('button', { name: '1' }).waitFor();
  }
  assert.deepEqual(
    errors,
    [],
    `Browser errors on ${document.path}: ${errors.join('; ')}`,
  );
}

/**
 * Load the producer as an independent browser host, not from its own app.
 * The alternate loopback hostname makes chunk URLs and CORS observable.
 * @param {BrowserPage} tab
 * @param {string} baseURL
 */
async function consumeRemote(tab, baseURL) {
  const other = new URL('/robots.txt', baseURL);
  other.hostname = '127.0.0.1';
  assert.notEqual(other.origin, baseURL);
  assert.equal((await tab.goto(other.href))?.status(), 200);
  /** @type {string[]} */
  const scripts = [];
  tab.on('request', request => {
    if (request.resourceType() === 'script') scripts.push(request.url());
  });
  const name = await tab.evaluate(async url => {
    const manifest = await window.fetch(`${url}/mf-manifest.json`);
    if (!manifest.ok) throw new Error(`MF manifest: ${manifest.status}`);
    return (await manifest.json()).metaData.globalName;
  }, baseURL);
  assert.equal(typeof name, 'string');
  await tab.addScriptTag({ url: `${baseURL}/remoteEntry.js` });
  const exports = await tab.evaluate(async globalName => {
    const remote = /** @type {Container} */ (
      Reflect.get(globalThis, globalName)
    );
    await remote.init({});
    const result = [];
    for (const key of ['./Route', './Widget']) {
      const factory = await remote.get(key);
      result.push(Object.keys(factory()));
    }
    return result;
  }, name);
  assert(
    exports.every(names => names.length > 0),
    'Both exposes must load',
  );
  assert(scripts.length > 1, 'Expected exposed chunks beyond the remote entry');
  for (const url of scripts) {
    assert.equal(
      new URL(url).origin,
      baseURL,
      `Producer chunk resolved against host: ${url}`,
    );
  }
}

/** @param {string} baseURL @param {Hydration} hydration */
export async function assertBrowser(baseURL, hydration) {
  const browser = await launchBrowser();
  try {
    for (const document of pages) {
      const tab = await browser.newPage();
      await visit(tab, baseURL, document, hydration);
      await tab.close();
    }
    await consumeRemote(await browser.newPage(), baseURL);
  } finally {
    await browser.close();
  }
}
