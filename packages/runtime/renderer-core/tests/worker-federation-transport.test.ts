import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Effect } from 'effect';
import {
  type FederationInstance,
  remoteBrowserAssets,
} from '../src/federation';
import * as workerFederationContract from '../src/worker-federation/contract';
import {
  admitWorkerFederationExpose,
  workerFederationEnvelope,
  workerFederationWireJson,
} from '../src/worker-federation/contract';
import * as workerFederationLease from '../src/worker-federation/lease';
import { WORKER_FEDERATION_MAX_BODY_BYTES } from '../src/worker-federation/lease';
import {
  createWorkerFederationTransport,
  type WorkerFederationService,
} from '../src/worker-federation/transport';
import {
  admitRendererContract,
  manifestFixture,
  requestCoordinate,
} from './worker-federation.fixture';
import { useDeadlineClock } from './worker-federation-clock.fixture';

afterEach(() => {
  rstest.useRealTimers();
});

const coordinate = { remote: 'tractor', expose: './Widget', locale: 'en' };
const nativePayload =
  '{"nativeCodec":"opaque","html":"<span>native & bytes</span>"}';

function widgetAssets(manifest: ReturnType<typeof manifestFixture>) {
  const widget = manifest.exposes[0];
  if (widget === undefined) throw new Error('Missing fixture expose');
  return widget.assets;
}

function responseFor(
  request: Record<string, unknown>,
  payload: unknown = nativePayload,
) {
  return Response.json({
    ...request,
    schema: 'ultramodern.worker-federation-response',
    payload,
  });
}

