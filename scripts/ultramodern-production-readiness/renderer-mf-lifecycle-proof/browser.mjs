import assert from 'node:assert/strict';
import { sha256 } from './contract.mjs';

/** @type {('healthy'|'fragile')[]} */
const remoteRoles = ['healthy', 'fragile'];

/**
 * @typedef {{url: string, status: number, type: string}} RequestEvidence
 * @typedef {Record<"healthy"|"fragile", {active:number, setups:number, cleanups:number}>} Lifecycle
 * @typedef {{url():string, status():number, request():{resourceType():string}, body():Promise<Buffer>}} BrowserResponse
 * @typedef {{
 * on: { (event:'pageerror', listener:(error:Error)=>void):void, (event:'console', listener:(message:{type():string,text():string})=>void):void, (event:'response', listener:(response:BrowserResponse)=>void):void },
 * addInitScript(script:()=>void):Promise<void>,
 * goto(url:string, options:{waitUntil:'networkidle',timeout:number}):Promise<BrowserResponse|null>,
 * goBack(options:{waitUntil:'networkidle'}):Promise<unknown>,
 * locator(selector:string):{evaluate<T>(fn:(element:Element)=>T):Promise<T>, textContent():Promise<string|null>,click():Promise<void>,count():Promise<number>},
 * waitForSelector(selector:string,options?:{timeout:number}):Promise<unknown>,
 * evaluate:{<T>(fn:()=>T):Promise<T>, <T,A>(fn:(arg:A)=>T,arg:A):Promise<T>},
 * waitForFunction:{(fn:()=>boolean):Promise<unknown>, <A>(fn:(arg:A)=>boolean,arg:A):Promise<unknown>}
 * }} Page
 * @typedef {{newContext():Promise<{newPage():Promise<Page>, close():Promise<void>}>}} Browser
 * @param {Browser} browser
 * @param {string} hostOrigin
 */
async function captureBrowser(browser, hostOrigin) {
  const context = await browser.newContext();
  const page = await context.newPage();
  /** @type {string[]} */
  const errors = [];
  /** @type {RequestEvidence[]} */
  const requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('response', response =>
    requests.push({
      url: response.url(),
      status: response.status(),
      type: response.request().resourceType(),
    }),
  );
  await page.addInitScript(() => {
    /** @type {Map<string, Element>} */
    const original = new Map();
    /** @param {Node} node @returns {node is Element} */
    const isElement = node => node.nodeType === Node.ELEMENT_NODE;
    /** @param {Node} node @param {boolean} direct */
    const remember = (node, direct) => {
      if (!isElement(node)) return;
      for (const id of ['healthy-proof', 'fragile-proof']) {
        if (node.id === id && !original.has(id)) original.set(id, node);
        const descendant = direct ? undefined : node.querySelector(`#${id}`);
        if (descendant != null && !original.has(id))
          original.set(id, descendant);
      }
    };
    new MutationObserver(records => {
      for (const record of records)
        for (const node of record.addedNodes) remember(node, true);
      for (const record of records)
        for (const node of record.addedNodes) remember(node, false);
    }).observe(document, { childList: true, subtree: true });
    Object.defineProperty(window, '__mfOriginalElements', {
      value: /** @param {string} id */ id =>
        original.get(id) === document.getElementById(id),
    });
  });
  const response = await page.goto(`${hostOrigin}/mf?token=browser`, {
    waitUntil: 'networkidle',
    timeout: 60_000,
  });
  assert(response !== null);
  assert.equal(response.status(), 200);
  const body = await response.body();
  return {
    context,
    page,
    errors,
    requests,
    response,
    document: {
      url: response.url(),
      status: response.status(),
      sha256: sha256(body),
      byteLength: body.length,
    },
    html: body.toString(),
  };
}

// Playwright serializes each callback independently into the page.
/** @returns {Lifecycle} */
function snapshotLifecycle() {
  return structuredClone(Reflect.get(window, '__mfLifecycle'));
}

/** @param {number} active */
function bothRemotesActive(active) {
  /** @type {Lifecycle} */
  const lifecycle = Reflect.get(window, '__mfLifecycle');
  return (
    lifecycle.healthy.active === active && lifecycle.fragile.active === active
  );
}

/**
 * @param {Page} page
 * @param {string[]} roles
 * @param {RequestEvidence[]} requests
 * @param {string[]} expectedRemoteCss
 */
async function assertRemoteCss(page, roles, requests, expectedRemoteCss) {
  /** @type {Record<string, Pick<CSSStyleDeclaration, "paddingTop"|"paddingRight"|"borderTopWidth"|"borderTopStyle">>} */
  const styles = {};
  for (const role of roles) {
    const computed = await page.locator(`#${role}-proof`).evaluate(element => {
      const style = getComputedStyle(element);
      return {
        paddingTop: style.paddingTop,
        paddingRight: style.paddingRight,
        borderTopWidth: style.borderTopWidth,
        borderTopStyle: style.borderTopStyle,
      };
    });
    assert.equal(
      computed.paddingTop,
      role === 'healthy' ? '7px' : '11px',
      'The actual compiled remote CSS must style its hydrated component',
    );
    assert.equal(computed.paddingRight, computed.paddingTop);
    assert.equal(
      computed.borderTopWidth,
      '1px',
      'The actual compiled shared CSS must style its hydrated component',
    );
    assert.equal(computed.borderTopStyle, 'solid');
    styles[role] = computed;
  }
  const responses = requests.filter(
    request =>
      expectedRemoteCss.includes(request.url) && request.status === 200,
  );
  for (const url of expectedRemoteCss)
    assert(
      responses.some(response => response.url === url),
      `Browser must fetch actual native remote CSS: ${url}`,
    );
  return { styles, responses };
}

