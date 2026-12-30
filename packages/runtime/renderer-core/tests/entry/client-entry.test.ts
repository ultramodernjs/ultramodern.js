import { afterEach, describe, expect, it, rstest } from '@rstest/core';
import { Effect } from 'effect';
import { RENDERER_BOOTSTRAP_ID } from '../../src/document';
import {
  type NativeClientAdapter,
  type NativeClientView,
  type NativeEntryI18n,
  startNativeClientEntry,
} from '../../src/entry-client';
import type { RendererIdentity } from '../../src/identity';
import type {
  NativeRoutedApplication,
  NativeRouterOptions,
} from '../../src/router';

const identity: RendererIdentity = {
  renderer: 'octane',
  appId: 'client-entry',
  entryName: 'main',
  protocolVersion: 1,
  buildId: 'client-entry-build',
};

const root = { id: 'root' } as unknown as HTMLElement;

function installDocument(bootstrap: boolean, mount = true, rootId = 'root') {
  Reflect.set(globalThis, 'document', {
    getElementById: (id: string) =>
      id === rootId && mount
        ? root
        : id === RENDERER_BOOTSTRAP_ID && bootstrap
          ? {}
          : null,
  });
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'document');
});

interface Instance {
  readonly language: string;
}

interface Bootstrap {
  readonly identity: RendererIdentity;
  readonly documentId: string;
  readonly hydrating: boolean;
}

function recordingAdapter(expectedBootstrap = true) {
  const routers: {
    application: NativeRoutedApplication;
    options: NativeRouterOptions;
  }[] = [];
  const prepared: { hydrating: boolean; signal: AbortSignal }[] = [];
  const views: NativeClientView<object, Instance, never>[] = [];
  const disposed = rstest.fn();
  const disposeRouter = rstest.fn<(router: object) => void>();
  const { promise: ready, resolve: started } = Promise.withResolvers<void>();
  const adapter: NativeClientAdapter<Bootstrap, object, Instance, never> = {
    readBootstrap: (_document, expected) => ({
      identity: expected,
      documentId: 'document',
      hydrating: true,
    }),
    createRouter(application, options) {
      routers.push({ application, options });
      return { subscribe: () => () => {} };
    },
    disposeRouter,
    async prepareRouter(_router, hydrating, signal) {
      prepared.push({ hydrating, signal });
    },
    async start({ root: element, bootstrap, load }) {
      expect(element).toBe(root);
      expect(bootstrap?.documentId).toBe(
        expectedBootstrap ? 'document' : undefined,
      );
      views.push(await load());
      started();
      return disposed;
    },
  };
  return { adapter, routers, prepared, views, disposed, disposeRouter, ready };
}

const pageLoader = () => Promise.resolve({ page: true });
const routed: NativeRoutedApplication = {
  basePath: '/',
  routeIR: [{ id: 'layout', isRoot: true, children: [] }],
  routeModules: {},
  dataModules: { page: { loader: pageLoader } },
  serverDataRoutes: ['layout'],
};