function fixture(
  options: {
    manifest?: unknown;
    render?: (request: Request) => Promise<Response>;
    requestTimeout?: number;
    fetchManifest?: (request: Request) => Promise<Response>;
    signal?: AbortSignal;
  } = {},
) {
  let manifestRequests = 0;
  let renderRequests = 0;
  const service: WorkerFederationService = {
    remote: coordinate.remote,
    manifestUrl: requestCoordinate.manifestUrl,
    fragments: [
      {
        expose: coordinate.expose,
        boundaryId: 'tractorContainer',
        paths: { en: '/en/_mf/fragment/widget', fr: '/fr/_mf/fragment/widget' },
      },
    ],
    async fetch(request) {
      renderRequests++;
      if (options.render !== undefined) return options.render(request);
      return responseFor((await request.json()) as Record<string, unknown>);
    },
  };
  const transport = createWorkerFederationTransport({
    services: [service],
    admitRendererContract,
    ...(options.requestTimeout === undefined
      ? {}
      : { requestTimeout: options.requestTimeout }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    async fetchManifest(request) {
      manifestRequests++;
      if (options.fetchManifest !== undefined)
        return options.fetchManifest(request);
      return Response.json(options.manifest ?? manifestFixture());
    },
  });
  return {
    transport,
    service,
    counts: () => [manifestRequests, renderRequests],
  };
}

test('admits publication before POST and returns the native codec string unchanged', () =>
  Effect.gen(function* () {
    const { transport, counts } = fixture({
      async render(request) {
        expect(request.url).toBe(
          'https://tractor.example/en/_mf/fragment/widget',
        );
        expect(request.method).toBe('POST');
        expect(request.redirect).toBe('manual');
        const envelope = (await request.json()) as Record<string, unknown>;
        const { payload } = envelope;
        expect(payload).toBe(nativePayload);
        return responseFor(envelope);
      },
    });
    const result = yield* Effect.promise(() =>
      transport.request({
        ...coordinate,
        payload: nativePayload,
      }),
    );
    expect(result.payload).toBe(nativePayload);
    expect(result.admitted.identity.buildId).toBe('built-remote');
    expect(counts()).toEqual([1, 1]);
  }).pipe(Effect.runPromise));

test('supports Worker Request redirect modes without following manifest or snapshot redirects', () =>
  Effect.gen(function* () {
    const NativeRequest = globalThis.Request;
    const observed: { method: string; redirect: RequestRedirect }[] = [];
    class WorkerRequest extends NativeRequest {
      constructor(
        input: ConstructorParameters<typeof NativeRequest>[0],
        init?: RequestInit,
      ) {
        if (init?.redirect === 'error')
          throw new TypeError(
            'Invalid redirect value, must be follow or manual.',
          );
        super(input, init);
        observed.push({ method: this.method, redirect: this.redirect });
      }
    }
    globalThis.Request = WorkerRequest;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        globalThis.Request = NativeRequest;
      }),
    );

    const { transport, counts } = fixture();
    expect(
      (yield* Effect.promise(() =>
        transport.request({ ...coordinate, payload: nativePayload }),
      )).payload,
    ).toBe(nativePayload);
    expect(observed).toEqual([
      { method: 'GET', redirect: 'manual' },
      { method: 'POST', redirect: 'manual' },
    ]);
    expect(counts()).toEqual([1, 1]);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([
  ...[301, 302, 303, 307, 308].map(status => ({ phase: 'manifest', status })),
  ...[301, 302, 303, 307, 308].map(status => ({ phase: 'snapshot', status })),
])(
  'rejects $phase redirect $status and cancels its body without following Location',
  ({ phase, status }) =>
    Effect.gen(function* () {
      const cancellation = Promise.withResolvers<void>();
      let canceled = false;
      const redirect = (body: unknown) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(JSON.stringify(body)),
              );
            },
            cancel() {
              canceled = true;
              return cancellation.promise;
            },
          }),
          {
            status,
            headers: { location: 'https://foreign.example/redirect-target' },
          },
        );
      const { transport, counts } = fixture({
        async fetchManifest(request) {
          expect(request.url).toBe(requestCoordinate.manifestUrl);
          expect(request.redirect).toBe('manual');
          return phase === 'manifest'
            ? redirect(manifestFixture())
            : Response.json(manifestFixture());
        },
        async render(request) {
          expect(request.redirect).toBe('manual');
          const envelope = await request.json();
          return redirect({
            ...envelope,
            schema: 'ultramodern.worker-federation-response',
            payload: nativePayload,
          });
        },
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          cancellation.resolve();
        }),
      );

      yield* Effect.promise(() =>
        expect(
          transport.request({ ...coordinate, payload: nativePayload }),
        ).rejects.toThrow(`publication request failed (${status})`),
      );
      expect(canceled).toBe(true);
      expect(counts()).toEqual([1, phase === 'manifest' ? 0 : 1]);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(['admission', 'snapshot'] as const)(
  'a reused admission or repeated snapshot cannot return after its caller deadline (%s)',
  kind =>
    Effect.gen(function* () {
      useDeadlineClock();
      const { transport, counts } = fixture({ requestTimeout: 100 });
      yield* Effect.promise(() =>
        transport.request({ ...coordinate, payload: nativePayload }),
      );
      const now = rstest
        .spyOn(performance, 'now')
        .mockImplementationOnce(() => 0)
        .mockImplementation(() => 101);
      if (kind === 'snapshot') now.mockImplementationOnce(() => 0);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          now.mockRestore();
        }),
      );

      yield* Effect.promise(() =>
        expect(
          kind === 'admission'
            ? transport.admit(coordinate)
            : transport.request({ ...coordinate, payload: nativePayload }),
        ).rejects.toThrow('deadline'),
      );
      expect(counts()).toEqual([1, 1]);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test('rejects foreign renderer admission and changed service paths before remote execution', () =>
  Effect.gen(function* () {
    const foreign = manifestFixture();
    foreign.metaData.ultramodernRenderer.runtime.version = 'incompatible';
    const first = fixture({ manifest: foreign });
    yield* Effect.promise(() =>
      expect(
        first.transport.request({ ...coordinate, payload: {} }),
      ).rejects.toThrow(),
    );
    expect(first.counts()).toEqual([1, 0]);
    const changed = manifestFixture();
    changed.metaData.ultramodernWorkerFederation.exposes['./Widget'].paths.en =
      '/en/arbitrary-import';
    const second = fixture({ manifest: changed });
    yield* Effect.promise(() =>
      expect(
        second.transport.request({ ...coordinate, payload: {} }),
      ).rejects.toThrow('service coordinate'),
    );
    expect(second.counts()).toEqual([1, 0]);
  }).pipe(Effect.runPromise));

test('rejects absent binding/expose/locale before any network request', () =>
  Effect.gen(function* () {
    const { transport, counts } = fixture();
    for (const request of [
      { remote: 'foreign' },
      { expose: './Missing' },
      { locale: 'de' },
    ])
      yield* Effect.promise(() =>
        expect(
          transport.request({ ...coordinate, ...request, payload: {} }),
        ).rejects.toThrow('configured service'),
      );
    expect(counts()).toEqual([0, 0]);
  }).pipe(Effect.runPromise));

