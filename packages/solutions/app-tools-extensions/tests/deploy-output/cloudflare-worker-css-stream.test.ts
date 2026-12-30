import { createHash, webcrypto } from 'node:crypto';
import { Effect } from 'effect';
import { bundleWorkerRuntime } from '../../src/cloudflare/worker-entry';

type RouteManifest = {
  routeAssets: Record<
    string,
    { referenceCssAssets?: string[]; assets?: string[] }
  >;
};
type FetchBinding = { fetch(request: Request): Promise<Response> };
type Bindings = Record<string, FetchBinding>;
type Remote = {
  alias: string;
  federationContainerName?: string;
  entry: string;
};
type Fragment = {
  remote: string;
  boundaryId: string;
  expose: string;
  path: string;
};
type ServiceBinding = {
  binding: string;
  prefix: string;
  fragments: Fragment[];
};
type FragmentResult = { status: 'ready' | 'degraded' };
type FragmentContext = {
  resolve(
    remote: string,
    expose: string,
    props: Record<string, unknown>,
  ): FragmentResult | Promise<FragmentResult>;
  getCurrentStylesheetHrefs(
    boundaryId?: string,
    expose?: string,
  ): string[] | undefined;
  getStylesheetHrefs(): Promise<string[]>;
};
type TemplateRuntime = {
  worker: { fetch(request: Request, env?: Bindings): Promise<Response> };
  createDistributedSsrFragmentContext(
    request: Request,
    env?: Bindings,
  ): FragmentContext | undefined;
  withRouteCssLinks(
    response: Response,
    routeInfo: typeof route,
    routeManifest: RouteManifest,
    request: Request,
    fragmentCss?: string[],
    fragments?: FragmentContext,
  ): Promise<Response>;
};

const route = {
  urlPath: '/',
  entryName: 'main',
  entryPath: 'html/main/index.html',
  isSSR: true,
  worker: 'worker/main.js',
};
const sentinel = '<meta data-modern-cloudflare-stylesheet-links>';
const routeLink = '<link rel="stylesheet" href="/static/main.css">';
const encoder = new TextEncoder();
let templateSource: string;

beforeAll(() =>
  Effect.gen(function* () {
    templateSource = yield* Effect.promise(() => bundleWorkerRuntime());
  }).pipe(Effect.runPromise),
);

function emittedRuntime(
  fetchRemote: (input: string) => Promise<Response> = async input => {
    throw new Error(`Unexpected remote request: ${input}`);
  },
  options: {
    serviceBindings?: ServiceBinding[];
    workerModule?: Record<string, unknown>;
    remotes?: Remote[];
    moduleFederation?: {
      name: string;
      exposes: { path: string; css: string[] }[];
      routeCss?: string[];
    };
  } = {},
): TemplateRuntime {
  return new Function(
    'manifest',
    'loaders',
    'fetch',
    'crypto',
    `${templateSource}
    const { worker, rendering } = modernWorkerRuntime.createWorkerRuntime(manifest, loaders);
    return {
      worker,
      withRouteCssLinks: rendering.withRouteCssLinks,
      createDistributedSsrFragmentContext: rendering.createDistributedSsrFragmentContext,
    };`,
  )(
    {
      routeSpec: { routes: [route] },
      resources: {
        html: {
          [route.entryPath]: '<html><head></head><body></body></html>',
        },
        routeManifest: JSON.stringify({
          routeAssets: { main: { assets: ['static/main.css'] } },
        }),
        federationRemotes: JSON.stringify(options.remotes ?? []),
      },
      serviceBindings: options.serviceBindings,
      moduleFederation: options.moduleFederation,
    },
    { [route.worker]: async () => options.workerModule ?? {} },
    fetchRemote,
    webcrypto,
  ) as TemplateRuntime;
}

function decorate(
  response: Response,
  options: {
    runtime?: TemplateRuntime;
    assets?: string[];
    fragmentCss?: string[];
    fragments?: FragmentContext;
  } = {},
) {
  return (options.runtime ?? emittedRuntime()).withRouteCssLinks(
    response,
    route,
    {
      routeAssets: { main: { assets: options.assets ?? ['static/main.css'] } },
    },
    new Request('https://worker.example/'),
    options.fragmentCss,
    options.fragments,
  );
}

