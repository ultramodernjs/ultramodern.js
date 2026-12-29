import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertStaticDocument,
  assertStaticSite,
} from '../static-site/oracle.mjs';
import { pages } from '../static-site/pages.mjs';

const baseURL = 'http://localhost:8787';
const [home, english, , post] = pages;
/** @typedef {import('../static-site/pages.mjs').Page} Page */
/** @typedef {import('../static-site/pages.mjs').Hydration} Hydration */
/** @typedef {Parameters<typeof assertStaticSite>[0]} Options */

/** @param {Page} page @param {boolean} [hydrate] */
function documentHtml(page, hydrate = true) {
  const suffix = page.path.includes('/blog/') ? 'blog/hello/' : '';
  return `<!doctype html><html lang="${page.lang}"><head>
    <title>${page.title}</title>
    <meta content="${page.description}" name="description">
    <link href="https://website.example${page.path}" rel="canonical">
    <link href="https://website.example/en/${suffix}" hreflang="en" rel="alternate">
    <link href="https://website.example/${suffix}" hreflang="cs" rel="alternate">
    <link rel="stylesheet" href="/site.css">
    ${hydrate ? '<script src="/entry.js" defer></script>' : ''}
  </head><body><main class="static-site">
    <h1>${page.heading}</h1><p>${page.description}</p>
    <button data-testid="counter">0</button>
    <nav>${pages
      .filter(other => other !== page)
      .map(other => `<a href="${other.path}">${other.heading}</a>`)
      .join('')}</nav>
  </main></body></html>`;
}

test('identical fallback documents, blank shells and wrong bodies fail before hydration', () => {
  const fallback =
    '<html><head><script id="__modern_ssr_fallback_reason__" type="application/json">{"reason":"error"}</script></head><body><div id="root"></div></body></html>';
  for (const page of pages) {
    assert.throws(() => assertStaticDocument(fallback, page), /SSR fallback/u);
  }
  const valid = documentHtml(english);
  const blank = valid.replace(
    /<main .*<\/main>/su,
    `<div id="root"></div><script type="application/json">"<h1>${english.heading}</h1>"</script>`,
  );
  assert.throws(() => assertStaticDocument(blank, english), /prerendered H1/u);
  assert.throws(
    () => assertStaticDocument(documentHtml(home), english),
    /wrong H1/u,
  );
  assert.throws(
    () =>
      assertStaticDocument(
        valid.replace(`<h1>${english.heading}`, `<h1>${home.heading}`),
        english,
      ),
    /wrong H1/u,
  );
  assert.throws(
    () =>
      assertStaticDocument(
        valid.replace(`<p>${english.description}`, `<p>${home.description}`),
        english,
      ),
    /wrong body/u,
  );
  assert.throws(() => assertStaticDocument(`${valid}\0`, english), /raw NUL/u);
});

test('metadata must describe the requested page, not another locale or URL spelling', () => {
  const html = documentHtml(post);
  for (const [needle, expected] of /** @type {const} */ ([
    ['lang="en"', /wrong language/u],
    [post.title, /wrong title/u],
    [post.description, /wrong description/u],
    ['https://website.example/en/blog/hello/', /wrong canonical/u],
    ['https://website.example/blog/hello/', /wrong hreflang/u],
    ['href="/"', /missing native link/u],
    ['href="/site.css"', /root-relative asset/u],
  ])) {
    assert.throws(
      () => assertStaticDocument(html.replace(needle, 'wrong'), post),
      expected,
    );
  }
});

test('mixed hydration rejects leaked scripts, JavaScript hints and a missing default bootstrap', () => {
  const html = documentHtml(post, false);
  assert.throws(
    () => assertStaticDocument(html, post),
    /missing hydration scripts/u,
  );
  assert.throws(
    () => assertStaticDocument(documentHtml(post), post, 'mixed'),
    /hydration data/u,
  );
  for (const tag of [
    '<link rel="modulepreload" href="/chunk">',
    '<link rel="prefetch" href="/entry.js?v=1">',
    '<link rel="preload" as="script" href="/chunk">',
  ]) {
    assert.throws(
      () =>
        assertStaticDocument(
          html.replace('</head>', `${tag}</head>`),
          post,
          'none',
        ),
      /JavaScript hint/u,
    );
  }
});