describe('generated native client entry', () => {
  it('requires the mount element', () => {
    installDocument(false, false);
    expect(() =>
      startNativeClientEntry(
        { identity, load: () => Promise.resolve({ default: null }) },
        recordingAdapter().adapter,
      ),
    ).toThrow('The native application mount element is missing');
  });

  it('starts a localized router from the server handoff and hydrates it', () =>
    Effect.gen(function* () {
      installDocument(true);
      const { adapter, routers, prepared, views, ready } = recordingAdapter();
      const synced: unknown[] = [];
      const rewrite = { input: () => undefined };
      const i18n: NativeEntryI18n<Instance, never> = {
        languages: ['en', 'cs'],
        resolveRequest: () => ({ kind: 'language', language: 'cs' }),
        redirect: () => new Response(null),
        create: async (language, resources) => {
          expect(resources).toEqual({ translation: { title: 'Ahoj' } });
          return { language };
        },
        rewrite: getLanguage => {
          expect(getLanguage()).toBe('cs');
          return rewrite;
        },
        handoff: () => ({ id: 'handoff', payload: '{}' }),
        clientHandoff: () => ({
          language: 'cs',
          resources: { translation: { title: 'Ahoj' } },
        }),
        syncWithRouter: (router, instance) => {
          synced.push(router, instance);
          return () => {};
        },
      };
      startNativeClientEntry(
        { identity, load: () => Promise.resolve(routed), i18n },
        adapter,
      );
      yield* Effect.promise(() => ready);
      const [router] = routers;
      if (router === undefined) throw new Error('Router was not created');
      expect(router.application).toBe(routed);
      expect(router.options).toMatchObject({ identity, rewrite });
      expect(Object.isFrozen(router.options.identity)).toBe(true);
      expect(prepared[0]?.hydrating).toBe(true);
      expect(synced).toEqual([
        expect.objectContaining({ subscribe: expect.any(Function) }),
        { language: 'cs' },
      ]);
      expect(views[0]).toMatchObject({
        kind: 'router',
        i18n: { instance: { language: 'cs' }, languages: ['en', 'cs'] },
      });
      // Client loaders run in the browser; server-only data has no loader here.
      const { loadRoute } = router.options;
      const input = {
        request: new Request('https://example.test/'),
        routeId: 'page',
        params: {},
        context: undefined,
      };
      yield* Effect.promise(() =>
        expect(
          loadRoute({ id: 'page', children: [] }, input),
        ).resolves.toMatchObject({ kind: 'success', value: { page: true } }),
      );
      yield* Effect.promise(() =>
        expect(
          loadRoute({ id: 'other', children: [] }, input),
        ).resolves.toEqual({ kind: 'success', value: undefined, status: 200 }),
      );
    }).pipe(Effect.runPromise));

  it.each([true, false])(
    'localizes a component application from the document handoff when hydrating is %s',
    hydrating =>
      Effect.gen(function* () {
        installDocument(hydrating);
        const { adapter, routers, prepared, views, ready } =
          recordingAdapter(hydrating);
        const instance = { language: 'cs' };
        const resources = { translation: { title: 'Ahoj' } };
        const create = rstest.fn(() => Promise.resolve(instance));
        const rewrite = rstest.fn(() => ({}));
        const syncWithRouter = rstest.fn();
        const i18n: NativeEntryI18n<Instance, never> = {
          languages: ['en', 'cs'],
          resolveRequest: () => ({ kind: 'language', language: 'cs' }),
          redirect: () => new Response(null),
          create,
          rewrite,
          handoff: () => ({ id: 'handoff', payload: '{}' }),
          clientHandoff: () => ({ language: 'cs', resources }),
          syncWithRouter,
        };
        const component = () => null;
        startNativeClientEntry(
          {
            identity,
            load: () => Promise.resolve({ default: component }),
            i18n,
          },
          adapter,
        );
        yield* Effect.promise(() => ready);
        expect(create).toHaveBeenCalledExactlyOnceWith('cs', resources);
        expect(views[0]).toMatchObject({
          kind: 'component',
          component,
          i18n: { instance, languages: ['en', 'cs'] },
        });
        expect(views[0]?.i18n?.instance).toBe(instance);
        expect(routers).toEqual([]);
        expect(prepared).toEqual([]);
        expect(rewrite).not.toHaveBeenCalled();
        expect(syncWithRouter).not.toHaveBeenCalled();
      }).pipe(Effect.runPromise),
  );

  it('cancels startup and disposes the root when the entry is replaced', () =>
    Effect.gen(function* () {
      installDocument(false);
      const { adapter, disposed, prepared } = recordingAdapter();
      let dispose!: () => void;
      let application!: PromiseWithResolvers<NativeRoutedApplication>;
      startNativeClientEntry(
        {
          identity,
          load: () => {
            application = Promise.withResolvers<NativeRoutedApplication>();
            return application.promise;
          },
          hot: { dispose: (callback: () => void) => (dispose = callback) },
        },
        {
          ...adapter,
          readBootstrap: () => {
            throw new Error('A CSR document has no bootstrap');
          },
          async start(input) {
            expect(input.bootstrap).toBeUndefined();
            const loading = input.load();
            dispose();
            expect(input.signal.aborted).toBe(true);
            application.resolve(routed);
            await expect(loading).rejects.toMatchObject({ name: 'AbortError' });
            return disposed;
          },
        },
      );
      yield* Effect.sleep(1);
      expect(prepared).toEqual([]);
      expect(disposed).toHaveBeenCalledTimes(1);
    }).pipe(Effect.runPromise));

  it('releases a replaced entry whose application import never settles', () =>
    Effect.gen(function* () {
      installDocument(false);
      const { adapter, disposed } = recordingAdapter();
      let dispose!: () => void;
      const { promise: importStarted, resolve: importing } =
        Promise.withResolvers<void>();
      let outcome: unknown;
      startNativeClientEntry(
        {
          identity,
          load: () => {
            importing();
            return Promise.withResolvers<never>().promise;
          },
          hot: { dispose: (callback: () => void) => (dispose = callback) },
        },
        {
          ...adapter,
          readBootstrap: () => {
            throw new Error('A CSR document has no bootstrap');
          },
          async start(input) {
            outcome = await input.load().catch(error => error);
            return disposed;
          },
        },
      );
      yield* Effect.promise(() => importStarted);
      dispose();
      yield* Effect.sleep(1);
      expect(outcome).toMatchObject({ name: 'AbortError' });
    }).pipe(Effect.runPromise));

  it('releases a replaced entry whose initial router load ignores the signal', () =>
    Effect.gen(function* () {
      installDocument(false);
      const { adapter, disposed, disposeRouter } = recordingAdapter();
      let dispose!: () => void;
      const { promise: loadStarted, resolve: loading } =
        Promise.withResolvers<void>();
      let outcome: unknown;
      startNativeClientEntry(
        {
          identity,
          load: () => Promise.resolve(routed),
          hot: { dispose: (callback: () => void) => (dispose = callback) },
        },
        {
          ...adapter,
          readBootstrap: () => {
            throw new Error('A CSR document has no bootstrap');
          },
          prepareRouter: () => {
            loading();
            // A route loader that never settles and never observes the signal.
            return Promise.withResolvers<void>().promise;
          },
          async start(input) {
            outcome = await input.load().catch(error => error);
            return disposed;
          },
        },
      );
      yield* Effect.promise(() => loadStarted);
      dispose();
      yield* Effect.sleep(1);
      expect(outcome).toMatchObject({ name: 'AbortError' });
      expect(disposeRouter).toHaveBeenCalledTimes(1);
    }).pipe(Effect.runPromise));

  it('releases its router when startup fails before mounting the root', () =>
    Effect.gen(function* () {
      installDocument(false);
      const { adapter, disposed, disposeRouter } = recordingAdapter(false);
      const router = {};
      const failure = new Error('The initial route could not load');
      const reported = Promise.withResolvers<() => void>();
      const queue = rstest
        .spyOn(globalThis, 'queueMicrotask')
        .mockImplementation(callback => reported.resolve(callback));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          queue.mockRestore();
        }),
      );

      startNativeClientEntry(
        { identity, load: () => Promise.resolve(routed) },
        {
          ...adapter,
          createRouter: () => router,
          prepareRouter: () => Promise.reject(failure),
        },
      );
      const report = yield* Effect.promise(() => reported.promise);
      expect(disposeRouter).toHaveBeenCalledExactlyOnceWith(router);
      expect(disposed).not.toHaveBeenCalled();
      expect(report).toThrow(failure);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('persists language changes for a component application until the entry is replaced', () =>
    Effect.gen(function* () {
      installDocument(false);
      const { adapter } = recordingAdapter(false);
      const stopPersist = rstest.fn();
      const persist = rstest.fn(() => stopPersist);
      let dispose!: () => void;
      const { promise: ready, resolve: started } =
        Promise.withResolvers<void>();
      startNativeClientEntry(
        {
          identity,
          load: () => Promise.resolve({ default: () => null }),
          hot: { dispose: (callback: () => void) => (dispose = callback) },
          i18n: {
            languages: ['en', 'cs'],
            resolveRequest: () => ({ kind: 'language', language: 'en' }),
            redirect: () => new Response(null),
            create: language => Promise.resolve({ language }),
            rewrite: () => ({}),
            handoff: () => ({ id: 'handoff', payload: '{}' }),
            clientHandoff: () => ({ language: 'en' }),
            syncWithRouter: () => () => {},
            persist,
          },
        },
        {
          ...adapter,
          readBootstrap: () => {
            throw new Error('A CSR document has no bootstrap');
          },
          async start(input) {
            expect((await input.load()).kind).toBe('component');
            started();
            return () => {};
          },
        },
      );
      yield* Effect.promise(() => ready);
      expect(persist).toHaveBeenCalledWith({ language: 'en' });
      expect(stopPersist).not.toHaveBeenCalled();
      dispose();
      expect(stopPersist).toHaveBeenCalledTimes(1);
    }).pipe(Effect.runPromise));

  it('stops i18n router sync when the entry is replaced', () =>
    Effect.gen(function* () {
      installDocument(false);
      const { adapter } = recordingAdapter();
      const stop = rstest.fn();
      let dispose!: () => void;
      const { promise: ready, resolve: started } =
        Promise.withResolvers<void>();
      startNativeClientEntry(
        {
          identity,
          load: () => Promise.resolve(routed),
          hot: { dispose: (callback: () => void) => (dispose = callback) },
          i18n: {
            languages: ['en', 'cs'],
            resolveRequest: () => ({ kind: 'language', language: 'en' }),
            redirect: () => new Response(null),
            create: language => Promise.resolve({ language }),
            rewrite: () => ({}),
            handoff: () => ({ id: 'handoff', payload: '{}' }),
            clientHandoff: () => ({ language: 'en' }),
            syncWithRouter: () => stop,
          },
        },
        {
          ...adapter,
          readBootstrap: () => {
            throw new Error('A CSR document has no bootstrap');
          },
          async start(input) {
            await input.load();
            started();
            return () => {};
          },
        },
      );
      yield* Effect.promise(() => ready);
      expect(stop).not.toHaveBeenCalled();
      dispose();
      expect(stop).toHaveBeenCalledTimes(1);
    }).pipe(Effect.runPromise));

  it('mounts into a configured root id', () =>
    Effect.gen(function* () {
      installDocument(false, true, 'application');
      const { adapter, ready } = recordingAdapter(false);
      expect(() =>
        startNativeClientEntry(
          {
            identity,
            load: () => Promise.resolve(routed),
            rootId: 'application',
          },
          adapter,
        ),
      ).not.toThrow();
      yield* Effect.promise(() => ready);
      expect(() =>
        startNativeClientEntry(
          { identity, load: () => Promise.resolve(routed) },
          recordingAdapter(false).adapter,
        ),
      ).toThrow('The native application mount element is missing');
    }).pipe(Effect.runPromise));
});