test.each(['x', 'é', '😀', '"', '\\'])(
  'caps the final request envelope with UTF8 and JSON escaping for %s',
  async character => {
    const admitted = admitWorkerFederationExpose({
      ...requestCoordinate,
      manifest: manifestFixture(),
    });
    const overhead = new TextEncoder().encode(
      workerFederationWireJson(
        workerFederationEnvelope('request', admitted, ''),
      ),
    ).byteLength;
    const encodedCharacterBytes =
      new TextEncoder().encode(JSON.stringify(character)).byteLength - 2;
    const repetitions = Math.floor(
      (WORKER_FEDERATION_MAX_BODY_BYTES - overhead) / encodedCharacterBytes,
    );
    const payload = character.repeat(repetitions);
    const { transport, counts } = fixture({
      async render(request) {
        expect(
          (await request.clone().arrayBuffer()).byteLength,
        ).toBeLessThanOrEqual(WORKER_FEDERATION_MAX_BODY_BYTES);
        return responseFor(await request.json());
      },
    });
    expect((await transport.request({ ...coordinate, payload })).payload).toBe(
      nativePayload,
    );
    await expect(
      transport.request({ ...coordinate, payload: payload + character }),
    ).rejects.toThrow('8 MiB');
    expect(counts()).toEqual([1, 1]);
  },
);

test('rejects an oversized raw native payload before cache or manifest allocation', () =>
  Effect.gen(function* () {
    const { transport, counts } = fixture();
    yield* Effect.promise(() =>
      expect(
        transport.request({
          ...coordinate,
          payload: 'x'.repeat(WORKER_FEDERATION_MAX_BODY_BYTES + 1),
        }),
      ).rejects.toThrow('8 MiB'),
    );
    expect(counts()).toEqual([0, 0]);
  }).pipe(Effect.runPromise));

test('hot manifest reads retain the request budget spent encoding its native payload', async () => {
  useDeadlineClock();
  let clock = 0;
  let pulls = 0;
  let canceled = false;
  rstest.spyOn(performance, 'now').mockImplementation(() => clock);
  const bytes = new TextEncoder().encode(JSON.stringify(manifestFixture()));
  const chunkSize = Math.ceil(bytes.byteLength / 10);
  const { transport, counts } = fixture({
    requestTimeout: 100,
    async fetchManifest() {
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              clock += 10;
              const offset = pulls++ * chunkSize;
              controller.enqueue(bytes.subarray(offset, offset + chunkSize));
              if (offset + chunkSize >= bytes.byteLength) controller.close();
            },
            cancel() {
              canceled = true;
            },
          },
          { highWaterMark: 0 },
        ),
      );
    },
  });
  await expect(
    transport.request({
      ...coordinate,
      payload: {
        get native() {
          clock += 60;
          return 'native codec encoding';
        },
      },
    }),
  ).rejects.toThrow('deadline');
  expect(pulls).toBe(4);
  expect(canceled).toBe(true);
  expect(counts()).toEqual([1, 0]);
});

test('response validation cannot commit success after the outer budget expires', () =>
  Effect.gen(function* () {
    useDeadlineClock();
    let clock = 0;
    let expire = true;
    rstest.spyOn(performance, 'now').mockImplementation(() => clock);
    const readEnvelope = workerFederationContract.readWorkerFederationEnvelope;
    rstest
      .spyOn(workerFederationContract, 'readWorkerFederationEnvelope')
      .mockImplementation((value, kind, admitted) => {
        const payload = readEnvelope(value, kind, admitted);
        if (kind === 'response' && expire) clock += 101;
        return payload;
      });
    const { transport, counts } = fixture({ requestTimeout: 100 });
    yield* Effect.promise(() =>
      expect(transport.request({ ...coordinate, payload: {} })).rejects.toThrow(
        'deadline',
      ),
    );
    expect(counts()).toEqual([1, 1]);
    expire = false;
    expect(
      (yield* Effect.promise(() =>
        transport.request({ ...coordinate, payload: {} }),
      )).payload,
    ).toBe(nativePayload);
    expect(counts()).toEqual([1, 2]);
  }).pipe(Effect.runPromise));

test('rejects an oversized declared manifest without reading and admits a fresh retry', () =>
  Effect.gen(function* () {
    let healthy = false;
    let pulls = 0;
    let canceled = false;
    const { transport, counts } = fixture({
      async fetchManifest() {
        if (healthy) return Response.json(manifestFixture());
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              pull() {
                pulls++;
              },
              cancel() {
                canceled = true;
              },
            },
            { highWaterMark: 0 },
          ),
          {
            headers: {
              'content-length': String(WORKER_FEDERATION_MAX_BODY_BYTES + 1),
            },
          },
        );
      },
    });
    yield* Effect.promise(() =>
      expect(transport.admit(coordinate)).rejects.toThrow('8 MiB'),
    );
    expect(counts()).toEqual([1, 0]);
    expect(pulls).toBe(0);
    expect(canceled).toBe(true);
    healthy = true;
    expect(
      (yield* Effect.promise(() =>
        transport.request({ ...coordinate, payload: {} }),
      )).payload,
    ).toBe(nativePayload);
    expect(counts()).toEqual([2, 1]);
  }).pipe(Effect.runPromise));

