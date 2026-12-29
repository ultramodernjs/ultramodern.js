import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

/**
 * Regression coverage for the Cloudflare entry's remote-manifest JSON cache
 * (see `fetchRemoteJson` / `remoteJsonCache` in
 * `app-tools-extensions/src/templates/cloudflare-entry.004-rendering-css.mjs`).
 *
 * workerd forbids awaiting a `fetch()` Promise that a *different* request
 * started: a Worker isolate is reused across many requests, but each
 * request owns its own I/O context, and awaiting another request's pending
 * I/O throws "Cannot perform I/O on behalf of a different request". The
 * fixed implementation only ever shares *settled, plain* JSON values across
 * requests on its module-level cache, and dedupes in-flight fetches with a
 * Map that is created fresh per request.
 *
 * Bundle the shipped cache factory and run it inside workerd via Miniflare.
 * Hold both outbound fetches open so each request must dedupe its own
 * overlapping lookups without sharing pending I/O with the other request.
 */
test('two concurrent requests sharing a worker isolate both resolve the same remote manifest without cross-request I/O, and a later request reuses the cached value', async () => {
  const { outputFiles } = await build({
    entryPoints: [
      path.resolve(
        __dirname,
        '../../../solutions/app-tools-extensions/src/templates/cloudflare-entry.004-rendering-css.mjs',
      ),
    ],
    bundle: true,
    format: 'iife',
    globalName: 'rendering',
    platform: 'neutral',
    target: 'es2022',
    write: false,
  });
  const [bundle] = outputFiles;
  assert(bundle);
  const manifestUrl = 'https://remote.example/catalog/mf-manifest.json';

  const script = `${bundle.text}
const { createRemoteJsonFetchScope, fetchRemoteJson } = rendering.createRemoteJsonCache();
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const target = url.searchParams.get('target');
    const pendingFetches = createRemoteJsonFetchScope();
    const values = await Promise.all([
      fetchRemoteJson(target, pendingFetches),
      fetchRemoteJson(target, pendingFetches),
    ]);
    return Response.json(values);
  },
};
`;

  const entered = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  const release = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  let outboundCount = 0;

  const worker = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: '2026-06-02',
      compatibilityFlags: ['nodejs_compat'],
      async outboundService(request) {
        assert.equal(new URL(request.url).toString(), manifestUrl);
        const index = outboundCount;
        outboundCount += 1;
        if (index < 2) {
          entered[index]!.resolve();
          await release[index]!.promise;
        }
        return Response.json({ ok: true, from: 'remote' });
      },
    }),
  );

  try {
    const requestUrl = `http://worker.example/?target=${encodeURIComponent(manifestUrl)}`;

    async function readManifest() {
      const response = await worker.dispatchFetch(requestUrl);
      assert.equal(response.status, 200);
      // Miniflare requires immediate body consumption. Waiting for another
      // response first lets Undici collect and cancel the unread body.
      return response.json();
    }

    // Dispatch two requests to the *same* worker instance (one isolate, one
    // shared module scope) and confirm both of their remote fetches are
    // genuinely in flight at once before releasing either — the overlap
    // that triggers "Cannot perform I/O on behalf of a different request"
    // against the old implementation's shared, cross-request fetch Promise.
    const expected = [
      { ok: true, from: 'remote' },
      { ok: true, from: 'remote' },
    ];
    const first = readManifest();
    await entered[0]!.promise;
    const second = readManifest();
    await entered[1]!.promise;
    release[0]!.resolve();
    release[1]!.resolve();

    const [firstManifest, secondManifest] = await Promise.all([first, second]);
    assert.deepEqual(firstManifest, expected);
    assert.deepEqual(secondManifest, expected);
    assert.equal(
      outboundCount,
      2,
      'per-request dedupe only; two concurrent requests each perform their own fetch',
    );

    // A later request reuses the settled module-level cache instead of
    // issuing another remote fetch.
    const third = await readManifest();
    assert.deepEqual(third, expected);
    assert.equal(
      outboundCount,
      2,
      'resolved values are cached across requests',
    );
  } finally {
    await worker.dispose();
  }
});