function htmlResponse(body: BodyInit | null) {
  return new Response(body, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

function chunkedBody(chunks: Uint8Array[]) {
  const pending = chunks.values();
  let pulls = 0;
  const cancellations: unknown[] = [];
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        const chunk = pending.next();
        if (chunk.done === true) controller.close();
        else controller.enqueue(chunk.value);
      },
      cancel(reason) {
        cancellations.push(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return { body, cancellations, pulls: () => pulls };
}

function textChunks(chunks: string[]) {
  return chunkedBody(chunks.map(chunk => encoder.encode(chunk)));
}

function readerFor(response: Response) {
  if (response.body === null) throw new Error('Expected a response body');
  return response.body.getReader();
}

function verifiedFragmentResponse(
  fragment: Fragment,
  stylesheetAssets: string[],
  content?: string,
) {
  const marker = (position: 'start' | 'end') =>
    `<template data-modern-boundary-id="${fragment.boundaryId}" ` +
    `data-modern-distributed-ssr-marker="${position}" ` +
    `data-modern-mf-expose="${fragment.expose}"></template>`;
  const html =
    content ??
    `<section data-modern-boundary-id="${fragment.boundaryId}" ` +
      `data-modern-mf-expose="${fragment.expose}">verified fragment</section>`;
  const page =
    content === undefined ? html : marker('start') + html + marker('end');
  return new Response(page, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'x-modern-distributed-ssr-css': JSON.stringify(stylesheetAssets),
      'x-modern-distributed-ssr-provenance': encodeURIComponent(
        JSON.stringify({
          boundaryId: fragment.boundaryId,
          expose: fragment.expose,
          remote: fragment.remote,
          buildMarker: 'verified-build',
          sourceRevision: 'verified-revision',
          unitId: `fixture/${fragment.remote}`,
          digest: createHash('sha256').update(html).digest('hex'),
        }),
      ),
    },
  });
}

function verifiedFragmentService(
  ...args: Parameters<typeof verifiedFragmentResponse>
): FetchBinding {
  return {
    async fetch() {
      return verifiedFragmentResponse(...args);
    },
  };
}

it('does not pull or lock the producer before consumption and forwards cancellation before the first read', async () => {
  const source = textChunks(['<html><head></head><body>held shell']);
  const response = await decorate(htmlResponse(source.body));
  expect(source.pulls()).toBe(0);
  expect(source.body.locked).toBe(false);
  expect(response.body?.locked).toBe(false);

  const reason = new Error('cancel before shell');
  await response.body?.cancel(reason);
  await response.body?.cancel(reason);
  expect(source.cancellations).toEqual([reason]);
  expect(source.pulls()).toBe(0);
  expect(source.body.locked).toBe(false);
});

it('delivers the shell while deferred work is held and preserves the remaining bytes', () =>
  Effect.gen(function* () {
    const release = Promise.withResolvers<void>();
    let deferredFinished = false;
    let pulls = 0;
    const shell = `<html><head>${sentinel}</head><body><main>shell</main>`;
    const tail = '<section>deferred 🌾</section></body></html>';
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(encoder.encode(shell));
            return;
          }
          await release.promise;
          deferredFinished = true;
          controller.enqueue(encoder.encode(tail));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const response = yield* Effect.promise(() => decorate(htmlResponse(body)));
    const reader = readerFor(response);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        release.resolve();
        yield* Effect.promise(() => reader.cancel());
        reader.releaseLock();
      }),
    );

    const first = yield* Effect.promise(() => reader.read());
    expect(first.done).toBe(false);
    expect(first.value).toEqual(
      encoder.encode(shell.replace(sentinel, routeLink)),
    );
    expect(deferredFinished).toBe(false);
    expect(pulls).toBe(1);

    const pendingTail = reader.read();
    expect(deferredFinished).toBe(false);
    release.resolve();
    expect((yield* Effect.promise(() => pendingTail)).value).toEqual(
      encoder.encode(tail),
    );
    expect(yield* Effect.promise(() => reader.read())).toEqual({
      value: undefined,
      done: true,
    });
    expect(deferredFinished).toBe(true);
    expect(body.locked).toBe(false);
  }).pipe(Effect.scoped, Effect.runPromise));

it('forwards cancellation after shell delivery to the producer exactly once', async () => {
  const deferredEntered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const cancellations: unknown[] = [];
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(encoder.encode('<html><head></head><body>shell'));
          return;
        }
        deferredEntered.resolve();
        await release.promise;
        if (cancelled) return;
        controller.enqueue(
          encoder.encode('<section>deferred content</section>'),
        );
      },
      cancel(reason) {
        cancellations.push(reason);
        cancelled = true;
        release.resolve();
      },
    },
    { highWaterMark: 0 },
  );
  const response = await decorate(htmlResponse(body));
  const reader = readerFor(response);
  try {
    expect((await reader.read()).value).toEqual(
      encoder.encode(`<html><head>${routeLink}</head><body>shell`),
    );
    expect(pulls).toBe(1);
    const pendingRead = reader.read();
    await deferredEntered.promise;
    const reason = { cause: 'consumer abandoned deferred rendering' };
    await reader.cancel(reason);
    await expect(pendingRead).resolves.toEqual({
      value: undefined,
      done: true,
    });
    reader.releaseLock();
    await response.body?.cancel(reason);
    expect(cancellations).toEqual([reason]);
    expect(body.locked).toBe(false);
  } finally {
    release.resolve();
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
});

it('retains the original producer error after a successful shell read', () =>
  Effect.gen(function* () {
    const failure = new Error('native deferred renderer failed');
    let pulls = 0;
    let cleanups = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(
              encoder.encode('<html><head></head><body>shell'),
            );
          } else {
            cleanups += 1;
            controller.error(failure);
          }
        },
        cancel() {
          cleanups += 1;
        },
      },
      { highWaterMark: 0 },
    );
    const response = yield* Effect.promise(() => decorate(htmlResponse(body)));
    const reader = readerFor(response);
    expect((yield* Effect.promise(() => reader.read())).value).toEqual(
      encoder.encode(`<html><head>${routeLink}</head><body>shell`),
    );
    yield* Effect.promise(() => expect(reader.read()).rejects.toBe(failure));
    expect(cleanups).toBe(1);
    expect(body.locked).toBe(false);
    reader.releaseLock();
  }).pipe(Effect.runPromise));