/**
 * Simulate the transport only; CI passes the same oracle real fetch.
 * @param {Options['target']} target
 * @param {Hydration} hydration
 * @returns {NonNullable<Options['fetchImpl']>}
 */
function transport(target, hydration) {
  return async (url, init) => {
    assert.equal(init.redirect, 'manual');
    assert.equal(url.origin, baseURL);
    const { pathname, search } = url;
    if (pathname === '/site.css') {
      return new Response('.static-site{--website-accent:green}', {
        headers: { 'content-type': 'text/css' },
      });
    }
    const page = pages.find(
      item => item.path === pathname || item.path === `${pathname}/`,
    );
    if (page === undefined) return new Response(null, { status: 404 });
    if (target === 'node' && pathname !== '/' && pathname.endsWith('/')) {
      return Response.redirect(baseURL + pathname.slice(0, -1) + search, 308);
    }
    if (target === 'assets-only' && !pathname.endsWith('/')) {
      return Response.redirect(baseURL + pathname + '/' + search, 307);
    }
    const hydrated =
      hydration === 'default' || (hydration === 'mixed' && page !== post);
    return new Response(
      init.method === 'HEAD' ? null : documentHtml(page, hydrated),
      {
        headers: { 'content-type': 'text/html; charset=UTF-8' },
      },
    );
  };
}

for (const [target, hydration] of /** @type {const} */ ([
  ['node', 'default'],
  ['worker', 'mixed'],
  ['assets-only', 'none'],
])) {
  test(`${target}: raw GET and HEAD with both slash spellings, query and real misses`, async () => {
    const rows = await assertStaticSite({
      baseURL,
      target,
      hydration,
      fetchImpl: transport(target, hydration),
    });
    assert.equal(rows.filter(row => row.status === 200).length, 28);
    assert.equal(rows.filter(row => row.status === 404).length, 24);
    assert.equal(
      rows.filter(row => row.initialStatus !== row.status).length,
      target === 'worker' ? 0 : 12,
    );
  });
}

test('a soft 404, a nonempty HEAD, a missing stylesheet or a Worker redirect fails', async () => {
  const serve = transport('worker', 'default');
  for (const [path, method, status, expected] of /** @type {const} */ ([
    ['/en/blog/nope/', 'GET', 200, /unexpected status/u],
    ['/en/nope/', 'HEAD', 404, /nonempty body/u],
    ['/site.css', 'GET', 404, /missing CSS/u],
    ['/en/', 'GET', 308, /redirect loop/u],
  ])) {
    await assert.rejects(
      assertStaticSite({
        baseURL,
        target: 'worker',
        fetchImpl: (url, init) =>
          url.pathname === path && init.method === method
            ? Promise.resolve(
                new Response(documentHtml(home), {
                  status,
                  headers: { location: path },
                }),
              )
            : serve(url, init),
      }),
      expected,
    );
  }
});

test('Node cannot drop queries, change origin, redirect to itself or bounce back', async () => {
  const serve = transport('node', 'default');
  for (const [from, to, expected] of /** @type {const} */ ([
    ['/en/?x=1', '/en', /wrong redirect/u],
    ['/en/', 'https://other.example/en', /wrong redirect/u],
    ['/en/', '/en/', /wrong redirect/u],
    ['/en', '/en/', /redirect loop/u],
  ])) {
    await assert.rejects(
      assertStaticSite({
        baseURL,
        target: 'node',
        fetchImpl: (url, init) =>
          url.pathname + url.search === from
            ? Promise.resolve(Response.redirect(new URL(to, baseURL), 308))
            : serve(url, init),
      }),
      expected,
    );
  }
});
