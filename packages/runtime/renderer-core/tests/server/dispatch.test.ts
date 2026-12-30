import { Effect } from 'effect';
import {
  assertRendererIdentity,
  identityCacheKey,
  type RendererIdentity,
  resolveRenderer,
} from '../../src/identity';
import {
  type CachedNativeDocument,
  dispatchNativeNodeRequest,
  type NativeDispatchOptions,
  type NativeRequestContext,
  type NativeRequestHandler,
} from '../../src/server';

const identity: RendererIdentity = {
  renderer: 'solid',
  appId: 'dispatch-test',
  entryName: 'main',
  protocolVersion: 1,
  buildId: 'build-a',
};

function options(
  handler: NativeRequestHandler,
  overrides: Partial<NativeDispatchOptions> = {},
): NativeDispatchOptions {
  return {
    identity,
    loadManifest: () => ({
      rendererIdentity: identity,
      nativeRequestHandler: handler,
    }),
    context: { bindings: {} },
    ...overrides,
  };
}

function publicDocument(
  text: string,
  context: NativeRequestContext,
  statusText?: string,
): Response {
  context.session.resolveResponse({
    kind: 'document',
    status: 200,
    ...(statusText === undefined ? {} : { statusText }),
    headers: [['content-type', 'text/html; charset=utf-8']],
    cache: { mode: 'public', maxAgeSeconds: 60 },
  });
  context.session.startRendering();
  return context.session.respond(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }),
  );
}

function store() {
  const { promise: written, resolve } = Promise.withResolvers<void>();
  const documents = new Map<string, CachedNativeDocument>();
  return {
    documents,
    written,
    get: rstest.fn((key: string) => Promise.resolve(documents.get(key))),
    set: rstest.fn(async (key: string, value: CachedNativeDocument) => {
      documents.set(key, value);
      resolve();
    }),
  };
}