it('preserves response metadata and repeated cookies while removing transformed content length', () =>
  Effect.gen(function* () {
    const headers = new Headers({
      'content-type': 'text/html; charset=utf-8',
      'content-length': '44',
      'x-native-renderer': 'preserved',
      link: '</static/font.woff2>; rel=preload; as=font',
    });
    headers.append('set-cookie', 'session=one; Path=/; HttpOnly');
    headers.append('set-cookie', 'csrf=two; Path=/; SameSite=Lax');
    const response = yield* Effect.promise(() =>
      decorate(
        new Response('<html><head></head><body>shell</body></html>', {
          status: 203,
          statusText: 'Native rendered response',
          headers,
        }),
      ),
    );
    expect(response.status).toBe(203);
    expect(response.statusText).toBe('Native rendered response');
    expect(response.headers.getSetCookie()).toEqual(headers.getSetCookie());
    expect(response.headers.get('x-native-renderer')).toBe('preserved');
    expect(response.headers.get('content-type')).toBe(
      'text/html; charset=utf-8',
    );
    expect(response.headers.get('content-length')).toBeNull();
    expect(response.headers.get('link')).toBe(
      '</static/font.woff2>; rel=preload; as=font, </static/main.css>; rel=preload; as=style',
    );
    expect(yield* Effect.promise(() => response.text())).toBe(
      `<html><head>${routeLink}</head><body>shell</body></html>`,
    );
  }).pipe(Effect.runPromise));

it('preserves split UTF-8 and tags with quoted greater-than characters byte for byte', () =>
  Effect.gen(function* () {
    const chunks = [
      '<html><he',
      `ad>${sentinel}<link rel="style`,
      'sheet" href="/static/main.css" title="authored > route CSS">',
      '</he',
      'ad><body><section title="value > boundary">farm ',
      '🌾',
      '</section></body></html>',
    ];
    const utf8 = encoder.encode(chunks[5]);
    const source = chunkedBody([
      ...chunks.slice(0, 5).map(chunk => encoder.encode(chunk)),
      utf8.slice(0, 1),
      utf8.slice(1, 3),
      utf8.slice(3),
      encoder.encode(chunks[6]),
    ]);
    const response = yield* Effect.promise(() =>
      decorate(htmlResponse(source.body)),
    );
    expect(
      new Uint8Array(yield* Effect.promise(() => response.arrayBuffer())),
    ).toEqual(encoder.encode(chunks.join('').replace(sentinel, '')));
    expect(source.cancellations).toEqual([]);
  }).pipe(Effect.runPromise));

it('preserves split raw text and comments without interpreting fake links or remote markers', () =>
  Effect.gen(function* () {
    const fake =
      '<link rel="stylesheet" href="/static/main.css"><section data-modern-boundary-id="fake" data-modern-mf-expose="./Fake">';
    const chunks = [
      `<html><head>${sentinel}</head><body><scr`,
      `ipt>const html = '${fake}${sentinel}';</scr`,
      'ipt><sty',
      `le>.example::before{content:'${fake}';}</sty`,
      'le><!',
      `--${fake}`,
      '-',
      `-><title>${fake}</tit`,
      `le><textarea>${fake}</text`,
      'area><p>real content</p></body></html>',
    ];
    const source = textChunks(chunks);
    const remoteRequests: string[] = [];
    const response = yield* Effect.promise(() =>
      decorate(htmlResponse(source.body), {
        runtime: emittedRuntime(
          async input => {
            remoteRequests.push(input);
            return Response.json({});
          },
          {
            remotes: [
              {
                alias: 'fake',
                entry: 'https://remote.example/mf-manifest.json',
              },
            ],
          },
        ),
      }),
    );
    const input = chunks.join('');
    expect(
      new Uint8Array(yield* Effect.promise(() => response.arrayBuffer())),
    ).toEqual(encoder.encode(input.replace(sentinel, routeLink)));
    expect(remoteRequests).toEqual([]);
  }).pipe(Effect.runPromise));

it('keeps authored stylesheet integrity and crossorigin when its tag follows the sentinel', () =>
  Effect.gen(function* () {
    const authored =
      '<link rel="stylesheet" href="https://worker.example/static/main.css" integrity="sha384-authored" crossorigin="anonymous">';
    const source = textChunks([
      `<html><head>${sentinel}`,
      authored.slice(0, 44),
      authored.slice(44),
      '</head><body>',
      '<link rel="stylesheet" href="/static/main.css">',
      '</body></html>',
    ]);
    const response = yield* Effect.promise(() =>
      decorate(htmlResponse(source.body)),
    );
    expect(yield* Effect.promise(() => response.text())).toBe(
      `<html><head>${authored}</head><body></body></html>`,
    );
  }).pipe(Effect.runPromise));

it('recognizes valid stylesheet rel values regardless of ASCII case', () =>
  Effect.gen(function* () {
    const authored =
      '<LINK REL="StyleSheet" HREF="/static/main.css" integrity="sha384-case" crossorigin="anonymous">';
    const source = textChunks([
      `<html><head>${sentinel}`,
      authored,
      '</head><body></body></html>',
    ]);
    const response = yield* Effect.promise(() =>
      decorate(htmlResponse(source.body)),
    );
    expect(yield* Effect.promise(() => response.text())).toBe(
      `<html><head>${authored}</head><body></body></html>`,
    );
  }).pipe(Effect.runPromise));