test.each([undefined, '1'])(
  'streamed response overflow with Content-Length %s cancels without awaiting it and retries',
  async contentLength => {
    useDeadlineClock();
    let healthy = false;
    const cancellation = Promise.withResolvers<void>();
    let canceled = false;
    const { transport, counts } = fixture({
      requestTimeout: 100,
      async render(request) {
        if (healthy) return responseFor(await request.json());
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new Uint8Array(WORKER_FEDERATION_MAX_BODY_BYTES + 1),
              );
            },
            cancel() {
              canceled = true;
              return cancellation.promise;
            },
          }),
          {
            headers:
              contentLength !== undefined
                ? { 'content-length': contentLength }
                : {},
          },
        );
      },
    });
    try {
      await expect(
        transport.request({ ...coordinate, payload: {} }),
      ).rejects.toThrow('8 MiB');
      expect(canceled).toBe(true);
      healthy = true;
      expect(
        (await transport.request({ ...coordinate, payload: {} })).payload,
      ).toBe(nativePayload);
      expect(counts()).toEqual([2, 2]);
    } finally {
      cancellation.resolve();
    }
    await transport.admit(coordinate);
    expect(counts()).toEqual([2, 2]);
  },
);

test('pins the configured service method even when its source object changes later', () =>
  Effect.gen(function* () {
    const { transport, service, counts } = fixture();
    service.fetch = async () => {
      throw new Error('replacement binding must not run');
    };
    expect(
      (yield* Effect.promise(() =>
        transport.request({ ...coordinate, payload: {} }),
      )).payload,
    ).toBe(nativePayload);
    expect(counts()).toEqual([1, 1]);
  }).pipe(Effect.runPromise));

test('uses the same service binding for manifest admission and the native snapshot', () =>
  Effect.gen(function* () {
    const methods: string[] = [];
    const transport = createWorkerFederationTransport({
      services: [
        {
          remote: coordinate.remote,
          manifestUrl: requestCoordinate.manifestUrl,
          fragments: [
            {
              expose: coordinate.expose,
              boundaryId: 'tractorContainer',
              paths: { en: '/en/_mf/fragment/widget' },
            },
          ],
          async fetch(request) {
            methods.push(request.method);
            if (request.method === 'GET')
              return Response.json(manifestFixture());
            return responseFor(
              (await request.json()) as Record<string, unknown>,
            );
          },
        },
      ],
      admitRendererContract,
    });
    expect(
      (yield* Effect.promise(() =>
        transport.request({ ...coordinate, payload: {} }),
      )).payload,
    ).toBe(nativePayload);
    expect(methods).toEqual(['GET', 'POST']);
  }).pipe(Effect.runPromise));

test('keeps the admitted publication throughout one document when the publisher changes', () =>
  Effect.gen(function* () {
    const manifest = manifestFixture();
    const { transport } = fixture({
      manifest,
      async render(request) {
        const envelope = (await request.json()) as Record<string, unknown>;
        manifest.metaData.ultramodernRenderer.identities.index.buildId =
          'new-build';
        return responseFor(envelope);
      },
    });
    const first = yield* Effect.promise(() =>
      transport.request({
        ...coordinate,
        payload: { boundary: 'first' },
      }),
    );
    const second = yield* Effect.promise(() =>
      transport.request({
        ...coordinate,
        payload: { boundary: 'second' },
      }),
    );
    expect(first.admitted.identity.buildId).toBe('built-remote');
    expect(second.admitted.identity.buildId).toBe('built-remote');
  }).pipe(Effect.runPromise));

test('deduplicates equal native requests within one document and separates native authorities', () =>
  Effect.gen(function* () {
    const { transport, counts } = fixture();
    const [first, second] = yield* Effect.promise(() =>
      Promise.all([
        transport.request({
          ...coordinate,
          payload: { document: 'one', boundary: 'same' },
        }),
        transport.request({
          ...coordinate,
          payload: { boundary: 'same', document: 'one' },
        }),
      ]),
    );
    expect(first).toBe(second);
    expect(counts()).toEqual([1, 1]);
    yield* Effect.promise(() =>
      transport.request({
        ...coordinate,
        payload: { document: 'two', boundary: 'same' },
      }),
    );
    expect(counts()).toEqual([1, 2]);
    const otherDocument = fixture();
    yield* Effect.promise(() =>
      otherDocument.transport.request({
        ...coordinate,
        payload: { document: 'one', boundary: 'same' },
      }),
    );
    expect(otherDocument.counts()).toEqual([1, 1]);
  }).pipe(Effect.runPromise));

