import type {
  DataStreamFrame,
  FileSystemRouteIR,
} from '@modern-js/renderer-core/data';
import {
  createDataClient,
  createDataResponse,
  DATA_STREAM_CONTENT_TYPE,
  serializePublicData,
} from '@modern-js/renderer-core/data';
import type { RendererIdentity } from '@modern-js/renderer-core/identity';
import { flush } from 'solid-js';
import { createRouteAction, type RouteAction } from '../../src/actions';
import { mountApplication } from '../../src/client';
import {
  ApplicationRouter,
  Await,
  createApplicationRouter,
  createFileSystemRouteTree,
  createMemoryHistory,
  Outlet,
  useLoaderData,
} from '../../src/router';

const identity: RendererIdentity = {
  renderer: 'solid',
  appId: 'completion-app',
  entryName: 'main',
  protocolVersion: 1,
  buildId: 'completion-build',
};
const routes: FileSystemRouteIR[] = [
  {
    id: 'layout',
    isRoot: true,
    children: [
      {
        id: 'item',
        path: 'items/:itemId',
        modules: { data: '/item.data.ts' },
        children: [],
      },
      { id: 'done', path: 'done', children: [] },
    ],
  },
];
const disposers: (() => void)[] = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  flush();
});

// These are real bytes consumed by the core parser, including its actual
// nonenumerable completion promise. No completion DTO is fabricated by a test.
function byteResponse(
  critical: Record<string, unknown>,
  deferredKeys: string[] = [],
  routeId = 'item',
) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancellations = 0;
  const send = (frame: DataStreamFrame) =>
    controller.enqueue(
      new TextEncoder().encode(`${serializePublicData(frame)}\n`),
    );
  let receipt: (() => void) | undefined;
  const body = new ReadableStream<Uint8Array>(
    {
      start(stream) {
        controller = stream;
        send({
          type: 'initial',
          envelope: {
            version: 1,
            identity,
            routeId,
            operation: 'loader',
            outcome: { kind: 'success', value: critical, status: 200 },
            deferredKeys,
          },
        });
      },
      cancel() {
        cancellations++;
      },
      pull() {
        receipt?.();
      },
    },
    { highWaterMark: 0 },
  );
  return {
    response: new Response(body, {
      headers: { 'content-type': DATA_STREAM_CONTENT_TYPE },
    }),
    resolve: (key: string, value: unknown) =>
      send({ type: 'resolve', key, value }),
    terminal() {
      const { promise, resolve } = Promise.withResolvers<void>();
      send({ type: 'complete' });
      // With no prefetch, the next pull is the parser asking for EOF.
      receipt = resolve;
      return promise;
    },
    close: () => controller.close(),
    complete() {
      send({ type: 'complete' });
      controller.close();
    },
    truncate: () => controller.close(),
    cancellations: () => cancellations,
  };
}

type ByteResponse = ReturnType<typeof byteResponse>;