it('discovers split rendered remote markers and inserts each missing React resource before its first marker', () =>
  Effect.gen(function* () {
    const remoteRequests: string[] = [];
    const jsonByUrl: Record<string, unknown> = {
      'https://remote.example/catalog/mf-manifest.json': {
        metaData: { publicPath: 'auto' },
        exposes: [
          {
            path: './Catalog',
            assets: {
              css: { sync: ['static/catalog.css', 'static/shared.css'] },
            },
          },
        ],
      },
      'https://remote.example/catalog/mf-route-css.json': {
        css: [
          'static/shared.css',
          'static/catalog-route.css',
          'private.js',
          null,
        ],
      },
      'https://remote.example/billing/mf-manifest.json': {
        metaData: { publicPath: 'https://cdn.example/billing/' },
        exposes: [
          {
            path: './Billing',
            assets: { css: { sync: ['static/billing.css'] } },
          },
        ],
      },
      'https://remote.example/billing/mf-route-css.json': {
        css: ['static/billing-route.css'],
      },
    };
    const runtime = emittedRuntime(
      async input => {
        remoteRequests.push(input);
        if (!Object.hasOwn(jsonByUrl, input)) {
          throw new Error(`Unexpected remote asset ${input}`);
        }
        return Response.json(jsonByUrl[input]);
      },
      {
        remotes: [
          {
            alias: 'catalog',
            federationContainerName: 'catalog_container',
            entry: 'https://remote.example/catalog/mf-manifest.json',
          },
          {
            alias: 'billing',
            entry: 'https://remote.example/billing/mf-manifest.json',
          },
        ],
      },
    );
    const authored =
      '<link rel="stylesheet" href="https://remote.example/catalog/static/catalog.css" integrity="sha384-catalog" crossorigin="anonymous">';
    const catalogMarker =
      '<section title="rendered > catalog" data-modern-boundary-id="catalog_container" data-modern-mf-expose="./Catalog">catalog</section>';
    const billingMarker =
      '<section data-modern-mf-expose="./Billing" data-modern-boundary-id="billing">billing</section>';
    const source = textChunks([
      `<html><head>${sentinel}${authored}</head><body>shell`,
      catalogMarker.slice(0, 84),
      catalogMarker.slice(84),
      billingMarker,
      catalogMarker,
      '</body></html>',
    ]);
    const resource = (href: string) =>
      `<link href="${href}" rel="stylesheet" type="text/css" data-precedence="default">`;
    const response = yield* Effect.promise(() =>
      decorate(htmlResponse(source.body), { runtime }),
    );
    expect(yield* Effect.promise(() => response.text())).toBe(
      `<html><head>${routeLink}${authored}</head><body>shell` +
        resource('https://remote.example/catalog/static/shared.css') +
        resource('https://remote.example/catalog/static/catalog-route.css') +
        catalogMarker +
        resource('https://cdn.example/billing/static/billing.css') +
        resource('https://cdn.example/billing/static/billing-route.css') +
        billingMarker +
        catalogMarker +
        '</body></html>',
    );
    expect(remoteRequests).toEqual(Object.keys(jsonByUrl));
  }).pipe(Effect.runPromise));

it('delivers the shell before delayed remote discovery when both arrive in one producer chunk', () =>
  Effect.gen(function* () {
    const discoveryEntered = Promise.withResolvers<void>();
    const releaseManifest = Promise.withResolvers<void>();
    let discoveryFinished = false;
    const manifestUrl = 'https://remote.example/catalog/mf-manifest.json';
    const stylesUrl = 'https://remote.example/catalog/mf-route-css.json';
    const remoteRequests: string[] = [];
    const runtime = emittedRuntime(
      async input => {
        remoteRequests.push(input);
        if (input === manifestUrl) {
          discoveryEntered.resolve();
          await releaseManifest.promise;
          discoveryFinished = true;
          return Response.json({
            exposes: [
              {
                path: './Catalog',
                assets: { css: { sync: ['static/catalog.css'] } },
              },
            ],
          });
        }
        if (input === stylesUrl) return new Response(null, { status: 404 });
        throw new Error(`Unexpected remote request ${input}`);
      },
      { remotes: [{ alias: 'catalog', entry: manifestUrl }] },
    );
    const shell = `<html><head>${sentinel}</head><body><main>shell</main>`;
    const marker =
      '<section data-modern-boundary-id="catalog" data-modern-mf-expose="./Catalog">catalog</section>';
    const tail = '</body></html>';
    const source = textChunks([shell + marker + tail]);
    const response = yield* Effect.promise(() =>
      decorate(htmlResponse(source.body), { runtime }),
    );
    const reader = readerFor(response);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        releaseManifest.resolve();
        yield* Effect.promise(() => reader.cancel().catch(() => {}));
        reader.releaseLock();
      }),
    );

    const first = yield* Effect.promise(() => reader.read());
    expect(first.value).toEqual(
      encoder.encode(shell.replace(sentinel, routeLink)),
    );
    expect(first.done).toBe(false);
    expect(discoveryFinished).toBe(false);

    const deferredRead = reader.read();
    yield* Effect.promise(() => discoveryEntered.promise);
    expect(discoveryFinished).toBe(false);
    expect(source.pulls()).toBe(1);
    releaseManifest.resolve();
    expect((yield* Effect.promise(() => deferredRead)).value).toEqual(
      encoder.encode(
        '<link href="https://remote.example/catalog/static/catalog.css" rel="stylesheet" type="text/css" data-precedence="default">' +
          marker +
          tail,
      ),
    );
    expect(yield* Effect.promise(() => reader.read())).toEqual({
      value: undefined,
      done: true,
    });
    expect(remoteRequests).toEqual([manifestUrl, stylesUrl]);
    expect(source.body.locked).toBe(false);
  }).pipe(Effect.scoped, Effect.runPromise));