/**
 * @param {Browser} browser
 * @param {string} hostOrigin
 * @param {{expectedRemoteCss:string[]}} options
 */
export async function browserLifecycleProof(
  browser,
  hostOrigin,
  { expectedRemoteCss },
) {
  const captured = await captureBrowser(browser, hostOrigin);
  const { context, page, errors, requests, document: evidence } = captured;
  try {
    assert(
      captured.html.includes('healthy-proof') &&
        captured.html.includes('fragile-proof'),
      'Both actual native remote components must SSR before hydration',
    );
    for (const id of remoteRoles) {
      await page.waitForSelector(`#${id}-proof[data-hydrated="true"]`);
      assert.equal(
        await page.evaluate(
          id => Reflect.get(window, '__mfOriginalElements')(`${id}-proof`),
          id,
        ),
        true,
        'Native hydration must retain the remote SSR element',
      );
      assert.equal(await page.locator(`#${id}-count`).textContent(), 'count:0');
      await page.locator(`#${id}-count`).click();
      await page.waitForFunction(
        id => document.getElementById(`${id}-count`)?.textContent === 'count:1',
        id,
      );
    }
    const initial = await page.evaluate(snapshotLifecycle);
    const remoteCss = await assertRemoteCss(
      page,
      ['healthy', 'fragile'],
      requests,
      expectedRemoteCss,
    );
    for (const id of remoteRoles) assert.equal(initial[id].active, 1);
    const documentRequests = requests.filter(
      request => request.type === 'document',
    ).length;
    await page.evaluate(() => {
      Object.defineProperty(window, '__mfLayoutFirst', {
        value: document.getElementById('lifecycle-layout'),
      });
      Object.defineProperty(window, '__mfDocumentFirst', { value: document });
    });
    await page.locator('#to-away').click();
    await page.waitForSelector('#away-page');
    await page.waitForFunction(bothRemotesActive, 0);
    const away = await page.evaluate(snapshotLifecycle);
    for (const id of remoteRoles)
      assert(
        away[id].cleanups > initial[id].cleanups,
        'The actual remote useEffect must return its cleanup on native route unmount',
      );
    await page.goBack({ waitUntil: 'networkidle' });
    for (const id of remoteRoles)
      await page.waitForSelector(`#${id}-proof[data-hydrated="true"]`);
    await page.waitForFunction(bothRemotesActive, 1);
    const remounted = await page.evaluate(snapshotLifecycle);
    assert.equal(
      await page.evaluate(
        () =>
          Reflect.get(window, '__mfLayoutFirst') ===
            document.getElementById('lifecycle-layout') &&
          Reflect.get(window, '__mfDocumentFirst') === document,
      ),
      true,
      'Native Link and browser Back must retain the host layout and document',
    );
    assert.equal(
      requests.filter(request => request.type === 'document').length,
      documentRequests,
      'Native router transitions must avoid a document reload',
    );
    for (const id of remoteRoles) {
      assert(remounted[id].setups > initial[id].setups);
      assert.equal(remounted[id].active, 1);
    }
    assert.deepEqual(
      errors,
      [],
      'Valid remote SSR/hydration/navigation must have no browser errors',
    );
    return {
      document: evidence,
      hydrationRetainedSsrElements: true,
      remoteCss,
      initial,
      away,
      remounted,
      nativeRemoteEvents: true,
      stableHostLayout: true,
      documentReloads: 0,
      errors,
      requests,
    };
  } finally {
    await context.close();
  }
}

/**
 * @param {Browser} browser
 * @param {string} hostOrigin
 * @param {{expectedRemoteCss:string[]}} options
 */
export async function browserEndpointFailureProof(
  browser,
  hostOrigin,
  { expectedRemoteCss },
) {
  const captured = await captureBrowser(browser, hostOrigin);
  const { context, page, errors, requests, document: evidence } = captured;
  try {
    await page.waitForSelector('#fragile-fallback', { timeout: 60_000 });
    await page.waitForSelector('#healthy-proof[data-hydrated="true"]', {
      timeout: 60_000,
    });
    assert.equal(await page.locator('#healthy-count').textContent(), 'count:0');
    await page.locator('#healthy-count').click();
    await page.waitForFunction(
      () => document.getElementById('healthy-count')?.textContent === 'count:1',
    );
    assert.equal(await page.locator('#fragile-proof').count(), 0);
    const actualFailures = requests.filter(
      request =>
        /\/manifest\/fragile\.json$/u.test(request.url) &&
        request.status === 404,
    );
    assert(
      actualFailures.length > 0,
      'A fresh browser runtime must fetch the actual failed remote manifest endpoint',
    );
    const lifecycle = await page.evaluate(snapshotLifecycle);
    const remoteCss = await assertRemoteCss(
      page,
      ['healthy'],
      requests,
      expectedRemoteCss,
    );
    assert.equal(lifecycle.healthy.active, 1);
    assert.equal(lifecycle.fragile?.active ?? 0, 0);
    return {
      document: evidence,
      nativeRouteErrorFallback: true,
      healthySiblingInteractive: true,
      remoteCss,
      lifecycle,
      actualFailures,
      observedNativeErrors: errors,
      requests,
    };
  } finally {
    await context.close();
  }
}