function fixture(
  response?: (
    generation: number,
    signal: AbortSignal,
  ) => Response | Promise<Response>,
  options: {
    initialEntry?: string;
    staleTime?: number;
    awaitDeferred?: boolean;
    pendingComponent?: boolean;
    indexRoute?: boolean;
    actionFetch?: typeof globalThis.fetch;
  } = {},
) {
  const requests: Request[] = [];
  const signals: AbortSignal[] = [];
  const streams: ByteResponse[] = [];
  const errors: unknown[] = [];
  let resetBoundary: (() => void) | undefined;
  let currentAction: RouteAction | undefined;
  const indexRoute = options.indexRoute === true;
  const routeId = indexRoute ? 'index_page' : 'item';
  const doneId = indexRoute ? 'about' : 'done';
  const routeIR: FileSystemRouteIR[] = indexRoute
    ? [
        {
          id: 'layout',
          isRoot: true,
          children: [
            {
              id: routeId,
              index: true,
              modules: { data: '/page.data.ts' },
              children: [],
            },
            { id: doneId, path: 'about', children: [] },
          ],
        },
      ]
    : routes;
  const client = createDataClient(routeId, identity, {
    fetch: async (input, init) => {
      const request = input as Request;
      const signal = init?.signal ?? request.signal;
      requests.push(request);
      signals.push(signal);
      if (response !== undefined) return response(requests.length, signal);
      const stream = byteResponse({
        critical: `generation-${requests.length}`,
      });
      streams.push(stream);
      return stream.response;
    },
  });
  const loads = new Map<AbortSignal, ReturnType<typeof client.loader>>();
  const router = createApplicationRouter({
    routeTree: createFileSystemRouteTree(
      routeIR,
      {
        layout: { component: Outlet },
        [routeId]: {
          component: () => {
            const data = useLoaderData({ strict: false });
            const action =
              options.actionFetch !== undefined
                ? createRouteAction({
                    router,
                    routeId,
                    rendererIdentity: identity,
                    fetch: options.actionFetch,
                    url: 'http://localhost/',
                  })
                : undefined;
            currentAction = action;
            const critical = () => {
              const value: unknown = data();
              if (value === null || typeof value !== 'object') {
                throw new Error('Expected route loader data');
              }
              return 'critical' in value ? value.critical : undefined;
            };
            const later = (): Promise<unknown> | undefined => {
              const value: unknown = data();
              if (
                value !== null &&
                typeof value === 'object' &&
                'later' in value &&
                value.later instanceof Promise
              )
                return value.later;
              return undefined;
            };
            return (
              <>
                <p data-testid="critical">{String(critical() ?? 'empty')}</p>
                {options.awaitDeferred === true && later() !== undefined ? (
                  <Await
                    promise={later()!}
                    fallback={<p data-testid="pending">pending</p>}
                  >
                    {value => <p data-testid="late">{String(value)}</p>}
                  </Await>
                ) : null}
                {action !== undefined ? (
                  <p data-testid="action-outcome">
                    {JSON.stringify(action.outcome())}
                  </p>
                ) : null}
              </>
            );
          },
          errorComponent: ({ error, reset }) => {
            errors.push(error);
            resetBoundary = reset;
            return (
              <p data-testid="error">
                {error instanceof Error ? error.message : String(error)}
              </p>
            );
          },
        },
        [doneId]: { component: () => <p data-testid="done">complete</p> },
      },
      {
        // A real request supplies the same absolute native URL in this DOM
        // realm and in an SSR request; no synthetic localhost production base.
        request: new Request('http://localhost/items/42'),
        loadRoute: (_route, input) => {
          const load = client.loader(input);
          loads.set(input.request.signal, load);
          return load;
        },
      },
    ),
    history: createMemoryHistory({
      initialEntries: [options.initialEntry ?? '/items/42'],
    }),
    origin: 'http://localhost',
    context: { ultramodern: { rendererIdentity: identity } },
    defaultStaleTime: options.staleTime ?? Number.POSITIVE_INFINITY,
    ...(options.pendingComponent === true
      ? {
          defaultPendingComponent: () => (
            <p data-testid="route-pending">loading route</p>
          ),
        }
      : { defaultPendingMs: 0, defaultPendingMinMs: 0 }),
    isServer: false,
  });
  const element = document.createElement('div');
  const mount = (hot?: { dispose(callback: () => void): void }) => {
    const dispose = mountApplication(
      () => <ApplicationRouter router={router} />,
      element,
      hot === undefined ? {} : { hot },
    );
    disposers.push(dispose);
    return dispose;
  };
  function withCompletion(
    generation: number,
    observe: (completion: Promise<void>) => Promise<void>,
  ) {
    const signal = signals[generation - 1];
    const load = signal === undefined ? undefined : loads.get(signal);
    if (load === undefined)
      throw new Error(`Missing load for generation ${generation}`);
    return load.then(outcome => {
      if (!('completion' in outcome) || outcome.completion === undefined)
        throw new Error(`Missing completion for generation ${generation}`);
      return observe(outcome.completion);
    });
  }
  return {
    router,
    element,
    requests,
    signals,
    streams,
    errors,
    mount,
    completionFor: (generation: number) =>
      withCompletion(generation, completion => completion),
    expectPendingAtTerminal(generation: number, stream: ByteResponse) {
      return withCompletion(generation, completion => {
        let settled = false;
        const markSettled = () => {
          settled = true;
        };
        void completion.then(markSettled, markSettled);
        return stream.terminal().then(() => {
          expect(settled).toBe(false);
        });
      });
    },
    resetBoundary: () => resetBoundary?.(),
    action: () => currentAction,
  };
}

