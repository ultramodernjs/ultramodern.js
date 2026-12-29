import assert from 'node:assert/strict';
import fs from 'node:fs';

/** @typedef {Window & {admissionServerSignal?:Element|null,admissionSignalUnmount?:()=>void}} AdmissionWindow */

const url = process.argv[2];
const receipt = 'signals-browser-evidence.json';
/** @type {{passed:boolean,nativeDeferredSignalActivation:boolean,authorityReplayWithoutRefetch:boolean,ssrNodeRetained:boolean|null,rootDisposal:boolean,requestCounts:Record<'initial'|'before'|'beforeActivation'|'after',number|null>,signalText:string|null,pageErrors:string[],failure:string|null,requestCountFailure?:string,nodeObservationFailure?:string,cleanupFailure?:string}} */
const evidence = {
  passed: false,
  nativeDeferredSignalActivation: true,
  authorityReplayWithoutRefetch: false,
  ssrNodeRetained: null,
  rootDisposal: false,
  requestCounts: {
    initial: null,
    before: null,
    beforeActivation: null,
    after: null,
  },
  signalText: null,
  pageErrors: [],
  failure: 'The probe has not completed.',
};
const writeEvidence = () =>
  fs.writeFileSync(receipt, `${JSON.stringify(evidence, null, 2)}\n`);
writeEvidence();

/** @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @returns {Promise<T>} */
async function bounded(promise, timeoutMs) {
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  try {
    return await Promise.race([
      promise,
      /** @type {Promise<never>} */
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Observation timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let browser;
/** @type {import('playwright').Page | undefined} */
let page;
/** @type {PromiseWithResolvers<void>} */
const { promise: client, resolve: release } = Promise.withResolvers();
let forceExit = false;
/** @param {import('playwright').Page} page @returns {Promise<number>} */
const countRequests = page =>
  page.request
    .get(`${url}/signal-requests`, { timeout: 3000 })
    .then(response => response.json())
    .then(value => value.signalRequests);
const observeNode = async () => {
  assert.ok(page);
  const snapshot = await bounded(
    page.evaluate(() => {
      /** @type {AdmissionWindow} */
      const host = window;
      const node = document.querySelector('[data-testid="signal-value"]');
      return {
        retained: node !== null && node === host.admissionServerSignal,
        text: node?.textContent ?? null,
      };
    }),
    2000,
  );
  evidence.ssrNodeRetained = snapshot.retained;
  evidence.signalText = snapshot.text;
};
try {
  assert.ok(url, 'Pass the actual native SSR admission host URL.');
  /** @type {Pick<typeof import('playwright'), 'chromium'>} */
  const { chromium } = await import(import.meta.resolve('playwright-core'));
  browser = await chromium.launch({ headless: true, timeout: 10000 });
  page = await browser.newPage();
  page.setDefaultTimeout(5000);
  page.setDefaultNavigationTimeout(10000);
  evidence.requestCounts.initial = await countRequests(page);
  page.on('pageerror', error => evidence.pageErrors.push(error.message));
  await page.route('**/signals-client.js', async route => {
    await client;
    await route.continue();
  });
  const navigation = page.goto(`${url}/signals`, {
    waitUntil: 'domcontentloaded',
  });
  // Keep the held-script navigation rejection handled until its later await.
  navigation.catch(() => {});
  await page.getByTestId('signal-value').waitFor();
  await page.evaluate(() => {
    /** @type {AdmissionWindow} */
    const host = window;
    host.admissionServerSignal = document.querySelector(
      '[data-testid="signal-value"]',
    );
  });
  evidence.requestCounts.before = await countRequests(page);
  release();
  await navigation;
  await page.waitForFunction(() => {
    /** @type {AdmissionWindow} */
    const host = window;
    return typeof host.admissionSignalUnmount === 'function';
  });
  evidence.requestCounts.beforeActivation = await countRequests(page);
  await page.getByTestId('signal-value').click();
  await page.waitForLoadState('networkidle', { timeout: 5000 });
  evidence.requestCounts.after = await countRequests(page);
  await observeNode();
  assert.equal(
    evidence.requestCounts.before,
    evidence.requestCounts.initial + 1,
  );
  assert.equal(
    evidence.requestCounts.beforeActivation,
    evidence.requestCounts.before,
  );
  assert.equal(
    evidence.requestCounts.after,
    evidence.requestCounts.before,
    'Deferred native signal activation refetched server-authorized data',
  );
  assert.equal(evidence.signalText, 'Native signal complete');
  assert.equal(evidence.ssrNodeRetained, true);
  await page.evaluate(() => {
    /** @type {AdmissionWindow} */
    const host = window;
    if (typeof host.admissionSignalUnmount !== 'function')
      throw new TypeError(
        'globalThis.admissionSignalUnmount is not a function',
      );
    return host.admissionSignalUnmount();
  });
  assert.equal(await page.locator('#app').innerHTML(), '');
  assert.deepEqual(evidence.pageErrors, []);
  evidence.passed = true;
  evidence.authorityReplayWithoutRefetch = true;
  evidence.rootDisposal = true;
  evidence.failure = null;
} catch (error) {
  evidence.passed = false;
  evidence.failure = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
  if (page !== undefined && !page.isClosed()) {
    if (evidence.requestCounts.after === null) {
      try {
        evidence.requestCounts.after = await countRequests(page);
      } catch (observationError) {
        evidence.requestCountFailure = String(observationError);
      }
    }
    try {
      await observeNode();
    } catch (observationError) {
      evidence.nodeObservationFailure = String(observationError);
    }
  }
} finally {
  release();
  if (browser !== undefined) {
    try {
      await bounded(browser.close(), 5000);
    } catch (error) {
      evidence.passed = false;
      evidence.cleanupFailure = String(error);
      evidence.failure ??= evidence.cleanupFailure;
      process.exitCode = 1;
      forceExit = true;
    }
  }
  writeEvidence();
}
console.log(JSON.stringify(evidence));
if (forceExit) process.exit(1);
