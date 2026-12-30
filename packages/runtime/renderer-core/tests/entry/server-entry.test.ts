import { env } from 'node:process';
import { describe, expect, it, rstest } from '@rstest/core';
import { Effect } from 'effect';
import type { DataOutcome } from '../../src/data';
import {
  createNativeServerEntry,
  type NativeEntryI18n,
  type NativeI18nView,
  type NativeServerAdapter,
  type NativeServerDocument,
  type NativeServerRoutesInput,
} from '../../src/entry-server';
import type { RendererIdentity } from '../../src/identity';
import {
  createNativeRouter,
  type NativeApplicationModule,
  type NativeHistoryLocation,
  type NativeRouteMatch,
  type NativeRouteMatcher,
  type NativeRouterOptions,
} from '../../src/router';
import type { NativeRequestContext } from '../../src/server';
import { createRequestSession } from '../../src/session';

const identity: RendererIdentity = {
  renderer: 'solid',
  appId: 'server-entry',
  entryName: 'main',
  protocolVersion: 1,
  buildId: 'server-entry-build',
};

type Router = NativeRouteMatcher<NativeHistoryLocation, NativeRouteMatch> & {
  readonly options: NativeRouterOptions;
};

function context(
  request: Request,
  overrides: Partial<NativeRequestContext> = {},
): NativeRequestContext {
  return {
    entry: identity,
    session: createRequestSession({
      request,
      identity,
      platform: { kind: 'node', bindings: { binding: 'private' } },
    }),
    nonce: 'document-nonce',
    nativeManifest: { modules: 'manifest' },
    ...overrides,
  };
}