async function waitFor(
  predicate: () => boolean,
  details?: () => unknown,
  attempts = 200,
) {
  for (let i = 0; i < attempts; i++) {
    flush();
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(
    `The native route completion did not settle${
      details !== undefined ? `: ${JSON.stringify(details())}` : ''
    }`,
  );
}

describe('native Solid progressive route completion', () => {
  test('leaving an action outcome during invalidation cannot retire the next deferred generation', async () => {
    const initial = byteResponse(
      { critical: 'initial-index' },
      [],
      'index_page',
    );
    initial.complete();
    const { promise: invalidation, resolve } =
      Promise.withResolvers<Response>();
    const releaseInvalidation: (response: Response) => void = resolve;
    const deferred = byteResponse(
      { critical: 'deferred-index' },
      ['later'],
      'index_page',
    );
    const app = fixture(
      generation => {
        if (generation === 1) return initial.response;
        if (generation === 2) return invalidation;
        if (generation === 3) return deferred.response;
        throw new Error(`Unexpected loader generation ${generation}`);
      },
      {
        initialEntry: '/',
        indexRoute: true,
        staleTime: 0,
        awaitDeferred: true,
        actionFetch: async input => {
          const request = input as Request;
          expect(request.method).toBe('POST');
          expect(new URL(request.url).searchParams.get('__loader')).toBe(
            'index_page',
          );
          return createDataResponse(
            {
              kind: 'success',
              value: { saved: 'Solid RC15 acceptance' },
              response: {
                status: 200,
                statusText: 'OK',
                headers: [],
                cachePolicy: 'no-store',
              },
            },
            identity,
            { routeId: 'index_page', operation: 'action' },
          );
        },
      },
    );
    await app.router.load();
    app.mount();
    await waitFor(
      () =>
        app.element.querySelector('[data-testid="critical"]')?.textContent ===
        'initial-index',
    );
    const action = app.action();
    if (action === undefined)
      throw new Error('The route did not create its native action');
    let submissionSettled = false;
    const submission = action
      .submit(
        new Request('http://localhost/', {
          method: 'POST',
          body: new URLSearchParams({ name: 'Solid RC15 acceptance' }),
        }),
      )
      .finally(() => {
        submissionSettled = true;
      });
    await waitFor(
      () =>
        app.requests.length === 2 &&
        app.element
          .querySelector('[data-testid="action-outcome"]')
          ?.textContent?.includes('Solid RC15 acceptance') === true,
    );
    expect(action.pending()).toBe(true);
    expect(submissionSettled).toBe(false);
    expect(app.signals[1]?.aborted).toBe(false);

    await app.router.navigate({ href: '/about' });
    await waitFor(() => app.element.textContent === 'complete');
    // The action belongs to the departed component. Its ordinary cleanup may
    // cancel the submission, but must not affect a later loader generation.
    expect(await submission).toBeUndefined();
    expect(action.pending()).toBe(false);
    expect(action.error()).toBeUndefined();
    expect(app.signals[1]?.aborted).toBe(true);
    const stale = byteResponse(
      { critical: 'abandoned-invalidation' },
      [],
      'index_page',
    );
    stale.complete();
    releaseInvalidation(stale.response);

    const navigation = app.router.navigate({ href: '/?case=deferred' });
    await waitFor(
      () => app.element.querySelector('[data-testid="pending"]') !== null,
    );
    expect(app.requests).toHaveLength(3);
    expect(new URL(app.requests[2]!.url).searchParams.get('case')).toBe(
      'deferred',
    );
    expect(app.signals[2]?.aborted).toBe(false);
    deferred.resolve('later', 'action-overlap-late-value');
    await waitFor(
      () =>
        app.element.querySelector('[data-testid="late"]')?.textContent ===
        'action-overlap-late-value',
    );
    await navigation;
    await app.expectPendingAtTerminal(3, deferred);
    flush();
    expect(app.signals[2]?.aborted).toBe(false);
    expect(deferred.cancellations()).toBe(0);
    deferred.close();
    await app.completionFor(3);
    flush();
    expect(app.signals[2]?.aborted).toBe(false);
    expect(deferred.cancellations()).toBe(0);
    expect(app.requests).toHaveLength(3);
    expect(app.errors).toEqual([]);
    expect(app.element.querySelector('[data-testid="late"]')?.textContent).toBe(
      'action-overlap-late-value',
    );
  });

  test('returning to an index route keeps its deferred query generation alive through EOF', async () => {
    const initial = byteResponse(
      { critical: 'initial-index' },
      [],
      'index_page',
    );
    initial.complete();
    const stream = byteResponse(
      { critical: 'deferred-index' },
      ['later'],
      'index_page',
    );
    const app = fixture(
      generation => (generation === 1 ? initial.response : stream.response),
      {
        initialEntry: '/',
        indexRoute: true,
        staleTime: 0,
        awaitDeferred: true,
      },
    );
    await app.router.load();
    app.mount();
    await waitFor(() => app.element.textContent === 'initial-index');
    await app.router.navigate({ href: '/about' });
    await waitFor(() => app.element.textContent === 'complete');
    const navigation = app.router.navigate({ href: '/?case=deferred' });
    await waitFor(
      () => app.element.querySelector('[data-testid="pending"]') !== null,
    );
    expect(app.requests).toHaveLength(2);
    expect(new URL(app.requests[1]!.url).searchParams.get('case')).toBe(
      'deferred',
    );
    expect(new URL(app.requests[1]!.url).searchParams.get('__loader')).toBe(
      'index_page',
    );
    expect(app.signals[1]?.aborted).toBe(false);
    stream.resolve('later', 'index-late-value');
    await waitFor(
      () =>
        app.element.querySelector('[data-testid="late"]')?.textContent ===
        'index-late-value',
    );
    await navigation;
    await app.expectPendingAtTerminal(2, stream);
    flush();
    expect(app.signals[1]?.aborted).toBe(false);
    expect(stream.cancellations()).toBe(0);
    expect(app.requests).toHaveLength(2);
    expect(app.errors).toEqual([]);
    stream.close();
    await app.completionFor(2);
    flush();
    expect(app.signals[1]?.aborted).toBe(false);
    expect(stream.cancellations()).toBe(0);
    expect(app.element.querySelector('[data-testid="late"]')?.textContent).toBe(
      'index-late-value',
    );
    expect(app.errors).toEqual([]);
  });

  test('native pending presentation keeps the displayed Await stream alive through terminal EOF', async () => {
    const stream = byteResponse({ critical: 'native-pending-navigation' }, [
      'later',
    ]);
    const { promise: response, resolve } = Promise.withResolvers<Response>();
    const releaseResponse: (response: Response) => void = resolve;
    const app = fixture(() => response, {
      initialEntry: '/done',
      staleTime: 0,
      awaitDeferred: true,
      pendingComponent: true,
    });
    expect(app.router.options.defaultPendingMs).toBe(1000);
    expect(app.router.options.defaultPendingMinMs).toBe(500);
    await app.router.load();
    app.mount();
    await waitFor(() => app.element.textContent === 'complete');
    const navigation = app.router.navigate({ href: '/items/42' });
    await waitFor(
      () => app.element.querySelector('[data-testid="route-pending"]') !== null,
      undefined,
      600,
    );
    expect(app.requests).toHaveLength(1);
    expect(app.signals[0]?.aborted).toBe(false);
    releaseResponse(stream.response);
    await waitFor(
      () => app.element.querySelector('[data-testid="pending"]') !== null,
      undefined,
      600,
    );
    stream.resolve('later', 'pending-late-value');
    await waitFor(
      () =>
        app.element.querySelector('[data-testid="late"]')?.textContent ===
        'pending-late-value',
    );
    await navigation;
    await app.expectPendingAtTerminal(1, stream);
    flush();
    expect(app.signals[0]?.aborted).toBe(false);
    expect(stream.cancellations()).toBe(0);
    expect(app.requests).toHaveLength(1);
    expect(
      app.element.querySelector('[data-testid="route-pending"]'),
    ).toBeNull();
    expect(app.errors).toEqual([]);
    stream.close();
    await app.completionFor(1);
    flush();
    expect(app.signals[0]?.aborted).toBe(false);
    expect(stream.cancellations()).toBe(0);
    expect(app.element.querySelector('[data-testid="late"]')?.textContent).toBe(
      'pending-late-value',
    );
    expect(app.errors).toEqual([]);
  });

  test('settling the active Await keeps its response alive until terminal framing', async () => {
    const stream = byteResponse({ critical: 'active-navigation' }, ['later']);
    const app = fixture(() => stream.response, {
      initialEntry: '/done',
      staleTime: 0,
      awaitDeferred: true,
    });
    await app.router.load();
    app.mount();
    await waitFor(() => app.element.textContent === 'complete');
    const navigation = app.router.navigate({ href: '/items/42' });
    await waitFor(
      () => app.element.querySelector('[data-testid="pending"]') !== null,
    );
    expect(app.requests).toHaveLength(1);
    expect(app.signals[0]?.aborted).toBe(false);
    stream.resolve('later', 'active-late-value');
    await waitFor(
      () =>
        app.element.querySelector('[data-testid="late"]')?.textContent ===
        'active-late-value',
    );
    await navigation;
    expect(app.signals[0]?.aborted).toBe(false);
    expect(stream.cancellations()).toBe(0);
    expect(app.requests).toHaveLength(1);
    await app.expectPendingAtTerminal(1, stream);
    flush();
    expect(app.signals[0]?.aborted).toBe(false);
    expect(stream.cancellations()).toBe(0);
    expect(app.requests).toHaveLength(1);
    expect(app.element.querySelector('[data-testid="late"]')?.textContent).toBe(
      'active-late-value',
    );
    expect(app.errors).toEqual([]);
    stream.close();
    await app.completionFor(1);
    flush();
    expect(app.signals[0]?.aborted).toBe(false);
    expect(stream.cancellations()).toBe(0);
    expect(app.element.querySelector('[data-testid="late"]')?.textContent).toBe(
      'active-late-value',
    );
    expect(app.errors).toEqual([]);
  });

  test('critical data paints before the real producer resolves deferred data', async () => {
    const { promise: later, resolve } = Promise.withResolvers<string>();
    const resolveLater: (value: string) => void = resolve;
    const app = fixture((_generation, signal) =>
      createDataResponse(
        {
          kind: 'deferred',
          critical: { critical: 'ready-before-deferred' },
          deferred: { later },
          response: {
            status: 200,
            statusText: 'OK',
            headers: [],
            cachePolicy: 'no-store',
          },
        },
        identity,
        { routeId: 'item', operation: 'loader', signal },
      ),
    );
    await app.router.load();
    const data = app.router.state.matches.at(-1)?.loaderData as {
      later: Promise<string>;
    };
    expect(data.later).toBeInstanceOf(Promise);
    app.mount();
    await waitFor(() => app.element.textContent === 'ready-before-deferred');
    expect(app.signals[0]?.aborted).toBe(false);
    resolveLater('deferred-ready');
    expect(await data.later).toBe('deferred-ready');
    await waitFor(() => app.element.textContent === 'ready-before-deferred');
    expect(app.router.state.matches.at(-1)?.loaderData).toBe(data);
    expect(data.later).toBeInstanceOf(Promise);
  });

  test('truncated terminal framing reaches the actual native route error boundary', async () => {
    const stream = byteResponse({ critical: 'initial-paint' }, ['later']);
    const app = fixture(() => stream.response);
    await app.router.load();
    app.mount();
    await waitFor(() => app.element.textContent === 'initial-paint');
    const data = app.router.state.matches.at(-1)?.loaderData as {
      later: Promise<string>;
    };
    stream.resolve('later', 'already-resolved');
    expect(await data.later).toBe('already-resolved');
    stream.truncate();
    await waitFor(
      () => app.element.querySelector('[data-testid="error"]') !== null,
    );
    expect(app.element.textContent).toContain('Truncated deferred data stream');
    expect(app.element.querySelector('[data-testid="critical"]')).toBeNull();
  });

  test('leaving a pending stream aborts it and long-lived native cache gets a new generation', async () => {
    const app = fixture();
    await app.router.load();
    const first = app.router.state.matches.at(-1)?.loaderData;
    app.mount();
    await waitFor(() => app.element.textContent === 'generation-1');
    await app.router.navigate({ href: '/done' });
    await waitFor(() => app.element.textContent === 'complete');
    await waitFor(() => app.signals[0]?.aborted === true);
    expect(app.streams[0]?.cancellations()).toBe(1);
    await app.router.navigate({ href: '/items/42' });
    await waitFor(() => app.element.textContent === 'generation-2');
    expect(app.requests).toHaveLength(2);
    expect(app.router.state.matches.at(-1)?.loaderData).not.toBe(first);
    expect(app.signals[1]?.aborted).toBe(false);
    app.streams[1]?.complete();
  });

  test('native invalidate recovers a failed stream; resetting a boundary does not fabricate a reload', async () => {
    const app = fixture();
    await app.router.load();
    app.mount();
    await waitFor(() => app.element.textContent === 'generation-1');
    app.streams[0]?.truncate();
    await waitFor(
      () => app.element.querySelector('[data-testid="error"]') !== null,
    );
    app.resetBoundary();
    flush();
    expect(app.requests).toHaveLength(1);
    expect(app.element.textContent).toContain('Truncated deferred data stream');
    await app.router.invalidate({ sync: true });
    await waitFor(
      () => app.element.textContent === 'generation-2',
      () => ({
        text: app.element.textContent,
        requests: app.requests.length,
        signals: app.signals.map(signal => signal.aborted),
        errors: app.errors.map(error =>
          error instanceof Error
            ? { name: error.name, message: error.message }
            : String(error),
        ),
      }),
    );
    expect(app.requests).toHaveLength(2);
    expect(app.element.querySelector('[data-testid="error"]')).toBeNull();
    expect(app.signals[1]?.aborted).toBe(false);
    app.streams[1]?.complete();
  });

  test('deeply equal empty initial data cannot retain a failed previous completion generation', async () => {
    const streams: ByteResponse[] = [];
    const app = fixture(() => {
      const stream = byteResponse({});
      streams.push(stream);
      return stream.response;
    });
    await app.router.load();
    const first = app.router.state.matches.at(-1)?.loaderData;
    app.mount();
    await waitFor(() => app.element.textContent === 'empty');
    streams[0]?.truncate();
    await waitFor(
      () => app.element.querySelector('[data-testid="error"]') !== null,
    );
    await app.router.invalidate({ sync: true });
    await waitFor(
      () => app.element.textContent === 'empty',
      () => ({
        text: app.element.textContent,
        requests: app.requests.length,
        signals: app.signals.map(signal => signal.aborted),
        errors: app.errors.map(error =>
          error instanceof Error
            ? { name: error.name, message: error.message }
            : String(error),
        ),
      }),
    );
    const second = app.router.state.matches.at(-1)?.loaderData;
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(app.signals[1]?.aborted).toBe(false);
    streams[1]?.complete();
    await app.completionFor(2);
    flush();
    expect(app.element.querySelector('[data-testid="error"]')).toBeNull();
  });

  test('a superseded empty generation cannot poison an equal active generation when its stream aborts', async () => {
    const streams: ByteResponse[] = [];
    const app = fixture(() => {
      const stream = byteResponse({});
      streams.push(stream);
      return stream.response;
    });
    await app.router.load();
    const first = app.router.state.matches.at(-1)?.loaderData;
    app.mount();
    await waitFor(() => app.element.textContent === 'empty');
    await app.router.invalidate({ sync: true });
    expect(app.requests).toHaveLength(2);
    await waitFor(() => app.signals[0]?.aborted === true);
    expect(streams[0]?.cancellations()).toBe(1);
    const second = app.router.state.matches.at(-1)?.loaderData;
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    streams[1]?.complete();
    await app.completionFor(2);
    flush();
    expect(app.signals[1]?.aborted).toBe(false);
    expect(app.element.textContent).toBe('empty');
    expect(app.element.querySelector('[data-testid="error"]')).toBeNull();
  });

  test('HMR root disposal aborts pending owned data exactly once and permits a fresh root', async () => {
    const callbacks: (() => void)[] = [];
    const app = fixture();
    await app.router.load();
    const dispose = app.mount({
      dispose: callback => callbacks.push(callback),
    });
    await waitFor(() => app.element.textContent === 'generation-1');
    callbacks[0]?.();
    dispose();
    callbacks[0]?.();
    await waitFor(() => app.signals[0]?.aborted === true);
    expect(app.streams[0]?.cancellations()).toBe(1);
    expect(app.element.childNodes).toHaveLength(0);
    app.mount();
    await app.router.invalidate({ sync: true });
    await waitFor(() => app.element.textContent === 'generation-2');
    callbacks[0]?.();
    flush();
    expect(app.element.textContent).toBe('generation-2');
    expect(app.signals[1]?.aborted).toBe(false);
    app.streams[1]?.complete();
  });
});
