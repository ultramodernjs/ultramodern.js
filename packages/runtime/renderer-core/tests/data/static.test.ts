import { afterEach, describe, expect, it, rstest } from '@rstest/core';
import { Effect } from 'effect';
import { createDataClient } from '../../src/data/client';
import {
  createDataResponse,
  deferData,
  normalizeDataResult,
} from '../../src/data/server';
import {
  encodeStaticDataPayload,
  PRERENDERED_DOCUMENT_META,
  STATIC_DATA_PAYLOAD_MAX_BYTES,
  type StaticDataPayload,
  staticDataPayloadPath,
} from '../../src/data/static';
import {
  DATA_CONTENT_TYPE,
  DATA_STREAM_CONTENT_TYPE,
} from '../../src/data/types';
import type { RendererIdentity } from '../../src/identity';

const identity: RendererIdentity = {
  renderer: 'solid',
  appId: 'app',
  entryName: 'main',
  protocolVersion: 1,
  buildId: 'build-1',
};

function requestedUrl([input]: Parameters<typeof fetch>) {
  return String(input instanceof Request ? input.url : input);
}

function prerenderedDocument(prerendered: boolean) {
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelector: (selector: string) =>
        prerendered && selector === `meta[name="${PRERENDERED_DOCUMENT_META}"]`
          ? {}
          : null,
    },
  });
}

const payloadFor = (value: unknown): Effect.Effect<StaticDataPayload> =>
  Effect.gen(function* () {
    const value2 = yield* Effect.promise(() => normalizeDataResult(value));
    const response = createDataResponse(value2, identity, {
      routeId: 'products/(id)/page',
      operation: 'loader',
    });
    return {
      status: response.status,
      contentType: DATA_CONTENT_TYPE,
      body: yield* Effect.promise(() => response.text()),
    };
  });

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'document');
});