it('returns the worker response and shell while its real fragment stylesheet drain is pending', () =>
  Effect.gen(function* () {
    const fragment: Fragment = {
      remote: 'catalog',
      boundaryId: 'catalog',
      expose: './Catalog',
      path: '/fragments/catalog',
    };
    const serviceEntered = Promise.withResolvers<void>();
    const releaseService = Promise.withResolvers<void>();
    let stylesheetDrainFinished = false;
    const observed: {
      context?: FragmentContext;
      resolution?: Promise<FragmentResult>;
      drain?: Promise<string[]>;
    } = {};
    const shell = `<html><head>${sentinel}</head><body><main>early shell</main>`;
    const source = textChunks([shell, '</body></html>']);
    const runtime = emittedRuntime(undefined, {
      serviceBindings: [
        {
          binding: 'CATALOG',
          prefix: '/services/catalog',
          fragments: [fragment],
        },
      ],
      remotes: [
        {
          alias: 'catalog',
          entry: 'https://remote.example/catalog/mf-manifest.json',
        },
      ],
      workerModule: {
        requestHandler(
          _request: Request,
          options: {
            locals: { __modernDistributedSsrFragments: FragmentContext };
          },
        ) {
          const context = options.locals.__modernDistributedSsrFragments;
          observed.context = context;
          observed.resolution = Promise.resolve(
            context.resolve('catalog', './Catalog', { view: 'pending' }),
          );
          observed.drain = context.getStylesheetHrefs().then(hrefs => {
            stylesheetDrainFinished = true;
            return hrefs;
          });
          return htmlResponse(source.body);
        },
      },
    });
    const env: Bindings = {
      CATALOG: {
        async fetch() {
          serviceEntered.resolve();
          await releaseService.promise;
          return verifiedFragmentResponse(fragment, ['static/catalog.css']);
        },
      },
    };
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        releaseService.resolve();
        yield* Effect.promise(() =>
          Promise.resolve(reader?.cancel().catch(() => {})),
        );
        reader?.releaseLock();
        yield* Effect.promise(() => Promise.resolve(observed.resolution));
        yield* Effect.promise(() => Promise.resolve(observed.drain));
      }),
    );

    const response = yield* Effect.promise(() =>
      runtime.worker.fetch(new Request('https://worker.example/'), env),
    );
    yield* Effect.promise(() => serviceEntered.promise);
    expect(stylesheetDrainFinished).toBe(false);
    expect(source.pulls()).toBe(0);
    expect(source.body.locked).toBe(false);
    reader = readerFor(response);
    expect((yield* Effect.promise(() => reader.read())).value).toEqual(
      encoder.encode(shell.replace(sentinel, routeLink)),
    );
    expect(stylesheetDrainFinished).toBe(false);
    expect(observed.context?.getCurrentStylesheetHrefs()).toEqual([]);
    expect(source.pulls()).toBe(1);

    releaseService.resolve();
    yield* Effect.promise(() =>
      expect(observed.resolution).resolves.toMatchObject({
        status: 'ready',
      }),
    );
    yield* Effect.promise(() =>
      expect(observed.drain).resolves.toEqual([
        'https://remote.example/catalog/static/catalog.css',
      ]),
    );
    expect(stylesheetDrainFinished).toBe(true);
  }).pipe(Effect.scoped, Effect.runPromise));