test('one canceled consumer does not abort another consumer of the same native snapshot', async () => {
  const { promise: gate, resolve: finish } = Promise.withResolvers<void>();
  let sharedSignal!: AbortSignal;
  const { transport, counts } = fixture({
    async render(request) {
      sharedSignal = request.signal;
      const envelope = (await request.json()) as Record<string, unknown>;
      await gate;
      return responseFor(envelope);
    },
  });
  const canceled = new AbortController();
  const first = transport.request({
    ...coordinate,
    payload: {},
    signal: canceled.signal,
  });
  const second = transport.request({ ...coordinate, payload: {} });
  await Promise.resolve();
  canceled.abort(new Error('caller canceled'));
  await expect(first).rejects.toThrow('caller canceled');
  finish();
  expect((await second).payload).toBe(nativePayload);
  expect(sharedSignal.aborted).toBe(false);
  expect(counts()).toEqual([1, 1]);
});

test('canceling the final consumer aborts transport and allows an immediate fresh retry', async () => {
  const { promise: started, resolve: entered } = Promise.withResolvers<void>();
  const { promise: stalled, resolve: release } = Promise.withResolvers<void>();
  let requests = 0;
  let firstSignal!: AbortSignal;
  const { transport, counts } = fixture({
    async render(request) {
      const envelope = (await request.json()) as Record<string, unknown>;
      if (++requests === 1) {
        firstSignal = request.signal;
        entered();
        await stalled;
      }
      return responseFor(envelope);
    },
  });
  const canceled = new AbortController();
  const pending = transport.request({
    ...coordinate,
    payload: {},
    signal: canceled.signal,
  });
  await started;
  canceled.abort(new Error('document disposed'));
  await expect(pending).rejects.toThrow('document disposed');
  expect(firstSignal.aborted).toBe(true);
  expect(
    (await transport.request({ ...coordinate, payload: {} })).payload,
  ).toBe(nativePayload);
  release();
  expect(requests).toBe(2);
  // A canceled snapshot does not invalidate the already accepted publication.
  expect(counts()).toEqual([1, 2]);
});

test('rejects changed response publication and retries without a failed snapshot cache', () =>
  Effect.gen(function* () {
    let requests = 0;
    const { transport } = fixture({
      async render(request) {
        const envelope = (await request.json()) as Record<string, unknown>;
        if (++requests === 1) {
          const { authority } = envelope;
          if (
            typeof authority !== 'object' ||
            authority === null ||
            !('origin' in authority)
          ) {
            throw new Error('Missing request authority origin');
          }
          authority.origin = 'https://foreign.example';
        }
        return responseFor(envelope);
      },
    });
    yield* Effect.promise(() =>
      expect(transport.request({ ...coordinate, payload: {} })).rejects.toThrow(
        'admitted publication',
      ),
    );
    expect(
      (yield* Effect.promise(() =>
        transport.request({ ...coordinate, payload: {} }),
      )).payload,
    ).toBe(nativePayload);
    expect(requests).toBe(2);
  }).pipe(Effect.runPromise));

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise<void>(resolve => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

test.each(['http503', 'header-hang', 'body-hang', 'manifest-body-hang'])(
  'bounds real HTTP %s through the full body and retries after recovery in the same transport',
  async failure => {
    useDeadlineClock();
    const stalled = Promise.withResolvers<void>();
    let healthy = false;
    let manifestRequests = 0;
    let renderRequests = 0;
    let bodyReads = 0;
    const readBody = workerFederationLease.readWorkerFederationJsonBody;
    rstest
      .spyOn(workerFederationLease, 'readWorkerFederationJsonBody')
      .mockImplementation((...args) => {
        const reading = readBody(...args);
        bodyReads++;
        // Wait for the client body reader, not merely the server's write:
        // headers and a partial body must arrive before expiring the lease.
        if (
          !healthy &&
          ((failure === 'manifest-body-hang' && bodyReads === 1) ||
            (failure === 'body-hang' && bodyReads === 2))
        ) {
          stalled.resolve();
        }
        return reading;
      });
    const server = http.createServer(async (request, response) => {
      if (request.url === '/mf-manifest.json') {
        manifestRequests++;
        if (!healthy && failure === 'manifest-body-hang') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.write('{');
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(manifestFixture()));
        return;
      }
      renderRequests++;
      if (!healthy && failure === 'http503') {
        response.writeHead(503).end('native snapshot unavailable');
        return;
      }
      if (!healthy && failure === 'header-hang') {
        stalled.resolve();
        return;
      }
      if (!healthy && failure === 'body-hang') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          ...envelope,
          schema: 'ultramodern.worker-federation-response',
          payload: nativePayload,
        }),
      );
    });
    servers.push(server);
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const transport = createWorkerFederationTransport({
      services: [
        {
          remote: coordinate.remote,
          manifestUrl: `${origin}/mf-manifest.json`,
          fragments: [
            {
              expose: './Widget',
              boundaryId: 'tractorContainer',
              paths: { en: '/en/_mf/fragment/widget' },
            },
          ],
          fetch: request => fetch(request),
        },
      ],
      admitRendererContract,
      requestTimeout: 100,
    });
    const pending = transport.request({
      ...coordinate,
      payload: nativePayload,
    });
    const rejected = expect(pending).rejects.toThrow(
      failure === 'http503' ? '503' : 'deadline',
    );
    if (failure !== 'http503') {
      await stalled.promise;
      await rstest.advanceTimersByTimeAsync(100);
    }
    await rejected;
    healthy = true;
    expect(
      (await transport.request({ ...coordinate, payload: nativePayload }))
        .payload,
    ).toBe(nativePayload);
    expect(manifestRequests).toBe(
      failure === 'header-hang' || failure === 'body-hang' ? 1 : 2,
    );
    expect(renderRequests).toBe(failure === 'manifest-body-hang' ? 1 : 2);
  },
);

