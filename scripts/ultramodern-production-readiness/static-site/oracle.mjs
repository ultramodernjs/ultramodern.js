import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { alternates, isHydrated, pages, siteOrigin } from './pages.mjs';

/**
 * @typedef {import('./pages.mjs').Page} Page
 * @typedef {import('./pages.mjs').Hydration} Hydration
 * @typedef {'node' | 'worker' | 'assets-only'} Target
 * @typedef {(url: URL, init: RequestInit) => Promise<Response>} Fetch
 */
const missing = [
  '/nope',
  '/en/nope/',
  '/en/xyz/abc',
  '/en/blog/nope/',
  '/en/_mf/fragment/widget',
  '/cs/_mf/fragment/widget',
];

/**
 * Parse the response without running scripts or loading resources. In
 * particular, a title in the template or a heading in loader JSON is not a
 * prerendered page. Node may label a file served without request SSR "client".
 * @param {string} html
 * @param {Page} page
 * @param {Hydration} [hydration]
 */
export function assertStaticDocument(html, page, hydration = 'default') {
  const label = page.path;
  assert(!html.includes('\0'), `${label}: raw NUL in HTML`);
  const window = new Window({
    settings: {
      enableJavaScriptEvaluation: false,
      disableJavaScriptFileLoading: true,
    },
  });
  try {
    const doc = new window.DOMParser().parseFromString(html, 'text/html');
    const { head, body } = doc;
    assert(
      doc.querySelector('[id$="_ssr_fallback_reason__"]') === null,
      `${label}: SSR fallback`,
    );
    const headings = [...body.querySelectorAll('main.static-site h1')];
    assert.equal(
      headings.length,
      1,
      `${label}: expected a prerendered H1, not a CSR shell`,
    );
    assert.equal(
      headings[0]?.textContent.trim(),
      page.heading,
      `${label}: wrong H1 (expected ${page.heading})`,
    );
    assert.equal(
      body.querySelector('main p')?.textContent.trim(),
      page.description,
      `${label}: wrong body`,
    );
    assert.equal(
      body.querySelector('button[data-testid="counter"]')?.textContent.trim(),
      '0',
      `${label}: missing counter`,
    );
    assert.equal(
      doc.documentElement.lang,
      page.lang,
      `${label}: wrong language`,
    );
    assert.deepEqual(
      [...head.querySelectorAll('title')].map(tag => tag.textContent.trim()),
      [page.title],
      `${label}: wrong title`,
    );
    assert.deepEqual(
      [...head.querySelectorAll('meta[name="description"]')].map(tag =>
        tag.getAttribute('content'),
      ),
      [page.description],
      `${label}: wrong description`,
    );
    assert.deepEqual(
      [...head.querySelectorAll('link[rel="canonical"]')].map(tag =>
        tag.getAttribute('href'),
      ),
      [siteOrigin + page.path],
      `${label}: wrong canonical`,
    );
    const languages = [
      ...head.querySelectorAll('link[rel="alternate"][hreflang]'),
    ].map(tag => [tag.getAttribute('hreflang'), tag.getAttribute('href')]);
    assert.deepEqual(
      languages.sort(),
      Object.entries(alternates(page)).sort(),
      `${label}: wrong hreflang`,
    );
    const links = [...body.querySelectorAll('main nav a')];
    for (const other of pages) {
      if (other.path === page.path) continue;
      const link = links.find(a => a.textContent.trim() === other.heading);
      const href = link?.getAttribute('href');
      // TanStack may normalize its reloadDocument link to the slashless key.
      assert(
        href === other.path ||
          (page.path === '/' &&
            other.path === '/en/blog/hello/' &&
            href === other.path.slice(0, -1)),
        `${label}: missing native link to ${other.path}`,
      );
    }

    /** @param {string | null} url */
    function asset(url) {
      assert(
        url && /^\/[^/\\]/u.test(url),
        `${label}: expected root-relative asset, got ${url}`,
      );
      return url;
    }
    const styles = [...doc.querySelectorAll('link[rel~="stylesheet"]')].map(
      tag => asset(tag.getAttribute('href')),
    );
    assert(styles.length > 0, `${label}: missing stylesheet`);
    const scripts = [
      ...doc.querySelectorAll('script:not([type="application/ld+json"])'),
    ];
    if (isHydrated(page, hydration)) {
      assert(
        scripts.some(tag => tag.hasAttribute('src')),
        `${label}: missing hydration scripts`,
      );
      for (const tag of scripts) {
        if (tag.hasAttribute('src')) asset(tag.getAttribute('src'));
      }
    } else {
      assert.equal(
        scripts.length,
        0,
        `${label}: script or hydration data on a static page`,
      );
      for (const tag of doc.querySelectorAll(
        'link[rel~="modulepreload"],link[rel~="preload"],link[rel~="prefetch"]',
      )) {
        assert(
          tag.getAttribute('rel') !== 'modulepreload' &&
            tag.getAttribute('as') !== 'script' &&
            !/\.[cm]?js(?:[?#]|$)/iu.test(tag.getAttribute('href') ?? ''),
          `${label}: JavaScript hint on a static page`,
        );
      }
    }
    return styles;
  } finally {
    window.close();
  }
}

/**
 * @param {{baseURL: string, target: Target, hydration?: Hydration, fetchImpl?: Fetch}} options
 */
export async function assertStaticSite({
  baseURL,
  target,
  hydration = 'default',
  fetchImpl = fetch,
}) {
  assert(['node', 'worker', 'assets-only'].includes(target));
  const origin = new URL(baseURL).origin;
  /** @type {Array<{method: string, pathname: string, initialStatus: number, status: number}>} */
  const checked = [];
  /** @type {Map<string, boolean>} */
  const stylesheets = new Map();
  /** @param {URL} url @param {string} method */
  async function request(url, method) {
    const response = await fetchImpl(url, {
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    const text = await response.text();
    if (method === 'HEAD')
      assert.equal(text, '', `${target} HEAD ${url}: nonempty body`);
    assert(
      !response.redirected,
      `${target} ${method} ${url}: fetch followed a redirect`,
    );
    assert(
      !response.headers.has('x-modern-ssr-fallback'),
      `${target} ${method} ${url}: SSR fallback`,
    );
    return { response, text };
  }

  /** @param {string} pathname @param {string} method @param {Page} [page] */
  async function check(pathname, method, page) {
    const url = new URL(pathname, origin);
    const label = `${target} ${method} ${pathname}`;
    let { response, text } = await request(url, method);
    const initialStatus = response.status;
    if (page !== undefined && url.pathname !== '/') {
      const directory = url.pathname.endsWith('/');
      const nodeRedirect = target === 'node' && directory;
      const assetRedirect =
        target === 'assets-only' && !directory && initialStatus !== 200;
      if (nodeRedirect || assetRedirect) {
        if (nodeRedirect)
          assert.equal(initialStatus, 308, `${label}: expected Node 308`);
        else
          assert(
            [301, 302, 307, 308].includes(initialStatus),
            `${label}: expected 200 or canonical redirect`,
          );
        const location = response.headers.get('location');
        assert(location, `${label}: missing Location`);
        const next = new URL(location, url);
        const expected = nodeRedirect ? page.path.slice(0, -1) : page.path;
        assert.equal(
          next.href,
          origin + expected + url.search,
          `${label}: wrong redirect destination or query`,
        );
        ({ response, text } = await request(next, method));
      }
    }
    assert.equal(
      response.status,
      page !== undefined ? 200 : 404,
      `${label}: unexpected status (redirect loop or fallback)`,
    );
    checked.push({ method, pathname, initialStatus, status: response.status });
    if (page === undefined) return;
    assert.match(
      response.headers.get('content-type') ?? '',
      /^text\/html\b/iu,
      `${label}: not HTML`,
    );
    if (method === 'HEAD') return;
    const styles = assertStaticDocument(text, page, hydration);
    for (const href of styles) {
      if (stylesheets.has(href)) continue;
      const css = await request(new URL(href, origin), 'GET');
      assert.equal(css.response.status, 200, `${label}: missing CSS ${href}`);
      assert.match(
        css.response.headers.get('content-type') ?? '',
        /^text\/css\b/iu,
        `${label}: not CSS ${href}`,
      );
      stylesheets.set(href, css.text.includes('--website-accent'));
    }
    assert(
      styles.some(href => stylesheets.get(href)),
      `${label}: fixture CSS not loaded`,
    );
  }
  for (const method of ['GET', 'HEAD']) {
    for (const query of ['', '?x=1']) {
      for (const page of pages) {
        await check(page.path + query, method, page);
        if (page.path !== '/')
          await check(page.path.slice(0, -1) + query, method, page);
      }
      for (const path of missing) await check(path + query, method);
    }
  }
  return checked;
}