it('reads fresh verified fragment CSS for later markers and repeated markers without public discovery', () =>
  Effect.gen(function* () {
    const catalog: Fragment = {
      remote: 'catalog',
      boundaryId: 'catalog',
      expose: './Catalog',
      path: '/fragments/catalog',
    };
    const billing: Fragment = {
      remote: 'billing',
      boundaryId: 'billing',
      expose: './Billing',
      path: '/fragments/billing',
    };
    const releaseBilling = Promise.withResolvers<void>();
    const publicRequests: string[] = [];
    const runtime = emittedRuntime(
      async input => {
        publicRequests.push(input);
        throw new Error(
          `Verified service CSS requested public manifest ${input}`,
        );
      },
      {
        serviceBindings: [
          {
            binding: 'CATALOG',
            prefix: '/services/catalog',
            fragments: [catalog],
          },
          {
            binding: 'BILLING',
            prefix: '/services/billing',
            fragments: [billing],
          },
        ],
        remotes: [catalog, billing].map(fragment => ({
          alias: fragment.remote,
          entry: `https://remote.example/${fragment.remote}/mf-manifest.json`,
        })),
      },
    );
    const env: Bindings = {
      CATALOG: {
        async fetch(request) {
          const props = JSON.parse(
            decodeURIComponent(
              request.headers.get('x-modern-distributed-ssr-props') ?? '',
            ),
          );
          return verifiedFragmentResponse(
            catalog,
            props.version === 'later'
              ? ['static/catalog.css', 'static/catalog-later.css']
              : ['static/catalog.css'],
          );
        },
      },
      BILLING: {
        async fetch() {
          await releaseBilling.promise;
          return verifiedFragmentResponse(billing, ['static/billing.css']);
        },
      },
    };
    const context = runtime.createDistributedSsrFragmentContext(
      new Request('https://worker.example/'),
      env,
    );
    if (context === undefined)
      throw new Error('Configured fragment context is absent');
    yield* Effect.promise(() =>
      expect(
        Promise.resolve(
          context.resolve('catalog', './Catalog', { version: 'initial' }),
        ),
      ).resolves.toMatchObject({ status: 'ready' }),
    );
    const pendingBilling = Promise.resolve(
      context.resolve('billing', './Billing', { version: 'initial' }),
    );
    const shell = `<html><head>${sentinel}</head><body>shell`;
    const catalogMarker =
      '<section data-modern-boundary-id="catalog" data-modern-mf-expose="./Catalog">catalog</section>';
    const billingMarker =
      '<section data-modern-boundary-id="billing" data-modern-mf-expose="./Billing">billing</section>';
    const tail = '</body></html>';
    const source = textChunks([
      shell,
      catalogMarker,
      billingMarker,
      billingMarker,
      catalogMarker + tail,
    ]);
    const resource = (href: string) =>
      `<link href="${href}" rel="stylesheet" type="text/css" data-precedence="default">`;
    const response = yield* Effect.promise(() =>
      decorate(htmlResponse(source.body), {
        runtime,
        fragments: context,
      }),
    );
    const reader = readerFor(response);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        releaseBilling.resolve();
        yield* Effect.promise(() => reader.cancel().catch(() => {}));
        reader.releaseLock();
        yield* Effect.promise(() => pendingBilling);
      }),
    );

    expect((yield* Effect.promise(() => reader.read())).value).toEqual(
      encoder.encode(
        shell.replace(
          sentinel,
          routeLink +
            resource('https://remote.example/catalog/static/catalog.css'),
        ),
      ),
    );
    expect((yield* Effect.promise(() => reader.read())).value).toEqual(
      encoder.encode(catalogMarker),
    );
    expect(context.getCurrentStylesheetHrefs('billing', './Billing')).toEqual(
      [],
    );
    expect((yield* Effect.promise(() => reader.read())).value).toEqual(
      encoder.encode(billingMarker),
    );
    expect(publicRequests).toEqual([]);

    releaseBilling.resolve();
    yield* Effect.promise(() =>
      expect(pendingBilling).resolves.toMatchObject({ status: 'ready' }),
    );
    expect((yield* Effect.promise(() => reader.read())).value).toEqual(
      encoder.encode(
        resource('https://remote.example/billing/static/billing.css') +
          billingMarker,
      ),
    );
    yield* Effect.promise(() =>
      expect(
        Promise.resolve(
          context.resolve('catalog', './Catalog', { version: 'later' }),
        ),
      ).resolves.toMatchObject({ status: 'ready' }),
    );
    expect((yield* Effect.promise(() => reader.read())).value).toEqual(
      encoder.encode(
        resource('https://remote.example/catalog/static/catalog-later.css') +
          catalogMarker +
          tail,
      ),
    );
    expect(yield* Effect.promise(() => reader.read())).toEqual({
      value: undefined,
      done: true,
    });
    expect(publicRequests).toEqual([]);
    expect(source.body.locked).toBe(false);
  }).pipe(Effect.scoped, Effect.runPromise));