function html(context: NativeRequestContext, text: string): Response {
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

type Document = NativeServerDocument & { manifest: unknown };

type RenderCall =
  | { kind: 'csr'; document: Document }
  | {
      kind: 'component';
      document: Document;
      value: unknown;
      i18n: NativeI18nView<I18nInstance, never> | undefined;
    }
  | {
      kind: 'routes';
      value: NativeServerRoutesInput<Router, Document, I18nInstance, never>;
    };

function renderCall<K extends RenderCall['kind']>(
  calls: readonly RenderCall[],
  index: number,
  kind: K,
): Extract<RenderCall, { kind: K }>;
function renderCall(
  calls: readonly RenderCall[],
  index: number,
  kind: RenderCall['kind'],
) {
  const call = calls.at(index);
  if (call?.kind !== kind)
    throw new Error(`Expected ${kind} render at ${index}`);
  return call;
}

/** A recording renderer whose router matches `/items` to the `page` route. */
function adapter() {
  const calls: RenderCall[] = [];
  const routers: Router[] = [];
  const recording: NativeServerAdapter<Router, Document, I18nInstance, never> =
    {
      document: (base, nativeManifest) => ({
        ...base,
        manifest: nativeManifest,
      }),
      run: (_session, callback) => callback(),
      respond: (_session, response) => response,
      createRouter(application, options) {
        const router = createNativeRouter(application, options, {
          routeTree: () => ({}),
          router: (): Router => ({
            options,
            routesById: {
              layout: {
                options: { staticData: { ultramodernRouteId: 'layout' } },
              },
              page: { options: { staticData: { ultramodernRouteId: 'page' } } },
            },
            parseLocation: location => location,
            matchRoutes: location =>
              location.pathname === '/items'
                ? [
                    { routeId: 'layout', params: {} },
                    { routeId: 'page', params: {} },
                  ]
                : [],
          }),
        });
        routers.push(router);
        return router;
      },
      renderCSR(requestContext, document) {
        calls.push({ kind: 'csr', document });
        return html(requestContext, 'csr');
      },
      async renderComponent(
        requestContext,
        component,
        document,
        i18n?: NativeI18nView<I18nInstance, never>,
      ) {
        calls.push({ kind: 'component', document, value: component, i18n });
        return html(requestContext, 'component');
      },
      async renderRoutes(input) {
        calls.push({ kind: 'routes', value: input });
        input.context.session.resolveResponse({
          kind: 'document',
          status: 200,
          headers: [['content-type', 'text/html; charset=utf-8']],
          cache: { mode: 'no-store' },
        });
        return html(input.context, 'routes');
      },
    };
  return { calls, routers, adapter: recording };
}

const component = () => null;
const loader = () => Promise.resolve({ kind: 'page' });
const routed: NativeApplicationModule = {
  basePath: '/',
  routeIR: [
    {
      id: 'layout',
      isRoot: true,
      path: '/',
      children: [{ id: 'page', path: 'items', children: [] }],
    },
  ],
  routeModules: {},
  dataModules: { page: { loader } },
};

interface I18nInstance {
  readonly language: string;
}

function localization(): NativeEntryI18n<I18nInstance, never> {
  return {
    languages: ['en', 'cs'],
    resolveRequest: request =>
      new URL(request.url).pathname.startsWith('/cs')
        ? { kind: 'language', language: 'cs' }
        : { kind: 'redirect', language: 'en', location: '/en/items' },
    redirect: location =>
      new Response(null, { status: 302, headers: { location } }),
    create: language => Promise.resolve({ language }),
    rewrite: () => ({}),
    handoff: (language, instance) => ({
      id: 'handoff',
      payload: JSON.stringify({ language, bundles: Boolean(instance) }),
    }),
    clientHandoff: () => ({ language: 'en' }),
    syncWithRouter: () => () => {},
  };
}

describe('generated native server entry', () => {
  it('requires the exact entry identity and the session request', () =>
    Effect.gen(function* () {
      const { adapter: recording } = adapter();
      const entry = createNativeServerEntry(
        { identity, app: () => Promise.resolve({ default: component }) },
        recording,
      );
      expect(entry.rendererIdentity).toEqual(identity);
      expect(Object.isFrozen(entry.rendererIdentity)).toBe(true);
      const request = new Request('https://example.test/');
      yield* Effect.promise(() =>
        expect(
          entry.nativeRequestHandler(
            request,
            context(request, { entry: { ...identity, buildId: 'another' } }),
          ),
        ).rejects.toThrow('conflicts with the application build'),
      );
      yield* Effect.promise(() =>
        expect(
          entry.nativeRequestHandler(
            new Request('https://example.test/'),
            context(request),
          ),
        ).rejects.toThrow('Native request/session ownership mismatch'),
      );
    }).pipe(Effect.runPromise));

  it('renders into a configured root id', () =>
    Effect.gen(function* () {
      const { adapter: recording, calls } = adapter();
      const entry = createNativeServerEntry(
        {
          identity,
          app: () => Promise.resolve({ default: component }),
          rootId: 'application',
        },
        recording,
      );
      const request = new Request('https://example.test/');
      yield* Effect.promise(() =>
        Promise.resolve(entry.nativeRequestHandler(request, context(request))),
      );
      expect(renderCall(calls, 0, 'component').document).toMatchObject({
        rootId: 'application',
      });
    }).pipe(Effect.runPromise));

  it('renders a component application into a renderer document', async () => {
    const { adapter: recording, calls } = adapter();
    const entry = createNativeServerEntry(
      { identity, app: () => Promise.resolve({ default: component }) },
      recording,
    );
    const request = new Request('https://example.test/');
    const response = await entry.nativeRequestHandler(
      request,
      context(request),
    );
    expect(await response.text()).toBe('component');
    const rendered = renderCall(calls, 0, 'component');
    expect(rendered.value).toBe(component);
    expect(rendered.document).toMatchObject({
      rootId: 'root',
      nonce: 'document-nonce',
      manifest: { modules: 'manifest' },
    });
    expect(rendered.document.documentId).toMatch(/^[0-9a-f-]{36}$/u);
    await expect(
      entry.nativeMatchRouteIds(request, context(request)),
    ).rejects.toThrow('ssrByRouteIds requires native route matching');
  });

  it('localizes component SSR with one request instance and keeps CSR handoff language-only', async () => {
    const { adapter: recording, calls, routers } = adapter();
    const instance = { language: 'cs' };
    const adapterBootstrap = {
      id: 'adapter-bootstrap',
      payload: '{"feature":true}',
    };
    const i18n = localization();
    const create = rstest.fn(() => Promise.resolve(instance));
    const handoff = rstest.fn(i18n.handoff);
    const entry = createNativeServerEntry(
      {
        identity,
        app: () => Promise.resolve({ default: component }),
        i18n: { ...i18n, create, handoff },
      },
      {
        ...recording,
        document: (base, manifest) => ({
          ...recording.document(base, manifest, identity),
          inlineData: [adapterBootstrap],
        }),
      },
    );
    const request = new Request('https://example.test/cs/items');
    const response = await entry.nativeRequestHandler(
      request,
      context(request),
    );
    expect(await response.text()).toBe('component');
    const rendered = renderCall(calls, 0, 'component');
    expect(create).toHaveBeenCalledExactlyOnceWith('cs');
    expect(handoff).toHaveBeenCalledExactlyOnceWith('cs', instance);
    expect(rendered.document).toMatchObject({
      lang: 'cs',
      inlineData: [
        adapterBootstrap,
        { id: 'handoff', payload: '{"language":"cs","bundles":true}' },
      ],
    });
    expect(rendered.i18n).toEqual({
      instance,
      languages: ['en', 'cs'],
    });
    expect(rendered.i18n?.instance).toBe(instance);
    expect(routers).toEqual([]);

    await entry.nativeCSRRequestHandler(request, context(request));
    expect(create).toHaveBeenCalledTimes(1);
    expect(renderCall(calls, 1, 'csr').document).toMatchObject({
      lang: 'cs',
      inlineData: [
        { id: 'handoff', payload: '{"language":"cs","bundles":false}' },
      ],
    });
  });

  it('redirects component requests through the native response without loading bundles', async () => {
    const { adapter: recording, calls, routers } = adapter();
    const create = rstest.fn(localization().create);
    const redirected = new Response(null, {
      status: 307,
      headers: { location: '/en/items', 'set-cookie': 'language=en' },
    });
    const entry = createNativeServerEntry(
      {
        identity,
        app: () => Promise.resolve({ default: component }),
        i18n: { ...localization(), create, redirect: () => redirected },
      },
      recording,
    );
    const request = new Request('https://example.test/items');
    const response = await entry.nativeRequestHandler(
      request,
      context(request),
    );
    expect(response).toBe(redirected);
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/en/items');
    expect(response.headers.get('set-cookie')).toBe('language=en');
    expect(create).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(routers).toEqual([]);
  });

  it.each([false, true])(
    'preserves the component request body when localization is %s',
    async localized => {
      const { adapter: recording } = adapter();
      const entry = createNativeServerEntry(
        {
          identity,
          app: () => Promise.resolve({ default: component }),
          ...(localized ? { i18n: localization() } : {}),
        },
        {
          ...recording,
          async renderComponent(requestContext) {
            return html(
              requestContext,
              await requestContext.session.request.text(),
            );
          },
        },
      );
      const request = new Request('https://example.test/cs/items', {
        method: 'POST',
        body: 'native-component-request',
      });
      const response = await entry.nativeRequestHandler(
        request,
        context(request),
      );
      expect(await response.text()).toBe('native-component-request');
    },
  );

  it('answers data requests before rendering and keeps private values out of the router', () =>
    Effect.gen(function* () {
      const { adapter: recording, calls, routers } = adapter();
      const entry = createNativeServerEntry(
        { identity, app: () => Promise.resolve(routed) },
        recording,
      );
      const data = new Request('https://example.test/items?__loader=page');
      const dataResponse = yield* Effect.promise(() =>
        Promise.resolve(entry.nativeRequestHandler(data, context(data))),
      );
      expect(dataResponse.headers.get('content-type')).toContain('json');
      expect(calls).toEqual([]);

      const request = new Request('https://example.test/items');
      const requestContext = context(request);
      const response = yield* Effect.promise(() =>
        Promise.resolve(entry.nativeRequestHandler(request, requestContext)),
      );
      const actual = yield* Effect.promise(() => response.text());
      expect(actual).toBe('routes');
      const input = renderCall(calls, 0, 'routes').value;
      const router = routers[1];
      expect(input.router).toBe(router);
      expect(input.router.options).toMatchObject({
        context: { binding: 'private' },
        nonce: 'document-nonce',
        session: requestContext.session,
      });
      expect(input.router.options.request?.signal).not.toBe(request.signal);
      expect(input.forbiddenValues).toEqual([
        requestContext,
        requestContext.session,
        requestContext.session.platform,
        requestContext.session.platform.bindings,
        input.request,
      ]);
      const actual2 = yield* Effect.promise(() =>
        Promise.resolve(entry.nativeMatchRouteIds(request, context(request))),
      );
      expect(actual2).toEqual(['layout', 'page']);
    }).pipe(Effect.runPromise));

  it('releases aborted requests whose application load never settles', () =>
    Effect.gen(function* () {
      const { adapter: recording } = adapter();
      const entry = createNativeServerEntry(
        { identity, app: () => Promise.withResolvers<never>().promise },
        recording,
      );
      for (const handle of [
        entry.nativeRequestHandler,
        entry.nativeMatchRouteIds,
      ] as const) {
        const request = new Request('https://example.test/items');
        const requestContext = context(request);
        const pending = handle(request, requestContext);
        requestContext.session.abort(new Error('client went away'));
        yield* Effect.promise(() =>
          expect(pending).rejects.toThrow('client went away'),
        );
      }
    }).pipe(Effect.runPromise));

  it('keeps loader error details only in development', async () => {
    const failing: NativeApplicationModule = {
      ...routed,
      dataModules: {
        page: {
          loader: () => {
            throw new Error('loader detail');
          },
        },
      },
    };
    const key = 'NODE_ENV';
    const previous = env[key];
    try {
      for (const [mode, kept] of [
        ['development', true],
        ['production', false],
        // Any other mode stays private.
        ['test', false],
      ] as const) {
        env[key] = mode;
        const { adapter: recording, routers } = adapter();
        const entry = createNativeServerEntry(
          { identity, app: () => Promise.resolve(failing) },
          recording,
        );
        const data = new Request('https://example.test/items?__loader=page');
        const body = await (
          await entry.nativeRequestHandler(data, context(data))
        ).text();
        expect(body.includes('loader detail')).toBe(kept);
        const request = new Request('https://example.test/items');
        await entry.nativeRequestHandler(request, context(request));
        const router = routers.at(-1);
        if (router === undefined) throw new Error('Expected a document router');
        const outcome = await router.options.loadRoute(
          { id: 'page', children: [] },
          { request, routeId: 'page', params: {}, context: {} },
        );
        expect(JSON.stringify(outcome).includes('loader detail')).toBe(kept);
      }
    } finally {
      if (previous === undefined) Reflect.deleteProperty(env, key);
      else env[key] = previous;
    }
  });

  it('keeps loader outcomes in route order when the leaf settles first', async () => {
    const { adapter: recording } = adapter();
    const outcome = (order: string): DataOutcome => ({
      kind: 'success',
      value: undefined,
      response: {
        status: 200,
        statusText: '',
        headers: [['x-order', order]],
        cachePolicy: 'no-store',
      },
    });
    let collected: DataOutcome[] = [];
    const entry = createNativeServerEntry(
      { identity, app: () => Promise.resolve(routed) },
      {
        ...recording,
        async renderRoutes(input) {
          const { onOutcome } = input.router.options;
          onOutcome?.('page', outcome('page'));
          onOutcome?.('layout', outcome('layout'));
          collected = [...input.outcomes];
          return recording.renderRoutes(input);
        },
      },
    );
    const request = new Request('https://example.test/items');
    await entry.nativeRequestHandler(request, context(request));
    expect(
      collected.map(item => new Headers(item.response.headers).get('x-order')),
    ).toEqual(['layout', 'page']);
  });

  it('answers routed data requests before localized redirects or document handoff', async () => {
    const { adapter: recording, calls } = adapter();
    const i18n = localization();
    const create = rstest.fn(i18n.create);
    const handoff = rstest.fn(i18n.handoff);
    const redirect = rstest.fn(i18n.redirect);
    const entry = createNativeServerEntry(
      {
        identity,
        app: () => Promise.resolve(routed),
        i18n: { ...i18n, create, handoff, redirect },
      },
      recording,
    );
    const request = new Request('https://example.test/items?__loader=page');
    const response = await entry.nativeRequestHandler(
      request,
      context(request),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('json');
    expect(redirect).not.toHaveBeenCalled();
    expect(handoff).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(calls).toEqual([]);

    const unprefixed = new Request('https://example.test/items');
    const redirected = await entry.nativeRequestHandler(
      unprefixed,
      context(unprefixed),
    );
    expect(redirected.status).toBe(302);
    expect(create).not.toHaveBeenCalled();
  });

  it.each(['csr', 'component'] as const)(
    'varies a %s document whose language came from request headers',
    kind =>
      Effect.gen(function* () {
        const { adapter: recording } = adapter();
        const entry = createNativeServerEntry(
          {
            identity,
            app: () => Promise.resolve({ default: component }),
            i18n: {
              ...localization(),
              resolveRequest: () => ({
                kind: 'language',
                language: 'cs',
                vary: ['Cookie', 'Accept-Language'],
              }),
            },
          },
          recording,
        );
        const request = new Request('https://example.test/items');
        const requestContext = context(request);
        yield* Effect.promise(() =>
          Promise.resolve(
            (kind === 'csr'
              ? entry.nativeCSRRequestHandler
              : entry.nativeRequestHandler)(request, requestContext),
          ),
        );
        expect(requestContext.session.responsePolicy?.headers).toContainEqual([
          'vary',
          'Cookie, Accept-Language',
        ]);
      }).pipe(Effect.runPromise),
  );

  it('varies a routed document whose language came from request headers', async () => {
    const { adapter: recording, calls } = adapter();
    const entry = createNativeServerEntry(
      {
        identity,
        app: () => Promise.resolve(routed),
        i18n: {
          ...localization(),
          resolveRequest: () => ({
            kind: 'language',
            language: 'cs',
            vary: ['Cookie', 'Accept-Language'],
          }),
        },
      },
      recording,
    );
    const request = new Request('https://example.test/items');
    await entry.nativeRequestHandler(request, context(request));
    const { outcomes } = renderCall(calls, 0, 'routes').value;
    expect(
      outcomes.map(outcome =>
        new Headers(outcome.response.headers).get('vary'),
      ),
    ).toEqual(['Cookie, Accept-Language']);
  });

  it('localizes CSR and SSR documents and redirects unprefixed URLs', () =>
    Effect.gen(function* () {
      const { adapter: recording, calls } = adapter();
      const entry = createNativeServerEntry(
        { identity, app: () => Promise.resolve(routed), i18n: localization() },
        recording,
      );
      const unprefixed = new Request('https://example.test/items');
      for (const handler of [
        entry.nativeCSRRequestHandler,
        entry.nativeRequestHandler,
      ]) {
        const redirect = yield* Effect.promise(() =>
          Promise.resolve(handler(unprefixed, context(unprefixed))),
        );
        expect(redirect.status).toBe(302);
        expect(redirect.headers.get('location')).toBe('/en/items');
      }
      const czech = new Request('https://example.test/cs/items');
      yield* Effect.promise(() =>
        Promise.resolve(entry.nativeCSRRequestHandler(czech, context(czech))),
      );
      yield* Effect.promise(() =>
        Promise.resolve(entry.nativeRequestHandler(czech, context(czech))),
      );
      expect(calls.map(call => call.kind)).toEqual(['csr', 'routes']);
      expect(renderCall(calls, 0, 'csr').document).toMatchObject({
        lang: 'cs',
        inlineData: [
          { id: 'handoff', payload: '{"language":"cs","bundles":false}' },
        ],
      });
      const input = renderCall(calls, 1, 'routes').value;
      expect(input.document).toMatchObject({
        lang: 'cs',
        inlineData: [
          { id: 'handoff', payload: '{"language":"cs","bundles":true}' },
        ],
      });
      expect(input.i18n).toEqual({
        instance: { language: 'cs' },
        languages: ['en', 'cs'],
      });
    }).pipe(Effect.runPromise));
});