test('lazy admission shares the document authority with the following snapshot', () =>
  Effect.gen(function* () {
    const { transport, counts } = fixture();
    const admitted = yield* Effect.promise(() => transport.admit(coordinate));
    expect(counts()).toEqual([1, 0]);
    const result = yield* Effect.promise(() =>
      transport.request({
        ...coordinate,
        payload: nativePayload,
      }),
    );
    expect(result.admitted).toBe(admitted);
    expect(counts()).toEqual([1, 1]);
  }).pipe(Effect.runPromise));

test('cancelling one lazy admission preserves another consumer and snapshot', async () => {
  const abort = new AbortController();
  const { transport, counts } = fixture();
  const first = transport.admit({ ...coordinate, signal: abort.signal });
  const second = transport.admit(coordinate);
  abort.abort(new Error('first admission disposed'));
  await expect(first).rejects.toThrow('first admission disposed');
  const admitted = await second;
  const result = await transport.request({
    ...coordinate,
    payload: nativePayload,
  });
  expect(result.admitted).toBe(admitted);
  expect(counts()).toEqual([1, 1]);
});

test('resolves the authored import alias to its pinned topology publisher', () =>
  Effect.gen(function* () {
    const methods: string[] = [];
    const transport = createWorkerFederationTransport({
      services: [
        {
          remote: 'tractor',
          alias: 'tractorComponents',
          manifestUrl: requestCoordinate.manifestUrl,
          fragments: [
            {
              expose: './Widget',
              boundaryId: 'tractorContainer',
              paths: { en: '/en/_mf/fragment/widget' },
            },
          ],
          async fetch(request) {
            methods.push(request.method);
            return request.method === 'GET'
              ? Response.json(manifestFixture())
              : responseFor(await request.json());
          },
        },
      ],
      admitRendererContract,
    });
    const admitted = yield* Effect.promise(() =>
      transport.admit({
        ...coordinate,
        remote: 'tractorComponents',
      }),
    );
    const result = yield* Effect.promise(() =>
      transport.request({
        ...coordinate,
        payload: nativePayload,
      }),
    );
    expect(result.admitted).toBe(admitted);
    expect(admitted.authority.worker.remote).toBe('tractor');
    expect(methods).toEqual(['GET', 'POST']);
  }).pipe(Effect.runPromise));

test('settled snapshots stay with live boundaries rather than accumulating in the document transport', () =>
  Effect.gen(function* () {
    const { transport, counts } = fixture();
    const options = { ...coordinate, payload: { revision: 0 } };
    const [first, concurrent] = yield* Effect.promise(() =>
      Promise.all([transport.request(options), transport.request(options)]),
    );
    expect(first).toBe(concurrent);
    expect(counts()).toEqual([1, 1]);
    const repeated = yield* Effect.promise(() => transport.request(options));
    expect(repeated).not.toBe(first);
    expect(repeated.admitted).toBe(first.admitted);
    expect(counts()).toEqual([1, 2]);
    for (let revision = 1; revision <= 40; revision++)
      yield* Effect.promise(() =>
        transport.request({ ...coordinate, payload: { revision } }),
      );
    yield* Effect.promise(() => transport.request(options));
    expect(counts()).toEqual([1, 43]);
  }).pipe(Effect.runPromise));