describe('fragments whose components render the remote alias as their boundary id', () => {
  const header: Fragment = {
    remote: 'explore',
    boundaryId: 'verticalExplore',
    expose: './Header',
    path: '/fragments/header',
  };
  const recommendations: Fragment = {
    remote: 'explore',
    boundaryId: 'verticalExplore',
    expose: './Recommendations',
    path: '/fragments/recommendations',
  };
  const productPage: Fragment = {
    remote: 'decide',
    boundaryId: 'verticalDecide',
    expose: './ProductPage',
    path: '/fragments/product-page',
  };
  // Another remote whose container is named like the alias of `header`.
  const namesake: Fragment = {
    remote: 'legacy',
    boundaryId: 'explore',
    expose: './Header',
    path: '/fragments/legacy-header',
  };
  const element = (boundaryId: string, expose: string, content = '') =>
    `<div data-modern-boundary-id="${boundaryId}" data-modern-mf-expose="${expose}">${content}</div>`;
  const headerHtml = element('explore', './Header');
  const productPageHtml = element(
    'decide',
    './ProductPage',
    element('explore', './Recommendations'),
  );
  const exploreCss = 'https://explore.example/static/explore.css';
  const legacyCss = 'https://legacy.example/static/legacy.css';
  const decideCss = 'https://decide.example/static/decide.css';
  const binding = (fragments: [Fragment, ...Fragment[]]): ServiceBinding => ({
    binding: fragments[0].remote.toUpperCase(),
    prefix: `/services/${fragments[0].remote}`,
    fragments,
  });

  function aliasedShell() {
    const publicRequests: string[] = [];
    const runtime = emittedRuntime(
      async input => {
        publicRequests.push(input);
        return input.endsWith('/mf-route-css.json')
          ? Response.json({
              css: ['static/decide.css'],
            })
          : Response.json({ exposes: [] });
      },
      {
        serviceBindings: [
          binding([namesake]),
          binding([header, recommendations]),
          binding([productPage]),
        ],
        remotes: [header, productPage, namesake].map(fragment => ({
          alias: fragment.remote,
          federationContainerName: fragment.boundaryId,
          entry: `https://${fragment.remote}.example/mf-manifest.json`,
        })),
      },
    );
    const env: Bindings = {
      LEGACY: verifiedFragmentService(namesake, ['static/legacy.css']),
      EXPLORE: verifiedFragmentService(
        header,
        ['static/explore.css'],
        headerHtml,
      ),
      DECIDE: verifiedFragmentService(
        productPage,
        ['static/decide.css', exploreCss],
        productPageHtml,
      ),
    };
    const context = runtime.createDistributedSsrFragmentContext(
      new Request('https://worker.example/'),
      env,
    );
    if (context === undefined)
      throw new Error('Configured fragment context is absent');
    const render = async (body: string) =>
      (
        await decorate(
          htmlResponse(
            `<html><head>${sentinel}</head><body>${body}</body></html>`,
          ),
          { runtime, fragments: context },
        )
      ).text();
    return { context, publicRequests, render };
  }
  const stylesheets = (html: string) =>
    [...html.matchAll(/<link [^>]*href="([^"]+)"/gu)].map(([, href]) => href);

  it('links the verified stylesheets of a fragment and its nested remotes without public discovery', () =>
    Effect.gen(function* () {
      const { context, publicRequests, render } = aliasedShell();
      yield* Effect.promise(() =>
        expect(
          Promise.resolve(context.resolve('explore', './Header', {})),
        ).resolves.toMatchObject({ status: 'ready' }),
      );
      yield* Effect.promise(() =>
        expect(
          Promise.resolve(context.resolve('decide', './ProductPage', {})),
        ).resolves.toMatchObject({ status: 'ready' }),
      );

      const html = yield* Effect.promise(() =>
        render(headerHtml + productPageHtml),
      );

      expect(publicRequests).toEqual([]);
      expect(stylesheets(html)).toEqual([
        '/static/main.css',
        exploreCss,
        decideCss,
      ]);
    }).pipe(Effect.runPromise));

  it('attributes a boundary id shared by two remotes to the fragment that rendered it', () =>
    Effect.gen(function* () {
      const { context } = aliasedShell();
      yield* Effect.promise(() =>
        Promise.resolve(context.resolve('explore', './Header', {})),
      );
      expect(context.getCurrentStylesheetHrefs('explore', './Header')).toEqual([
        exploreCss,
      ]);

      yield* Effect.promise(() =>
        Promise.resolve(context.resolve('legacy', './Header', {})),
      );
      expect(context.getCurrentStylesheetHrefs('legacy', './Header')).toBe(
        undefined,
      );
      expect(context.getCurrentStylesheetHrefs('explore', './Header')).toEqual([
        exploreCss,
        legacyCss,
      ]);
    }).pipe(Effect.runPromise));

  it('still discovers the stylesheets of a configured remote that no verified fragment rendered', () =>
    Effect.gen(function* () {
      const { publicRequests, render } = aliasedShell();

      const html = yield* Effect.promise(() =>
        render(element('decide', './ProductPage')),
      );

      expect(publicRequests).toEqual([
        'https://decide.example/mf-manifest.json',
        'https://decide.example/mf-route-css.json',
      ]);
      expect(stylesheets(html)).toEqual(['/static/main.css', decideCss]);
    }).pipe(Effect.runPromise));

  it('reports the stylesheets of nested remotes with the fragment that composed them', async () => {
    const runtime = emittedRuntime(undefined, {
      serviceBindings: [binding([header])],
      remotes: [
        { alias: 'explore', entry: 'https://explore.example/mf-manifest.json' },
      ],
      moduleFederation: {
        name: 'verticalDecide',
        exposes: [{ path: './ProductPage', css: [] }],
        routeCss: ['/static/decide.css'],
      },
    });
    const request = localFragmentRequest('verticalDecide', './ProductPage');
    const env: Bindings = {
      EXPLORE: verifiedFragmentService(
        header,
        ['static/explore.css'],
        headerHtml,
      ),
    };
    const context = runtime.createDistributedSsrFragmentContext(request, env);
    if (context === undefined)
      throw new Error('Configured fragment context is absent');
    await context.resolve('explore', './Header', {});

    const response = await runtime.withRouteCssLinks(
      htmlResponse(
        `<html><head></head><body>${element('decide', './ProductPage', headerHtml)}</body></html>`,
      ),
      route,
      { routeAssets: {} },
      request,
      undefined,
      context,
    );

    expect(
      JSON.parse(
        response.headers.get('x-modern-distributed-ssr-css') ?? 'null',
      ),
    ).toEqual(['/static/decide.css', exploreCss]);
  });
});

it('preserves custom elements without treating their tag prefixes as raw text or stylesheet links', () =>
  Effect.gen(function* () {
    const manifestUrl = 'https://remote.example/catalog/mf-manifest.json';
    const stylesUrl = 'https://remote.example/catalog/mf-route-css.json';
    const cssHref = 'https://remote.example/catalog/static/catalog.css';
    const remoteRequests: string[] = [];
    const runtime = emittedRuntime(
      async input => {
        remoteRequests.push(input);
        if (input === manifestUrl) {
          return Response.json({
            exposes: [
              {
                path: './Catalog',
                assets: { css: { sync: ['static/catalog.css'] } },
              },
            ],
          });
        }
        if (input === stylesUrl) return new Response(null, { status: 404 });
        throw new Error(`Unexpected remote request ${input}`);
      },
      { remotes: [{ alias: 'catalog', entry: manifestUrl }] },
    );
    const shell = `<html><head>${sentinel}</head><body>`;
    const customElements =
      '<script-card><style-guide>custom content</style-guide></script-card>' +
      '<title-card>custom title</title-card><textarea-card>custom text</textarea-card>' +
      `<link-card rel="stylesheet" href="${cssHref}">custom link</link-card>`;
    const marker =
      '<section data-modern-boundary-id="catalog" data-modern-mf-expose="./Catalog">catalog</section>';
    const tail = '</body></html>';
    const source = textChunks([shell + customElements, marker + tail]);
    const response = yield* Effect.promise(() =>
      decorate(htmlResponse(source.body), { runtime }),
    );
    expect(
      new Uint8Array(yield* Effect.promise(() => response.arrayBuffer())),
    ).toEqual(
      encoder.encode(
        shell.replace(sentinel, routeLink) +
          customElements +
          `<link href="${cssHref}" rel="stylesheet" type="text/css" data-precedence="default">` +
          marker +
          tail,
      ),
    );
    expect(remoteRequests).toEqual([manifestUrl, stylesUrl]);
  }).pipe(Effect.runPromise));