describe('production native Node Fetch dispatch', () => {
  it('validates generic selected renderer tokens and keeps identity equality exact', () => {
    const fourth = { ...identity, renderer: 'fourth-native' };
    expect(resolveRenderer(fourth.renderer)).toBe('fourth-native');
    expect(() => assertRendererIdentity({ ...fourth }, fourth)).not.toThrow();
    expect(() =>
      assertRendererIdentity({ ...fourth, renderer: 'another-native' }, fourth),
    ).toThrow('conflicts with the application build');
    for (const renderer of [
      '',
      'Fourth-native',
      'fourth/native',
      'fourth native',
      '-fourth',
      'fourth-',
      'fourth--native',
      'fourth\n',
    ]) {
      expect(() => identityCacheKey({ ...identity, renderer })).toThrow(
        'Unsupported UltraModern renderer',
      );
    }
  });

  it('rejects RSC before manifest imports, matching or cache lookup', () =>
    Effect.gen(function* () {
      const loadManifest = rstest.fn();
      const cache = store();
      for (const header of ['x-rsc-tree', 'x-rsc-action']) {
        const response = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(
            new Request('https://example.test/static/file', {
              headers: { [header]: '' },
            }),
            options(rstest.fn(), { loadManifest, cache }),
          ),
        );
        expect(response.status).toBe(400);
        const actual2 = yield* Effect.promise(() => response.json());
        expect(actual2).toEqual({
          code: 'unsupported-renderer-capability',
          capability: 'rsc',
        });
      }
      expect(loadManifest).not.toHaveBeenCalled();
      expect(cache.get).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('preserves terminal binary bytes, status text, content type and repeated cookies', () =>
    Effect.gen(function* () {
      let context: NativeRequestContext | undefined;
      const headers = new Headers({
        'content-type': 'application/x-native-data',
        'x-native': 'yes',
      });
      headers.append('set-cookie', 'first=1; Path=/; HttpOnly');
      headers.append(
        'set-cookie',
        'second=2; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/',
      );
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/data'),
          options((_request, requestContext) => {
            context = requestContext;
            return new Response(new Uint8Array([0, 255, 128, 13, 10]), {
              status: 201,
              statusText: 'Native Created',
              headers,
            });
          }),
        ),
      );
      expect(response.status).toBe(201);
      expect(response.statusText).toBe('Native Created');
      expect(context?.session.committedPolicy?.statusText).toBe(
        'Native Created',
      );
      expect(context?.session.ownsResponseBody(response)).toBe(true);
      expect(response.headers.get('content-type')).toBe(
        'application/x-native-data',
      );
      expect(response.headers.getSetCookie()).toEqual(headers.getSetCookie());
      const value2 = yield* Effect.promise(() => response.arrayBuffer());
      expect(new Uint8Array(value2)).toEqual(
        new Uint8Array([0, 255, 128, 13, 10]),
      );
    }).pipe(Effect.runPromise));

  it.each([204, 205, 304])('preserves bodyless HTTP %s', status =>
    Effect.gen(function* () {
      let context: NativeRequestContext | undefined;
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/empty'),
          options((_request, requestContext) => {
            context = requestContext;
            return new Response(null, {
              status,
              statusText: 'Native Empty',
              headers: { 'x-empty': 'true' },
            });
          }),
        ),
      );
      expect(response.status).toBe(status);
      expect(response.statusText).toBe('Native Empty');
      expect(context?.session.committedPolicy?.statusText).toBe('Native Empty');
      expect(context?.session.ownsResponseBody(response)).toBe(true);
      expect(response.body).toBeNull();
      expect(response.headers.get('x-empty')).toBe('true');
    }).pipe(Effect.runPromise),
  );

  it('preserves terminal redirect and non-HTML error without document cache admission', () =>
    Effect.gen(function* () {
      const cache = store();
      const redirect = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/redirect'),
          options(
            () =>
              new Response(null, {
                status: 307,
                headers: { location: '/target' },
              }),
            { cache },
          ),
        ),
      );
      expect(redirect.status).toBe(307);
      expect(redirect.headers.get('location')).toBe('/target');
      const error = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/error'),
          options(
            () =>
              new Response('denied', {
                status: 401,
                headers: { 'content-type': 'text/plain' },
              }),
            { cache },
          ),
        ),
      );
      expect(error.status).toBe(401);
      const actual2 = yield* Effect.promise(() => error.text());
      expect(actual2).toBe('denied');
      expect(error.headers.get('content-type')).toBe('text/plain');
      expect(cache.set).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('cancels HEAD bodies and disposes exactly once', () =>
    Effect.gen(function* () {
      const cleanup = rstest.fn();
      const cancelled = rstest.fn();
      const cache = store();
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/', { method: 'HEAD' }),
          options(
            (_request, context) => {
              context.session.registerCleanup(cleanup);
              return new Response(new ReadableStream({ cancel: cancelled }), {
                status: 202,
                headers: { 'content-type': 'text/html', 'x-native': 'head' },
              });
            },
            { cache },
          ),
        ),
      );
      expect(response.body).toBeNull();
      expect(response.status).toBe(202);
      expect(response.headers.get('x-native')).toBe('head');
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(cache.get).not.toHaveBeenCalled();
      expect(cache.set).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('stops waiting for a manifest load or error fallback after request cancellation', async () => {
    for (const stage of ['manifest', 'fallback'] as const) {
      const controller = new AbortController();
      const { promise: stageStarted, resolve: reached } =
        Promise.withResolvers<void>();
      const pending = () => {
        reached();
        return Promise.withResolvers<never>().promise;
      };
      const handler = rstest.fn(() => {
        throw new Error('handler failure');
      });
      const dispatched = dispatchNativeNodeRequest(
        new Request('https://example.test/', { signal: controller.signal }),
        options(handler, {
          ...(stage === 'manifest'
            ? { loadManifest: pending as never }
            : { onError: pending as never }),
        }),
      );
      await stageStarted;
      controller.abort(new Error(`${stage} disconnected`));
      await expect(dispatched).rejects.toThrow(`${stage} disconnected`);
    }
  });

  it('stops waiting for a selective-SSR matcher after request cancellation', async () => {
    const controller = new AbortController();
    const { promise: matchStarted, resolve: matched } =
      Promise.withResolvers<void>();
    const handler = rstest.fn();
    const dispatched = dispatchNativeNodeRequest(
      new Request('https://example.test/', { signal: controller.signal }),
      options(handler, {
        context: { bindings: {}, serverConfig: { ssrByRouteIds: ['main'] } },
        loadManifest: () => ({
          rendererIdentity: identity,
          nativeRequestHandler: handler,
          nativeCSRRequestHandler: handler,
          nativeMatchRouteIds: () => {
            matched();
            return Promise.withResolvers<never>().promise;
          },
        }),
      }),
    );
    await matchStarted;
    controller.abort(new Error('client disconnected'));
    await expect(dispatched).rejects.toThrow('client disconnected');
    expect(handler).not.toHaveBeenCalled();
  });

  it('stops waiting for a cache lookup after request cancellation', async () => {
    const controller = new AbortController();
    const { promise: lookupStarted, resolve: looked } =
      Promise.withResolvers<void>();
    const handler = rstest.fn();
    const onCacheError = rstest.fn();
    const dispatched = dispatchNativeNodeRequest(
      new Request('https://example.test/', { signal: controller.signal }),
      options(handler, {
        cache: {
          get: () => {
            looked();
            return Promise.withResolvers<never>().promise;
          },
          set: rstest.fn(),
        },
        onCacheError,
      }),
    );
    await lookupStarted;
    controller.abort(new Error('client disconnected'));
    await expect(dispatched).rejects.toThrow('client disconnected');
    expect(handler).not.toHaveBeenCalled();
    expect(onCacheError).not.toHaveBeenCalled();
  });

  it('stops waiting for a handler that ignores request cancellation', async () => {
    const controller = new AbortController();
    const { promise: handlerStarted, resolve: started } =
      Promise.withResolvers<(response: Response) => void>();
    const fallback = rstest.fn();
    const dispatched = dispatchNativeNodeRequest(
      new Request('https://example.test/', { signal: controller.signal }),
      options(
        () => {
          const { promise, resolve } = Promise.withResolvers<Response>();
          started(resolve);
          return promise;
        },
        { onError: fallback },
      ),
    );
    const finish = await handlerStarted;
    controller.abort(new Error('client disconnected'));
    await expect(dispatched).rejects.toThrow('client disconnected');
    expect(fallback).not.toHaveBeenCalled();
    // The late response is discarded, not left with an unread body.
    const { promise: cancellation, resolve } = Promise.withResolvers<void>();
    const cancelled = rstest.fn(() => resolve());
    finish(new Response(new ReadableStream({ cancel: cancelled })));
    await cancellation;
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it('answers HEAD without waiting on, or failing with, its body cancellation', () =>
    Effect.gen(function* () {
      for (const cancel of [
        () => Promise.withResolvers<never>().promise,
        () => Promise.reject(new Error('cancel failed')),
      ]) {
        const response = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(
            new Request('https://example.test/', { method: 'HEAD' }),
            options(
              () =>
                new Response(new ReadableStream({ cancel }), {
                  status: 200,
                  headers: { 'content-type': 'text/html' },
                }),
            ),
          ),
        );
        expect(response.status).toBe(200);
        expect(response.body).toBeNull();
      }
    }).pipe(Effect.runPromise));

  it('rejects conflicting bundle identity before lookup or handler execution', () =>
    Effect.gen(function* () {
      const handler = rstest.fn();
      const cache = store();
      const fallback = rstest.fn();
      yield* Effect.promise(() =>
        expect(
          dispatchNativeNodeRequest(
            new Request('https://example.test/'),
            options(handler, {
              loadManifest: () => ({
                rendererIdentity: { ...identity, buildId: 'stale' },
                nativeRequestHandler: handler,
              }),
              cache,
              onError: fallback,
            }),
          ),
        ).rejects.toThrow('Renderer identity conflicts'),
      );
      expect(handler).not.toHaveBeenCalled();
      expect(cache.get).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('writes only after bytes complete and cleanup succeeds, then reuses the exact bytes', () =>
    Effect.gen(function* () {
      const cleanup = rstest.fn();
      const cache = store();
      let matchedContext: NativeRequestContext | undefined;
      const handler = rstest.fn((_request, context: NativeRequestContext) => {
        context.session.registerCleanup(cleanup);
        return publicDocument('<html>native</html>', context, 'Native Cached');
      });
      const selected = options(handler, {
        cache,
        context: {
          bindings: {},
          serverConfig: { ssrByRouteIds: ['main'] },
        },
        loadManifest: () => ({
          rendererIdentity: identity,
          nativeRequestHandler: handler,
          nativeMatchRouteIds: (_request, context) => {
            matchedContext = context;
            return ['main'];
          },
        }),
      });
      const first = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          selected,
        ),
      );
      expect(cache.set).not.toHaveBeenCalled();
      expect(first.statusText).toBe('Native Cached');
      const actual2 = yield* Effect.promise(() => first.text());
      expect(actual2).toBe('<html>native</html>');
      expect(cache.set).toHaveBeenCalledTimes(1);
      expect(cleanup).toHaveBeenCalledTimes(1);
      const second = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          selected,
        ),
      );
      expect(second.statusText).toBe('Native Cached');
      expect(matchedContext?.session.committedPolicy?.statusText).toBe(
        'Native Cached',
      );
      expect(matchedContext?.session.ownsResponseBody(second)).toBe(true);
      const actual3 = yield* Effect.promise(() => second.text());
      expect(actual3).toBe('<html>native</html>');
      expect(handler).toHaveBeenCalledTimes(1);
    }).pipe(Effect.runPromise));

  it('renders HEAD without a body even when GET has warmed the cache', () =>
    Effect.gen(function* () {
      const cache = store();
      const handler = rstest.fn((_request, context: NativeRequestContext) =>
        publicDocument('<html>native</html>', context),
      );
      const warm = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          options(handler, { cache }),
        ),
      );
      const actual2 = yield* Effect.promise(() => warm.text());
      expect(actual2).toBe('<html>native</html>');
      expect(cache.set).toHaveBeenCalledTimes(1);
      const head = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/', { method: 'HEAD' }),
          options(handler, { cache }),
        ),
      );
      expect(head.status).toBe(200);
      expect(head.body).toBeNull();
      expect(head.headers.get('content-type')).toBe('text/html; charset=utf-8');
      // Only GET reads the cache; HEAD renders and discards its own body.
      expect(cache.get).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledTimes(2);
    }).pipe(Effect.runPromise));

  it('ends the response without waiting for a stalled cache write', () =>
    Effect.gen(function* () {
      const cache = store();
      cache.set.mockImplementation(
        () => Promise.withResolvers<never>().promise,
      );
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          options(
            (_request, context) =>
              publicDocument('<html>native</html>', context),
            { cache },
          ),
        ),
      );
      const actual2 = yield* Effect.promise(() => response.text());
      expect(actual2).toBe('<html>native</html>');
      expect(cache.set).toHaveBeenCalledTimes(1);
    }).pipe(Effect.runPromise));

  it('replays a cached document with the Age elapsed since it was stored', () =>
    Effect.gen(function* () {
      const cache = store();
      const handler = rstest.fn((_request, context: NativeRequestContext) => {
        context.session.resolveResponse({
          kind: 'document',
          status: 200,
          headers: [
            ['content-type', 'text/html; charset=utf-8'],
            ['cache-control', 'public, max-age=60'],
          ],
          cache: { mode: 'public', maxAgeSeconds: 60 },
        });
        context.session.startRendering();
        return context.session.respond(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('<html>aged</html>'));
              controller.close();
            },
          }),
        );
      });
      const selected = options(handler, { cache });
      const storedAt = 1_800_000_000_000;
      const now = rstest.spyOn(Date, 'now').mockReturnValue(storedAt);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          now.mockRestore();
        }),
      );

      const first = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/aged'),
          selected,
        ),
      );
      expect(first.headers.has('age')).toBe(false);
      const actual2 = yield* Effect.promise(() => first.text());
      expect(actual2).toBe('<html>aged</html>');
      expect(cache.set).toHaveBeenCalledTimes(1);
      now.mockReturnValue(storedAt + 25_900);
      const replay = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/aged'),
          selected,
        ),
      );
      expect(replay.headers.get('cache-control')).toBe('public, max-age=60');
      expect(replay.headers.get('age')).toBe('25');
      const actual3 = yield* Effect.promise(() => replay.text());
      expect(actual3).toBe('<html>aged</html>');
      expect(handler).toHaveBeenCalledTimes(1);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('partitions identical URLs by app, entry, renderer, protocol and hydration build', () =>
    Effect.gen(function* () {
      const cache = store();
      for (const selectedIdentity of [
        identity,
        { ...identity, appId: 'other' },
        { ...identity, entryName: 'admin' },
        { ...identity, renderer: 'octane' as const },
        { ...identity, renderer: 'fourth-native' },
        { ...identity, buildId: 'build-b' },
      ]) {
        const handler = (_request: Request, context: NativeRequestContext) =>
          publicDocument(identityCacheKey(selectedIdentity), context);
        const response = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(
            new Request('https://example.test/'),
            options(handler, {
              identity: selectedIdentity,
              loadManifest: () => ({
                rendererIdentity: selectedIdentity,
                nativeRequestHandler: handler,
              }),
              cache,
            }),
          ),
        );
        const actual2 = yield* Effect.promise(() => response.text());
        expect(actual2).toBe(identityCacheKey(selectedIdentity));
      }
      expect(cache.documents.size).toBe(6);
      expect(new Set(cache.get.mock.calls.map(([key]) => key)).size).toBe(6);
    }).pipe(Effect.runPromise));

  it.each([
    { method: 'POST' },
    { headers: { cookie: 'user=one' } },
    { headers: { authorization: 'Bearer token' } },
    { headers: { 'cache-control': 'no-cache' } },
    { headers: { 'cache-control': 'no-store' } },
    { headers: { 'cache-control': 'max-age=0' } },
    { headers: { 'Cache-Control': 'public, MaX-aGe = 0 , max-stale=30' } },
    { headers: { 'cache-control': 'max-age="0"' } },
    { headers: { 'cache-control': 'max-age=000' } },
    { headers: { 'cache-control': 'max-age=3600, max-age=10' } },
    { headers: { 'If-None-Match': 'W/"current"' } },
    { headers: { 'if-none-match': '' } },
    { headers: { 'If-Modified-Since': 'Wed, 07 Oct 2026 10:00:00 GMT' } },
    { headers: { 'if-modified-since': '' } },
    { headers: { 'If-Match': '"other"' } },
    { headers: { 'If-Unmodified-Since': 'Wed, 07 Oct 2026 10:00:00 GMT' } },
    { headers: { pragma: 'no-cache' } },
    { headers: { pragma: 'extension, No-Cache' } },
    { headers: { 'cache-control': 'min-fresh=10' } },
    { headers: { range: 'bytes=0-5' } },
  ])(
    'bypasses cache before lookup for private or non-document request %j',
    requestOptions =>
      Effect.gen(function* () {
        const cache = store();
        let renders = 0;
        const handler = rstest.fn(
          (_request: Request, context: NativeRequestContext) =>
            publicDocument(`render ${++renders}`, context),
        );
        const selected = options(handler, { cache });
        const first = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(
            new Request('https://example.test/'),
            selected,
          ),
        );
        const actual2 = yield* Effect.promise(() => first.text());
        expect(actual2).toBe('render 1');
        expect(cache.set).toHaveBeenCalledTimes(1);
        cache.get.mockClear();
        cache.set.mockClear();
        const request = new Request('https://example.test/', requestOptions);
        const response = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(request, selected),
        );
        const actual3 = yield* Effect.promise(() => response.text());
        expect(actual3).toBe('render 2');
        expect(handler).toHaveBeenCalledTimes(2);
        const second = handler.mock.calls[1];
        if (second === undefined) throw new Error('Missing second request');
        expect([...second[0].headers]).toEqual([...request.headers]);
        expect(cache.get).not.toHaveBeenCalled();
        expect(cache.set).not.toHaveBeenCalled();
      }).pipe(Effect.runPromise),
  );

  it.each([
    ['If-None-Match', 'W/"current"'],
    ['If-Modified-Since', 'Wed, 07 Oct 2026 10:00:00 GMT'],
  ])('preserves live native validation for %s', (name, value) =>
    Effect.gen(function* () {
      const cache = store();
      const handler = rstest.fn(
        (request: Request, context: NativeRequestContext) => {
          if (request.headers.has(name)) {
            expect(request.headers.get(name)).toBe(value);
            return new Response(null, {
              status: 304,
              headers: { etag: 'W/"current"', 'x-native-validation': name },
            });
          }
          return publicDocument('cached document', context);
        },
      );
      const selected = options(handler, { cache });
      const first = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          selected,
        ),
      );
      const actual2 = yield* Effect.promise(() => first.text());
      expect(actual2).toBe('cached document');
      expect(cache.set).toHaveBeenCalledTimes(1);
      cache.get.mockClear();
      cache.set.mockClear();
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/', { headers: { [name]: value } }),
          selected,
        ),
      );
      expect(response.status).toBe(304);
      expect(response.body).toBeNull();
      expect(response.headers.get('etag')).toBe('W/"current"');
      expect(response.headers.get('x-native-validation')).toBe(name);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(cache.get).not.toHaveBeenCalled();
      expect(cache.set).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise),
  );

  it.each(['public, max-age=60', 'max-age=01', 'x-max-age=0'])(
    'retains cache reuse for request Cache-Control %s',
    cacheControl =>
      Effect.gen(function* () {
        const cache = store();
        const handler = rstest.fn(
          (_request: Request, context: NativeRequestContext) =>
            publicDocument('cached document', context),
        );
        const selected = options(handler, { cache });
        const first = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(
            new Request('https://example.test/'),
            selected,
          ),
        );
        const actual2 = yield* Effect.promise(() => first.text());
        expect(actual2).toBe('cached document');
        cache.get.mockClear();
        cache.set.mockClear();
        const response = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(
            new Request('https://example.test/', {
              headers: { 'cache-control': cacheControl },
            }),
            selected,
          ),
        );
        const actual3 = yield* Effect.promise(() => response.text());
        expect(actual3).toBe('cached document');
        expect(handler).toHaveBeenCalledTimes(1);
        expect(cache.get).toHaveBeenCalledTimes(1);
        expect(cache.set).not.toHaveBeenCalled();
      }).pipe(Effect.runPromise),
  );

  it.each([
    ['max-age=10', false],
    ['max-age="10"', false],
    ['public, max-age=30', false],
    ['public, max-age=31', true],
    ['max-age=60', true],
  ])(
    'compares the cached age with request Cache-Control %s',
    async (cacheControl, reused) => {
      const cache = store();
      let renders = 0;
      const handler = rstest.fn(
        (_request: Request, context: NativeRequestContext) =>
          publicDocument(`render ${++renders}`, context),
      );
      const selected = options(handler, { cache });
      await (
        await dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          selected,
        )
      ).text();
      for (const [key, document] of cache.documents)
        cache.documents.set(key, {
          ...document,
          storedAt: document.storedAt - 30_000,
        });
      const response = await dispatchNativeNodeRequest(
        new Request('https://example.test/', {
          headers: { 'cache-control': cacheControl },
        }),
        selected,
      );
      expect(await response.text()).toBe(reused ? 'render 1' : 'render 2');
      expect(handler).toHaveBeenCalledTimes(reused ? 1 : 2);
    },
  );

  it.each(['__loader=route', '__ssrDirect=1'])(
    'bypasses loader protocol cache before lookup: %s',
    query =>
      Effect.gen(function* () {
        const cache = store();
        const response = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(
            new Request(`https://example.test/?${query}`),
            options(() => Response.json({ ok: true }), { cache }),
          ),
        );
        yield* Effect.promise(() => response.text());
        expect(cache.get).not.toHaveBeenCalled();
        expect(cache.set).not.toHaveBeenCalled();
      }).pipe(Effect.runPromise),
  );

  it.each([
    ['set-cookie', 'late=1'],
    ['cache-control', 'private'],
    ['vary', 'Accept-Language'],
  ])(
    'rejects mutable delivered privacy header %s at cache commit',
    (name, value) =>
      Effect.gen(function* () {
        const cache = store();
        const response = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(
            new Request('https://example.test/'),
            options((_request, context) => publicDocument('private', context), {
              cache,
            }),
          ),
        );
        response.headers.append(name, value);
        yield* Effect.promise(() => response.text());
        expect(cache.set).not.toHaveBeenCalled();
      }).pipe(Effect.runPromise),
  );

  it('bounds capture memory without interrupting native body delivery', () =>
    Effect.gen(function* () {
      const cache = store();
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          options(
            (_request, context) =>
              publicDocument('more than five bytes', context),
            { cache, maxCacheBytes: 5 },
          ),
        ),
      );
      const actual2 = yield* Effect.promise(() => response.text());
      expect(actual2).toBe('more than five bytes');
      expect(cache.set).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('uses native route IDs for selected CSR and never caches fallback', () =>
    Effect.gen(function* () {
      const cache = store();
      const ssr = rstest.fn();
      const cleanup = rstest.fn();
      const bindings = { trace: 'native-route-scope' };
      const match = rstest.fn(
        (request: Request, context: NativeRequestContext) => {
          expect(context.session.request).toBe(request);
          expect(context.session.platform.bindings).toBe(bindings);
          context.session.registerCleanup(cleanup);
          return ['layout', 'excluded'];
        },
      );
      const csr = rstest.fn((_request, context: NativeRequestContext) =>
        publicDocument('native CSR shell', context),
      );
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/excluded'),
          options(ssr, {
            cache,
            context: {
              bindings,
              serverConfig: { ssrByRouteIds: ['included'] },
            },
            loadManifest: () => ({
              rendererIdentity: identity,
              nativeRequestHandler: ssr,
              nativeCSRRequestHandler: csr,
              nativeMatchRouteIds: match,
            }),
          }),
        ),
      );
      const actual2 = yield* Effect.promise(() => response.text());
      expect(actual2).toBe('native CSR shell');
      expect(match).toHaveBeenCalledTimes(1);
      expect(ssr).not.toHaveBeenCalled();
      expect(csr).toHaveBeenCalledTimes(1);
      const [matched] = match.mock.calls;
      const [rendered] = csr.mock.calls;
      if (matched === undefined || rendered === undefined) {
        throw new Error('Missing match or CSR call');
      }
      expect(matched[1]).toBe(rendered[1]);
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(cache.get).not.toHaveBeenCalled();
      expect(cache.set).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('allows a selected pre-commit fallback after failed cleanup, without caching', () =>
    Effect.gen(function* () {
      const cleanup = rstest.fn();
      const cache = store();
      const fallback = rstest.fn(
        (_error, _request, context: NativeRequestContext) => {
          expect(cleanup).toHaveBeenCalledTimes(1);
          return publicDocument('selected fallback', context);
        },
      );
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          options(
            (_request, context) => {
              context.session.registerCleanup(cleanup);
              throw new Error('pre-shell failure');
            },
            { cache, onError: fallback },
          ),
        ),
      );
      const actual2 = yield* Effect.promise(() => response.text());
      expect(actual2).toBe('selected fallback');
      expect(fallback).toHaveBeenCalledTimes(1);
      expect(cache.set).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('never selects a fallback after header commit', () =>
    Effect.gen(function* () {
      const fallback = rstest.fn();
      yield* Effect.promise(() =>
        expect(
          dispatchNativeNodeRequest(
            new Request('https://example.test/'),
            options(
              (_request, context) => {
                publicDocument('committed', context);
                throw new Error('after commit');
              },
              { onError: fallback },
            ),
          ),
        ).rejects.toThrow('after commit'),
      );
      expect(fallback).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('does not cache cancelled streaming bodies and disposes once', () =>
    Effect.gen(function* () {
      const cache = store();
      const cleanup = rstest.fn();
      const cancelled = rstest.fn();
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          options(
            (_request, context) => {
              context.session.resolveResponse({
                kind: 'document',
                status: 200,
                headers: [['content-type', 'text/html']],
                cache: { mode: 'public', maxAgeSeconds: 60 },
              });
              context.session.registerCleanup(cleanup);
              return context.session.respond(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode('shell'));
                  },
                  cancel: cancelled,
                }),
              );
            },
            { cache },
          ),
        ),
      );
      const reader = response.body!.getReader();
      expect(
        new TextDecoder().decode(
          (yield* Effect.promise(() => reader.read())).value,
        ),
      ).toBe('shell');
      yield* Effect.promise(() => reader.cancel('client disconnected'));
      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(cache.set).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('cancels a cached body without waiting on, or failing with, its source cancellation', () =>
    Effect.gen(function* () {
      for (const cancel of [
        () => Promise.withResolvers<never>().promise,
        () => Promise.reject(new Error('cancel failed')),
      ]) {
        const cache = store();
        const cleanup = rstest.fn();
        const response = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(
            new Request('https://example.test/'),
            options(
              (_request, context) => {
                context.session.resolveResponse({
                  kind: 'document',
                  status: 200,
                  headers: [['content-type', 'text/html']],
                  cache: { mode: 'public', maxAgeSeconds: 60 },
                });
                context.session.registerCleanup(cleanup);
                return context.session.respond(
                  new ReadableStream({
                    start(controller) {
                      controller.enqueue(new TextEncoder().encode('shell'));
                    },
                    cancel,
                  }),
                );
              },
              { cache },
            ),
          ),
        );
        const reader = response.body!.getReader();
        yield* Effect.promise(() => reader.read());
        yield* Effect.promise(() =>
          expect(reader.cancel('client disconnected')).resolves.toBe(undefined),
        );
        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(cache.set).not.toHaveBeenCalled();
      }
    }).pipe(Effect.runPromise));

  it('closes the consumer before transport confirmation and checks final wire privacy', () =>
    Effect.gen(function* () {
      const cache = store();
      const { promise: delivery, resolve: confirm } = Promise.withResolvers<
        Headers | undefined
      >();
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          options(
            (_request, context) => publicDocument('completed shell', context),
            {
              cache,
              confirmDelivery: () => delivery,
            },
          ),
        ),
      );
      const actual2 = yield* Effect.promise(() => response.text());
      expect(actual2).toBe('completed shell');
      expect(cache.set).not.toHaveBeenCalled();
      confirm(
        new Headers({
          'content-type': 'text/html',
          'set-cookie': 'late-middleware=1',
        }),
      );
      yield* Effect.promise(() => delivery);
      yield* Effect.promise(() => Promise.resolve());
      expect(cache.set).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('stores only after successful transport confirmation', () =>
    Effect.gen(function* () {
      const cache = store();
      const { promise: delivery, resolve: confirm } = Promise.withResolvers<
        Headers | undefined
      >();
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          options(
            (_request, context) => publicDocument('delivered shell', context),
            {
              cache,
              confirmDelivery: () => delivery,
            },
          ),
        ),
      );
      yield* Effect.promise(() => response.text());
      expect(cache.set).not.toHaveBeenCalled();
      confirm(new Headers({ 'content-type': 'text/html', 'x-wire': 'final' }));
      yield* Effect.promise(() => delivery);
      yield* Effect.promise(() => cache.written);
      expect(cache.set).toHaveBeenCalledTimes(1);
      const [stored] = cache.documents.values();
      if (stored === undefined) throw new Error('Missing cached document');
      expect(stored.headers).toContainEqual([
        'content-type',
        'text/html; charset=utf-8',
      ]);
      expect(stored.headers.map(([name]) => name)).not.toContain('x-wire');
    }).pipe(Effect.runPromise));

  it('stores the renderer fields so a cache hit does not repeat host headers', () =>
    Effect.gen(function* () {
      const cache = store();
      let renders = 0;
      const host = (response: Response) => {
        // The Node host merges configured cumulative fields in place.
        response.headers.append('link', '</host.css>; rel=preload; as=style');
        return response;
      };
      const selected = options(
        (_request, context) => publicDocument(`render ${++renders}`, context),
        {
          cache,
          confirmDelivery: response =>
            Promise.resolve(new Headers(response.headers)),
        },
      );
      const value2 = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          selected,
        ),
      );
      const first = host(value2);
      yield* Effect.promise(() => first.text());
      yield* Effect.promise(() => cache.written);
      const value3 = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          selected,
        ),
      );
      const hit = host(value3);
      const actual4 = yield* Effect.promise(() => hit.text());
      expect(actual4).toBe('render 1');
      expect(hit.headers.get('link')).toBe(
        '</host.css>; rel=preload; as=style',
      );
    }).pipe(Effect.runPromise));

  const ageHeaders = {
    '50': { age: '50' },
    '60': { age: '60' },
    'date-50': { date: 'Fri, 15 Jan 2027 07:59:10 GMT' },
  };
  it.each<[string, keyof typeof ageHeaders | undefined, number | undefined]>([
    ['public, max-age=10', undefined, 10_000],
    ['public, max-age=30, s-maxage=5', undefined, 5_000],
    ['public, max-age=0', undefined, undefined],
    ['public, max-age=60', '50', 10_000],
    ['public, max-age=60', '60', undefined],
    ['public, max-age=60', 'date-50', 10_000],
  ])(
    'stores no longer than confirmed Cache-Control %s with Age %s allows',
    (cacheControl, age, remaining) =>
      Effect.gen(function* () {
        // HTTP dates discard milliseconds. Exercise that boundary without
        // letting runner scheduling consume the remaining cache lifetime.
        const checkedAt = 1_800_000_000_999;
        const clock = rstest.spyOn(Date, 'now').mockReturnValue(checkedAt);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            clock.mockRestore();
          }),
        );

        const cache = store();
        const response = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(
            new Request('https://example.test/'),
            options(
              (_request, context) => publicDocument('delivered shell', context),
              {
                cache,
                confirmDelivery: () =>
                  Promise.resolve(
                    new Headers({
                      'content-type': 'text/html',
                      'cache-control': cacheControl,
                      ...(age === undefined ? {} : ageHeaders[age]),
                    }),
                  ),
              },
            ),
          ),
        );
        yield* Effect.promise(() => response.text());
        yield* Effect.sleep(1);
        const [stored] = cache.documents.values();
        if (remaining === undefined) expect(stored).toBeUndefined();
        else {
          if (stored === undefined) throw new Error('Missing cached document');
          expect(stored.expiresAt - checkedAt).toBe(remaining);
        }
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  it('does not cache complete source bytes after interrupted transport delivery', () =>
    Effect.gen(function* () {
      const cache = store();
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          options(
            (_request, context) => publicDocument('source complete', context),
            {
              cache,
              confirmDelivery: () => Promise.resolve(undefined),
            },
          ),
        ),
      );
      yield* Effect.promise(() => response.text());
      yield* Effect.promise(() => Promise.resolve());
      expect(cache.set).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('rejects late stream failures without fallback or successful cache storage', () =>
    Effect.gen(function* () {
      const cache = store();
      const cleanup = rstest.fn();
      const fallback = rstest.fn();
      let failBody!: () => void;
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          options(
            (_request, context) => {
              context.session.resolveResponse({
                kind: 'document',
                status: 200,
                headers: [['content-type', 'text/html']],
                cache: { mode: 'public', maxAgeSeconds: 60 },
              });
              context.session.registerCleanup(cleanup);
              return context.session.respond(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(
                      new TextEncoder().encode('committed shell'),
                    );
                    failBody = () =>
                      controller.error(new Error('late renderer failure'));
                  },
                }),
              );
            },
            { cache, onError: fallback },
          ),
        ),
      );
      const reader = response.body!.getReader();
      expect(
        new TextDecoder().decode(
          (yield* Effect.promise(() => reader.read())).value,
        ),
      ).toBe('committed shell');
      failBody();
      yield* Effect.promise(() =>
        expect(reader.read()).rejects.toThrow('late renderer failure'),
      );
      expect(response.status).toBe(200);
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(fallback).not.toHaveBeenCalled();
      expect(cache.set).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('never admits a document whose request cleanup failed', () =>
    Effect.gen(function* () {
      const cache = store();
      const cleanup = rstest.fn(() => {
        throw new Error('cleanup failed');
      });
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          options(
            (_request, context) => {
              context.session.registerCleanup(cleanup);
              return publicDocument('native bytes', context);
            },
            { cache },
          ),
        ),
      );
      yield* Effect.promise(() =>
        expect(response.text()).rejects.toThrow(
          'Renderer request cleanup failed',
        ),
      );
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(cache.set).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('does not redirect loader and action requests into a configured CSR shell', () =>
    Effect.gen(function* () {
      const handler = rstest.fn(() => Response.json({ nativeData: true }));
      const csr = rstest.fn(() => new Response('wrong CSR shell'));
      for (const request of [
        new Request('https://example.test/?__loader=route'),
        new Request('https://example.test/action', { method: 'POST' }),
      ]) {
        const response = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(
            request,
            options(handler, {
              context: { bindings: {}, serverConfig: { forceCSR: true } },
              loadManifest: () => ({
                rendererIdentity: identity,
                nativeRequestHandler: handler,
                nativeCSRRequestHandler: csr,
              }),
            }),
          ),
        );
        const actual2 = yield* Effect.promise(() => response.json());
        expect(actual2).toEqual({ nativeData: true });
      }
      expect(handler).toHaveBeenCalledTimes(2);
      expect(csr).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('rejects unrelated streams after commitment and disposes the abandoned owner', () =>
    Effect.gen(function* () {
      const cache = store();
      const cleanup = rstest.fn();
      const cancelled = rstest.fn();
      yield* Effect.promise(() =>
        expect(
          dispatchNativeNodeRequest(
            new Request('https://example.test/'),
            options(
              (_request, context) => {
                context.session.resolveResponse({
                  kind: 'document',
                  status: 200,
                  headers: [['content-type', 'text/html']],
                  cache: { mode: 'public', maxAgeSeconds: 60 },
                });
                context.session.registerCleanup(cleanup);
                context.session.respond(
                  new ReadableStream({ cancel: cancelled }),
                );
                return new Response('unrelated stream');
              },
              { cache },
            ),
          ),
        ).rejects.toThrow('outside its committed request session'),
      );
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(cache.set).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('allows header-only wrappers retaining the exact owned response body', () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          options((_request, context) => {
            const owned = publicDocument('same owned body', context);
            return new Response(owned.body, {
              status: owned.status,
              headers: {
                ...Object.fromEntries(owned.headers),
                'x-native': 'wrapped',
              },
            });
          }),
        ),
      );
      const actual2 = yield* Effect.promise(() => response.text());
      expect(actual2).toBe('same owned body');
      expect(response.headers.get('x-native')).toBe('wrapped');
    }).pipe(Effect.runPromise));

  it('rejects status changes after the native policy is committed', () =>
    expect(
      dispatchNativeNodeRequest(
        new Request('https://example.test/'),
        options((_request, context) => {
          const owned = publicDocument('wrong status', context);
          return new Response(owned.body, { status: 404 });
        }),
      ),
    ).rejects.toThrow('changed HTTP status after committing'));

  it('rejects status text changes after the native policy is committed', () =>
    Effect.gen(function* () {
      const cleanup = rstest.fn();
      yield* Effect.promise(() =>
        expect(
          dispatchNativeNodeRequest(
            new Request('https://example.test/'),
            options((_request, context) => {
              context.session.registerCleanup(cleanup);
              const owned = publicDocument(
                'wrong reason',
                context,
                'Native OK',
              );
              return new Response(owned.body, {
                status: owned.status,
                statusText: 'Changed Reason',
                headers: owned.headers,
              });
            }),
          ),
        ).rejects.toThrow('changed HTTP status text after committing'),
      );
      expect(cleanup).toHaveBeenCalledTimes(1);
    }).pipe(Effect.runPromise));

  it('partitions cache by actual native hydration build and emitted asset inventory', () =>
    Effect.gen(function* () {
      const cache = store();
      const handler = (_request: Request, context: NativeRequestContext) =>
        publicDocument('native', context);
      for (const [hydrationBuildId, href] of [
        ['hash-a', '/main.a.js'],
        ['hash-b', '/main.a.js'],
        ['hash-b', '/main.b.js'],
      ] as const) {
        const response = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(
            new Request('https://example.test/'),
            options(handler, {
              cache,
              hydrationBuildId,
              context: { bindings: {}, assets: [{ kind: 'script', href }] },
            }),
          ),
        );
        yield* Effect.promise(() => response.text());
      }
      expect(cache.documents.size).toBe(3);
      expect(new Set(cache.get.mock.calls.map(([key]) => key)).size).toBe(3);
    }).pipe(Effect.runPromise));

  it('checks a native header wrapper even when transport returns different final headers', () =>
    Effect.gen(function* () {
      const cache = store();
      const confirmDelivery = rstest.fn(() =>
        Promise.resolve(new Headers({ 'content-type': 'text/html' })),
      );
      const response = yield* Effect.promise(() =>
        dispatchNativeNodeRequest(
          new Request('https://example.test/'),
          options(
            (_request, context) => {
              const owned = publicDocument('private native wrapper', context);
              const headers = new Headers(owned.headers);
              headers.append('set-cookie', 'native-wrapper=private');
              return new Response(owned.body, {
                status: owned.status,
                headers,
              });
            },
            {
              cache,
              confirmDelivery,
            },
          ),
        ),
      );
      yield* Effect.promise(() => response.text());
      expect(confirmDelivery).not.toHaveBeenCalled();
      expect(cache.set).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('never replays a document under a different request script nonce', () =>
    Effect.gen(function* () {
      const cache = store();
      for (const nonce of ['nonce-one', 'nonce-two']) {
        const response = yield* Effect.promise(() =>
          dispatchNativeNodeRequest(
            new Request('https://example.test/'),
            options(
              (_request, context) =>
                publicDocument(
                  `<script nonce="${context.nonce}"></script>`,
                  context,
                ),
              {
                cache,
                context: { bindings: {}, nonce },
              },
            ),
          ),
        );
        const actual2 = yield* Effect.promise(() => response.text());
        expect(actual2).toContain(nonce);
      }
      expect(cache.documents.size).toBe(2);
    }).pipe(Effect.runPromise));
});