test('document retirement aborts all active snapshots and prevents reuse of accepted authority', async () => {
  const owner = new AbortController();
  let entered = 0;
  const { promise: started, resolve: allEntered } =
    Promise.withResolvers<void>();
  const { promise: stalled, resolve: release } = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const { transport, counts } = fixture({
    signal: owner.signal,
    async render(request) {
      signals.push(request.signal);
      if (++entered === 2) allEntered();
      const envelope = await request.json();
      await stalled;
      return responseFor(envelope);
    },
  });
  const requests = [1, 2].map(revision =>
    transport.request({ ...coordinate, payload: { revision } }),
  );
  await started;
  owner.abort(new Error('document replaced'));
  await expect(Promise.all(requests)).rejects.toThrow('document replaced');
  expect(signals.every(signal => signal.aborted)).toBe(true);
  await expect(transport.admit(coordinate)).rejects.toThrow(
    'document replaced',
  );
  await expect(
    transport.request({ ...coordinate, payload: {} }),
  ).rejects.toThrow('document replaced');
  expect(counts()).toEqual([1, 2]);
  transport.dispose();
  release();
});

test('a late old-publisher failure cannot evict the replacement publication', () =>
  Effect.gen(function* () {
    const oldManifest = manifestFixture();
    const newManifest = manifestFixture();
    newManifest.metaData.ultramodernRenderer.identities.index.buildId =
      'replacement-build';
    let replacement = false;
    const { promise: started, resolve: oldEntered } =
      Promise.withResolvers<void>();
    const { promise: oldFailure, resolve: rejectOld } =
      Promise.withResolvers<void>();
    const { transport, counts } = fixture({
      async fetchManifest() {
        return Response.json(replacement ? newManifest : oldManifest);
      },
      async render(request) {
        const envelope = await request.json();
        if (envelope.payload === 'slow-old') {
          oldEntered();
          await oldFailure;
          return new Response('old unavailable', { status: 503 });
        }
        if (envelope.payload === 'evict-old')
          return new Response('old unavailable', { status: 503 });
        return responseFor(envelope);
      },
    });
    const stale = transport.request({ ...coordinate, payload: 'slow-old' });
    yield* Effect.promise(() => started);
    yield* Effect.promise(() =>
      expect(
        transport.request({ ...coordinate, payload: 'evict-old' }),
      ).rejects.toThrow('503'),
    );
    replacement = true;
    const fresh = yield* Effect.promise(() =>
      transport.request({ ...coordinate, payload: 'fresh' }),
    );
    expect(fresh.admitted.identity.buildId).toBe('replacement-build');
    rejectOld();
    yield* Effect.promise(() => expect(stale).rejects.toThrow('503'));
    const actual = yield* Effect.promise(() => transport.admit(coordinate));
    expect(actual).toBe(fresh.admitted);
    expect(counts()).toEqual([2, 3]);
  }).pipe(Effect.runPromise));