it.each([
  {
    name: 'unterminated tag',
    chunks: [
      '<html><head></head><body>',
      `<section title="${'x'.repeat(64 * 1024)}`,
    ],
    message: /unterminated tag larger than 64 KiB/,
  },
  {
    name: 'unclosed head',
    chunks: [
      '<html><head>',
      ...Array.from({ length: 4 }, () => 'x'.repeat(64 * 1024)),
    ],
    message: /head exceeds 256 KiB/,
  },
])(
  'bounds an incomplete $name and cancels its producer with the same failure',
  ({ chunks, message }) =>
    Effect.gen(function* () {
      const source = textChunks([...chunks, '<p>must remain unconsumed</p>']);
      const response = yield* Effect.promise(() =>
        decorate(htmlResponse(source.body)),
      );
      const failure = yield* Effect.promise(() =>
        response.text().then(
          () => {
            throw new Error('Oversized HTML unexpectedly completed');
          },
          error => error,
        ),
      );
      expect(failure).toBeInstanceOf(RangeError);
      expect(failure.message).toMatch(message);
      expect(source.cancellations).toEqual([failure]);
      expect(source.pulls()).toBe(chunks.length);
      expect(source.body.locked).toBe(false);
    }).pipe(Effect.runPromise),
);

it('includes generated sentinel links and the closing tag in the head size bound', () =>
  Effect.gen(function* () {
    const source = textChunks([
      '<html><head>',
      'x'.repeat(256 * 1024 - '<head>'.length - routeLink.length),
      sentinel,
      '</head>',
      '<body>must remain unconsumed</body></html>',
    ]);
    const response = yield* Effect.promise(() =>
      decorate(htmlResponse(source.body)),
    );
    const failure = yield* Effect.promise(() =>
      response.text().then(
        () => {
          throw new Error('Transformed oversized head unexpectedly completed');
        },
        error => error,
      ),
    );
    expect(failure).toBeInstanceOf(RangeError);
    expect(failure.message).toMatch(/head exceeds 256 KiB/);
    expect(source.cancellations).toEqual([failure]);
    expect(source.pulls()).toBe(4);
    expect(source.body.locked).toBe(false);
  }).pipe(Effect.runPromise));

it.each([
  ['null HTML body', null, 'text/html; charset=utf-8', '0'],
  ['native Flight body', 'native Flight bytes', 'text/x-component', '19'],
] as const)(
  'passes through a %s and its original content length',
  (_name, body, contentType, contentLength) =>
    Effect.gen(function* () {
      const original = new Response(body, {
        status: 202,
        headers: {
          'content-type': contentType,
          'content-length': contentLength,
        },
      });
      const response = yield* Effect.promise(() => decorate(original));
      expect(response).toBe(original);
      expect(response.headers.get('content-length')).toBe(contentLength);
      expect(yield* Effect.promise(() => response.text())).toBe(body ?? '');
    }).pipe(Effect.runPromise),
);

function localFragmentRequest(boundaryId: string, expose: string) {
  return new Request('https://worker.example/en/_mf/fragment/mini-cart', {
    headers: {
      'x-modern-js-fragment-request': '1',
      'x-modern-distributed-ssr-boundary-id': boundaryId,
      'x-modern-distributed-ssr-expose': expose,
      'x-modern-distributed-ssr-props': encodeURIComponent('{}'),
      'x-modern-distributed-ssr-remote': 'checkout',
      'x-modern-distributed-ssr-source-url': 'https://shell.example/en',
    },
  });
}

it.each([
  [
    'its own expose',
    'verticalCheckout',
    './MiniCart',
    ['/static/css/async/async-index.css'],
  ],
  ['another container', 'verticalExplore', './MiniCart', []],
  ['an unpublished expose', 'verticalCheckout', './Unknown', []],
] as const)(
  'reports the rendering route stylesheets for a fragment request for %s',
  async (_name, boundaryId, expose, expected) => {
    const runtime = emittedRuntime(undefined, {
      moduleFederation: {
        name: 'verticalCheckout',
        exposes: [{ path: './MiniCart', css: [] }],
        routeCss: ['/static/css/async/async-index.css'],
      },
    });
    const response = await runtime.withRouteCssLinks(
      htmlResponse(
        `<!doctype html><html><head>${sentinel}</head><body>` +
          '<a data-modern-boundary-id="checkout" data-modern-mf-expose="./MiniCart">basket</a>' +
          '</body></html>',
      ),
      route,
      { routeAssets: { main: { assets: ['static/main.css'] } } },
      localFragmentRequest(boundaryId, expose),
    );
    expect(
      JSON.parse(
        response.headers.get('x-modern-distributed-ssr-css') ?? 'null',
      ),
    ).toEqual(expected);
  },
);