describe('static loader payloads', () => {
  it('maps a document path and route ID to a filesystem-safe payload URL', () => {
    expect(staticDataPayloadPath('/', 'page')).toBe(
      '/__ultramodern-data/cGFnZQ.json',
    );
    expect(staticDataPayloadPath('/items/42', 'items/(id)/page')).toBe(
      '/items/42/__ultramodern-data/aXRlbXMvKGlkKS9wYWdl.json',
    );
    expect(staticDataPayloadPath('/items/42/', 'items/(id)/page')).toBe(
      '/items/42/__ultramodern-data/aXRlbXMvKGlkKS9wYWdl.json',
    );
  });

  it('replays a prerendered payload without a server data request', () =>
    Effect.gen(function* () {
      prerenderedDocument(true);
      const payload = yield* payloadFor({ name: 'tractor' });
      const fetchData = rstest
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(payload));
      const client = createDataClient('products/(id)/page', identity, {
        fetch: fetchData,
      });
      const outcome = yield* Effect.promise(() =>
        client.loader({
          request: new Request('https://example.test/products/7'),
        }),
      );
      expect(outcome).toMatchObject({
        kind: 'success',
        value: { name: 'tractor' },
      });
      expect(fetchData.mock.calls.map(requestedUrl)).toEqual([
        `https://example.test${staticDataPayloadPath('/products/7', 'products/(id)/page')}`,
      ]);
    }).pipe(Effect.runPromise));

  it('stores only deferred payloads the client can replay, however many frames they have', () =>
    Effect.gen(function* () {
      prerenderedDocument(true);
      const deferredPayload = (frames: number) =>
        Effect.gen(function* () {
          const chunk = 'x'.repeat(700 * 1024);
          const value2 = yield* Effect.promise(() =>
            normalizeDataResult(
              deferData(
                { critical: true },
                Object.fromEntries(
                  Array.from({ length: frames }, (_, index) => [
                    `part${index}`,
                    Promise.resolve(chunk),
                  ]),
                ),
              ),
            ),
          );
          const response = createDataResponse(value2, identity, {
            routeId: 'products/(id)/page',
            operation: 'loader',
          });
          return {
            status: response.status,
            contentType: DATA_STREAM_CONTENT_TYPE,
            body: yield* Effect.promise(() => response.text()),
          } satisfies StaticDataPayload;
        });
      // Each frame is within the per-frame limit; together they are not.
      const oversized = yield* deferredPayload(10);
      expect(oversized.body.length).toBeGreaterThan(
        STATIC_DATA_PAYLOAD_MAX_BYTES,
      );
      expect(() => encodeStaticDataPayload(oversized)).toThrow(
        /exceeds the \d+ bytes the data client replays/,
      );
      const value2 = yield* deferredPayload(3);
      const fitting = encodeStaticDataPayload(value2);
      const fetchData = rstest.fn<typeof fetch>().mockResolvedValueOnce(
        new Response(fitting, {
          headers: { 'content-type': 'application/json' },
        }),
      );
      const client = createDataClient('products/(id)/page', identity, {
        fetch: fetchData,
      });
      const outcome = yield* Effect.promise(() =>
        client.loader({
          request: new Request('https://example.test/products/7'),
        }),
      );
      const value = (outcome as { value: Record<string, unknown> }).value;
      expect(value['critical']).toBe(true);
      const actual3 = yield* Effect.promise(() =>
        Promise.resolve(value['part2']),
      );
      expect(actual3).toHaveLength(700 * 1024);
      expect(fetchData.mock.calls.map(requestedUrl)).toEqual([
        `https://example.test${staticDataPayloadPath('/products/7', 'products/(id)/page')}`,
      ]);
    }).pipe(Effect.runPromise));

  it('stops waiting for a static payload fetch that ignores the aborted loader', async () => {
    prerenderedDocument(true);
    const controller = new AbortController();
    const { promise: started, resolve: fetching } =
      Promise.withResolvers<void>();
    const client = createDataClient('products/(id)/page', identity, {
      fetch: (() => {
        fetching();
        return new Promise<never>(() => {});
      }) as typeof fetch,
    });
    const loading = client.loader({
      request: new Request('https://example.test/products/7', {
        signal: controller.signal,
      }),
    });
    await started;
    controller.abort(new Error('superseded'));
    await expect(loading).rejects.toThrow('superseded');
  });

  it('cancels a pending static payload body when the loader aborts', async () => {
    prerenderedDocument(true);
    const controller = new AbortController();
    let cancelled: unknown;
    const { promise: bodyReadStarted, resolve: reading } =
      Promise.withResolvers<void>();
    const requested: string[] = [];
    const client = createDataClient('products/(id)/page', identity, {
      fetch: (async (input: Request | URL) => {
        requested.push(String(input instanceof Request ? input.url : input));
        // A body that is not coupled to the request signal.
        return new Response(
          new ReadableStream(
            {
              start(source) {
                source.enqueue(new TextEncoder().encode('{"status":'));
              },
              pull() {
                reading();
              },
              cancel(reason) {
                cancelled = reason;
              },
            },
            // Do not prefetch. Pull marks the pending read after the first chunk.
            { highWaterMark: 0 },
          ),
        );
      }) as typeof fetch,
    });
    const loading = client.loader({
      request: new Request('https://example.test/products/7', {
        signal: controller.signal,
      }),
    });
    await bodyReadStarted;
    const reason = new Error('superseded');
    controller.abort(reason);
    await expect(loading).rejects.toThrow('superseded');
    expect(cancelled).toBe(reason);
    // An aborted read never falls back to a server data request.
    expect(requested).toHaveLength(1);
  });

  it('falls back to the server request when a payload is missing or the document is live', () =>
    Effect.gen(function* () {
      const payload = yield* payloadFor({ name: 'live' });
      for (const prerendered of [true, false]) {
        prerenderedDocument(prerendered);
        const requested: string[] = [];
        const client = createDataClient('products/(id)/page', identity, {
          fetch: (async (input: Request | URL) => {
            const url = new URL(
              String(input instanceof Request ? input.url : input),
            );
            requested.push(url.pathname + url.search);
            if (url.pathname.includes('__ultramodern-data'))
              return new Response('missing', { status: 404 });
            return new Response(payload.body, {
              headers: { 'content-type': payload.contentType },
            });
          }) as typeof fetch,
        });
        const outcome = yield* Effect.promise(() =>
          client.loader({
            request: new Request('https://example.test/products/7'),
          }),
        );
        expect(outcome).toMatchObject({
          kind: 'success',
          value: { name: 'live' },
        });
        expect(requested.at(-1)).toBe(
          '/products/7?__loader=products%2F%28id%29%2Fpage&__ssrDirect=true',
        );
        expect(requested.length).toBe(prerendered ? 2 : 1);
      }
    }).pipe(Effect.runPromise));

  it('never replays a search-dependent loader from static output', () =>
    Effect.gen(function* () {
      prerenderedDocument(true);
      const payload = yield* payloadFor({ name: 'search' });
      const fetchData = rstest.fn<typeof fetch>().mockResolvedValueOnce(
        new Response(payload.body, {
          headers: { 'content-type': payload.contentType },
        }),
      );
      const client = createDataClient('products/(id)/page', identity, {
        fetch: fetchData,
      });
      yield* Effect.promise(() =>
        client.loader({
          request: new Request('https://example.test/products/7?sort=asc'),
        }),
      );
      expect(fetchData.mock.calls.map(requestedUrl)).toEqual([
        'https://example.test/products/7?sort=asc&__loader=products%2F%28id%29%2Fpage&__ssrDirect=true',
      ]);
    }).pipe(Effect.runPromise));
});