test('captures and freezes only the exact completed expose CSS with its admitted build', () =>
  Effect.gen(function* () {
    const manifest = manifestFixture();
    const css = {
      sync: ['widget.css', 'https://cdn.example/native.css'],
      async: ['widget.css', '//cdn.example/lazy.css', '/nested.css'],
    };
    Object.assign(manifest.metaData, {
      publicPath: 'https://tractor.example/client/',
    });
    Object.assign(manifest, {
      exposes: [
        { path: './Other', assets: { css: { sync: ['other.css'] } } },
        { path: './Widget', assets: { css } },
      ],
    });
    const { transport } = fixture({ manifest });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        transport.dispose();
      }),
    );

    const result = yield* Effect.promise(() => transport.admit(coordinate));
    expect(result.styles).toEqual([
      'https://tractor.example/client/widget.css',
      'https://cdn.example/native.css',
      '//cdn.example/lazy.css',
      'https://tractor.example/client/nested.css',
    ]);
    expect(Object.isFrozen(result.styles)).toBe(true);
    css.sync[0] = 'mutated-original.css';
    Object.assign(manifest.metaData, { publicPath: 'https://later.example/' });
    expect(result.styles[0]).toBe('https://tractor.example/client/widget.css');
    expect(result.coordinate.native.publisherBuildId).toBe(
      'native-client-build',
    );
    expect(result.identity.buildId).toBe('built-remote');
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([
  '/client/assets/',
  'client/assets/',
  '//CDN.Example/client/assets/',
  'HTTPS://CDN.Example/client/../assets/',
])('preserves the browser stylesheet identity with publicPath %s', publicPath =>
  Effect.gen(function* () {
    const css = {
      sync: [
        'widget.css',
        '/nested.css',
        'HTTPS://CDN.Example/a/../widget.css',
      ],
      async: ['widget.css', '//CDN.Example/lazy/../widget.css'],
    };
    const manifest = manifestFixture();
    Object.assign(manifest.metaData, { publicPath });
    Object.assign(manifest, {
      exposes: [
        { path: './Other', assets: { css: { sync: ['unrelated.css'] } } },
        { path: './Widget', assets: { css } },
      ],
    });
    const instance: FederationInstance = {
      loadRemote: () => Promise.resolve(null),
      remoteHandler: {
        idToRemoteMap: {
          'tractor/Widget': { name: 'tractor', expose: './Widget' },
        },
      },
      moduleCache: new Map([['tractor', { remoteInfo: {} }]]),
      snapshotHandler: {
        getGlobalRemoteInfo: () => ({
          remoteSnapshot: {
            publicPath,
            remoteEntry: 'remoteEntry.js',
            modules: [
              {
                modulePath: './Other',
                assets: { css: { sync: ['unrelated.css'] } },
              },
              { modulePath: './Widget', assets: { css } },
            ],
          },
        }),
      },
    };
    const { transport } = fixture({ manifest });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        transport.dispose();
      }),
    );

    const browserStyles = remoteBrowserAssets(instance, 'tractor/Widget')?.css;
    expect(browserStyles).toHaveLength(4);
    expect(
      (yield* Effect.promise(() => transport.admit(coordinate))).styles,
    ).toEqual(browserStyles);
  }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(['auto', undefined])(
  'rejects dynamic-only publicPath %s for completed expose CSS',
  publicPath =>
    Effect.gen(function* () {
      const manifest = manifestFixture();
      Object.assign(manifest.metaData, {
        publicPath,
        getPublicPath: 'function () { throw new Error("must not execute"); }',
      });
      Object.assign(widgetAssets(manifest).css, { sync: ['widget.css'] });
      const { transport } = fixture({ manifest });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          transport.dispose();
        }),
      );

      yield* Effect.promise(() =>
        expect(transport.admit(coordinate)).rejects.toThrow(
          'completed static publicPath',
        ),
      );
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(['auto', undefined])(
  'admits an expose without CSS without evaluating dynamic publicPath %s',
  publicPath =>
    Effect.gen(function* () {
      const manifest = manifestFixture();
      Object.assign(manifest.metaData, {
        publicPath,
        getPublicPath: 'function () { throw new Error("must not execute"); }',
      });
      Object.assign(widgetAssets(manifest), { css: undefined });
      const { transport } = fixture({ manifest });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          transport.dispose();
        }),
      );

      expect(
        (yield* Effect.promise(() => transport.admit(coordinate))).styles,
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([
  { exposes: undefined },
  { exposes: [{ path: './Other' }] },
  { exposes: [{ path: './Widget' }, { path: './Widget' }] },
  { exposes: [{ path: './Widget', assets: { css: { sync: 'bad.css' } } }] },
  { exposes: [{ path: './Widget', assets: { css: { sync: [1] } } }] },
  {
    exposes: [
      {
        path: './Widget',
        assets: { css: { sync: ['https://user:secret@cdn.example/a.css'] } },
      },
    ],
  },
  {
    exposes: [
      {
        path: './Widget',
        assets: { css: { sync: ['https://cdn.example/a.css#fragment'] } },
      },
    ],
  },
  { exposes: [{ path: './Widget', assets: { css: { sync: ['bad\n.css'] } } }] },
  {
    exposes: [
      { path: './Widget', assets: { css: { sync: ['javascript:alert(1)'] } } },
    ],
  },
  {
    exposes: [
      { path: './Widget', assets: { css: { sync: ['data:text/css,body{}'] } } },
    ],
  },
  {
    exposes: [
      {
        path: './Widget',
        assets: { css: { sync: ['ftp://cdn.example/a.css'] } },
      },
    ],
  },
  {
    exposes: [
      { path: './Widget', assets: { css: { sync: ['file:/tmp/a.css'] } } },
    ],
  },
])('rejects missing, ambiguous or malformed completed expose CSS %j', assets =>
  Effect.gen(function* () {
    const manifest = manifestFixture();
    Object.assign(manifest.metaData, {
      publicPath: 'https://tractor.example/client/',
    });
    Object.assign(manifest, assets);
    const { transport } = fixture({ manifest });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        transport.dispose();
      }),
    );

    yield* Effect.promise(() =>
      expect(transport.admit(coordinate)).rejects.toThrow(),
    );
  }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([
  'javascript:alert(1)',
  'data:text/css,body{}',
  'ftp://cdn.example/assets/',
  'file:/tmp/assets/',
  'https://user:secret@cdn.example/assets/',
  'https://cdn.example/assets/#fragment',
  'https://cdn.example/ass\nets/',
])(
  'rejects unsafe completed publicPath before CSS composition %s',
  publicPath =>
    Effect.gen(function* () {
      const manifest = manifestFixture();
      Object.assign(manifest.metaData, { publicPath });
      Object.assign(widgetAssets(manifest).css, { sync: ['widget.css'] });
      const { transport } = fixture({ manifest });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          transport.dispose();
        }),
      );

      yield* Effect.promise(() =>
        expect(transport.admit(coordinate)).rejects.toThrow(),
      );
    }).pipe(Effect.scoped, Effect.runPromise),
);
