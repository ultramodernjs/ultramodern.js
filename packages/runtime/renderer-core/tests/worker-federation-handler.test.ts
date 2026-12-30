import { Effect } from 'effect';
import * as workerFederationContract from '../src/worker-federation/contract';
import {
  admitWorkerFederationExpose,
  workerFederationEnvelope,
  workerFederationWireJson,
} from '../src/worker-federation/contract';
import { createWorkerFederationHandler } from '../src/worker-federation/handler';
import { WORKER_FEDERATION_MAX_BODY_BYTES } from '../src/worker-federation/lease';
import { createWorkerFederationTransport } from '../src/worker-federation/transport';
import {
  admitRendererContract,
  manifestFixture,
  requestCoordinate,
} from './worker-federation.fixture';
import { useDeadlineClock } from './worker-federation-clock.fixture';

afterEach(() => {
  rstest.useRealTimers();
});

const manifest = manifestFixture();
const admitted = admitWorkerFederationExpose({
  ...requestCoordinate,
  manifest,
});
const nativeRequest = '{"native":"request codec bytes"}';
const nativeSnapshot = '{"native":"snapshot codec bytes"}';

function requestFixture(
  value: unknown = workerFederationEnvelope('request', admitted, nativeRequest),
  url = admitted.endpoint,
) {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: workerFederationWireJson(value),
  });
}

function handlerFixture(
  options: {
    rejectNative?: boolean;
    render?: () => Promise<unknown>;
    requestTimeout?: number;
    load?: () => Promise<unknown>;
    prepare?: () => Promise<string>;
    release?: () => void | Promise<void>;
  } = {},
) {
  const calls: string[] = [];
  const executions: unknown[] = [];
  const handler = createWorkerFederationHandler({
    publication: {
      renderer: manifest.metaData.ultramodernRenderer,
      worker: manifest.metaData.ultramodernWorkerFederation,
    },
    manifestUrl: requestCoordinate.manifestUrl,
    exposes: {
      './Widget': () => {
        calls.push('import');
        if (options.load !== undefined) return options.load();
        return Promise.resolve({ default: 'static native component' });
      },
    },
    admitRendererContract,
    admitNativeRequest(payload, execution) {
      calls.push('native admission');
      expect(execution.admitted.coordinate.native).toEqual({
        publisherBuildId: 'native-client-build',
        runtimeABI: 1,
      });
      expect(execution.admitted.identity.buildId).toBe('built-remote');
      expect(payload).toBe(nativeRequest);
      executions.push(execution);
      if (options.rejectNative === true)
        throw new Error('native authority rejected');
      return options.prepare !== undefined ? options.prepare() : nativeRequest;
    },
    releaseNativeRequest(payload) {
      calls.push('release');
      expect(payload).toBe(nativeRequest);
      return options.release?.();
    },
    async renderNativeSnapshot(module, payload, execution) {
      calls.push('render');
      expect(module).toEqual({ default: 'static native component' });
      expect(payload).toBe(nativeRequest);
      executions.push(execution);
      return options.render !== undefined ? options.render() : nativeSnapshot;
    },
    ...(options.requestTimeout === undefined
      ? {}
      : { requestTimeout: options.requestTimeout }),
  });
  return { handler, calls, executions };
}

test('admits native authority before importing and preserves the native codec bytes', () =>
  Effect.gen(function* () {
    const { handler, calls, executions } = handlerFixture();
    const response = yield* Effect.promise(() => handler(requestFixture()));
    expect(response?.status).toBe(200);
    const snapshot = yield* Effect.promise(() =>
      Promise.resolve(response?.json()),
    );
    expect(snapshot?.payload).toBe(nativeSnapshot);
    expect(calls).toEqual(['native admission', 'import', 'render', 'release']);
    expect(executions[0]).toBe(executions[1]);
  }).pipe(Effect.runPromise));

test('rejects native admission before an expose module can execute', () =>
  Effect.gen(function* () {
    const { handler, calls } = handlerFixture({ rejectNative: true });
    const response = yield* Effect.promise(() => handler(requestFixture()));
    expect(response?.status).toBe(400);
    expect(calls).toEqual(['native admission']);
  }).pipe(Effect.runPromise));

test('disposal before deferred native admission prevents its side effects', async () => {
  const controller = new AbortController();
  const readEnvelope = workerFederationContract.readWorkerFederationEnvelope;
  const reader = rstest
    .spyOn(workerFederationContract, 'readWorkerFederationEnvelope')
    .mockImplementation((...args) => {
      const payload = readEnvelope(...args);
      queueMicrotask(() =>
        controller.abort(new Error('disposed before admission')),
      );
      return payload;
    });
  try {
    const { handler, calls } = handlerFixture();
    await expect(
      handler(new Request(requestFixture(), { signal: controller.signal })),
    ).rejects.toThrow('disposed before admission');
    expect(calls).toEqual([]);
  } finally {
    reader.mockRestore();
  }
});

test('releases a prepared native request after expose import fails', () =>
  Effect.gen(function* () {
    const { handler, calls } = handlerFixture({
      async load() {
        throw new Error('expose import failed');
      },
    });
    expect(
      (yield* Effect.promise(() => handler(requestFixture())))?.status,
    ).toBe(502);
    expect(calls).toEqual(['native admission', 'import', 'release']);
  }).pipe(Effect.runPromise));

test('retains both the expose failure and a failing native release', () =>
  Effect.gen(function* () {
    const { handler, calls } = handlerFixture({
      async load() {
        throw new Error('expose import failed');
      },
      release() {
        throw new Error('native context disposal failed');
      },
    });
    const response = yield* Effect.promise(() => handler(requestFixture()));
    expect(response?.status).toBe(502);
    const message = yield* Effect.promise(() =>
      Promise.resolve(response?.text()),
    );
    expect(message).toContain('expose import failed');
    expect(message).toContain('native context disposal failed');
    expect(calls).toEqual(['native admission', 'import', 'release']);
  }).pipe(Effect.runPromise));

test('releases a preparation resolving after the deadline without importing', () =>
  Effect.gen(function* () {
    useDeadlineClock();
    const preparing = Promise.withResolvers<void>();
    const preparation = Promise.withResolvers<string>();
    const releaseCompleted = Promise.withResolvers<void>();
    const { handler, calls } = handlerFixture({
      requestTimeout: 20,
      prepare: () => {
        preparing.resolve();
        return preparation.promise;
      },
      release: () => releaseCompleted.resolve(),
    });
    const pending = handler(requestFixture());
    yield* Effect.promise(() => preparing.promise);
    yield* Effect.promise(() => rstest.advanceTimersByTimeAsync(20));
    expect((yield* Effect.promise(() => pending))?.status).toBe(504);
    expect(calls).toEqual(['native admission']);
    preparation.resolve(nativeRequest);
    yield* Effect.promise(() => releaseCompleted.promise);
    expect(calls).toEqual(['native admission', 'release']);
  }).pipe(Effect.runPromise));

test('request abort releases an admitted handle once and preserves its reason', async () => {
  const { promise: rendering, resolve: entered } =
    Promise.withResolvers<void>();
  const controller = new AbortController();
  const lateRender = Promise.withResolvers<string>();
  const { handler, calls } = handlerFixture({
    render: () => {
      entered();
      return lateRender.promise;
    },
  });
  const pending = handler(
    new Request(requestFixture(), { signal: controller.signal }),
  );
  try {
    await rendering;
    controller.abort(new Error('document canceled'));
    await expect(pending).rejects.toThrow('document canceled');
    expect(calls).toEqual(['native admission', 'import', 'render', 'release']);
  } finally {
    lateRender.resolve('late snapshot');
  }
  await lateRender.promise;
  expect(calls.filter(value => value === 'release')).toHaveLength(1);
});

test('the same outer deadline bounds native release without blocking later requests', async () => {
  useDeadlineClock();
  const releasing = Promise.withResolvers<void>();
  let healthy = false;
  const lateRelease = Promise.withResolvers<void>();
  const { handler, calls } = handlerFixture({
    requestTimeout: 20,
    release: () => {
      releasing.resolve();
      return healthy ? Promise.resolve() : lateRelease.promise;
    },
  });
  const pending = handler(requestFixture());
  try {
    await releasing.promise;
    await rstest.advanceTimersByTimeAsync(20);
    expect((await pending)?.status).toBe(504);
    healthy = true;
    const recovered = await handler(requestFixture());
    expect(recovered?.status).toBe(200);
    expect((await recovered?.json())?.payload).toBe(nativeSnapshot);
    expect(calls.filter(value => value === 'release')).toHaveLength(2);
  } finally {
    lateRelease.resolve();
  }
  await rstest.advanceTimersByTimeAsync(0);
  expect(calls.filter(value => value === 'release')).toHaveLength(2);
});

test('a hot failing native release cannot return before checking its expired deadline', async () => {
  useDeadlineClock();
  let clock = 0;
  rstest.spyOn(performance, 'now').mockImplementation(() => clock);
  const { handler, calls } = handlerFixture({
    requestTimeout: 100,
    release() {
      clock = 101;
      throw new Error('native context disposal failed');
    },
  });
  const response = await handler(requestFixture());
  expect(response?.status).toBe(504);
  const message = await response?.text();
  expect(message).toContain('native context disposal failed');
  expect(message).toContain('deadline');
  expect(calls).toEqual(['native admission', 'import', 'render', 'release']);
});

test('caller disposal during release prevents an already prepared successful response', async () => {
  const controller = new AbortController();
  const { handler, calls } = handlerFixture({
    release: () => controller.abort(new Error('disposed during release')),
  });
  await expect(
    handler(new Request(requestFixture(), { signal: controller.signal })),
  ).rejects.toThrow('disposed during release');
  expect(calls).toEqual(['native admission', 'import', 'render', 'release']);
});

test('rejects an oversized declared request before reading or native admission', () =>
  Effect.gen(function* () {
    let pulls = 0;
    let canceled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulls++;
        },
        cancel() {
          canceled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const { handler, calls } = handlerFixture();
    const response = yield* Effect.promise(() =>
      handler(
        new Request(admitted.endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(WORKER_FEDERATION_MAX_BODY_BYTES + 1),
          },
          body,
          duplex: 'half',
        } as RequestInit),
      ),
    );
    expect(response?.status).toBe(413);
    expect(pulls).toBe(0);
    expect(canceled).toBe(true);
    expect(calls).toEqual([]);
  }).pipe(Effect.runPromise));

test('caps the complete producer response and releases its prepared request', () =>
  Effect.gen(function* () {
    const envelopeBytes = new TextEncoder().encode(
      workerFederationWireJson(
        workerFederationEnvelope('response', admitted, ''),
      ),
    ).byteLength;
    let size = WORKER_FEDERATION_MAX_BODY_BYTES - envelopeBytes;
    const { handler, calls } = handlerFixture({
      render: () => Promise.resolve('a'.repeat(size)),
    });
    const accepted = yield* Effect.promise(() => handler(requestFixture()));
    expect(accepted?.status).toBe(200);
    expect(
      (yield* Effect.promise(() => Promise.resolve(accepted?.arrayBuffer())))
        ?.byteLength,
    ).toBe(WORKER_FEDERATION_MAX_BODY_BYTES);
    size++;
    const rejected = yield* Effect.promise(() => handler(requestFixture()));
    expect(rejected?.status).toBe(502);
    const actual = yield* Effect.promise(() =>
      Promise.resolve(rejected?.text()),
    );
    expect(actual).toContain('8 MiB');
    expect(calls.filter(value => value === 'release')).toHaveLength(2);
  }).pipe(Effect.runPromise));

test('a huge native exception cannot bypass the error body limit', async () => {
  const { handler, calls } = handlerFixture({
    async render() {
      throw new Error('x'.repeat(WORKER_FEDERATION_MAX_BODY_BYTES + 1));
    },
  });
  const response = await handler(requestFixture());
  expect(response?.status).toBe(502);
  expect(await response?.text()).toBe('Worker federation request failed.');
  expect(calls).toEqual(['native admission', 'import', 'render', 'release']);
});

test.each([
  'renderer-build',
  'native-build',
  'runtime-abi',
  'expose',
  'locale',
  'origin',
  'source',
])('rejects forged %s before native admission/import', async field => {
  const envelope = JSON.parse(
    workerFederationWireJson(
      workerFederationEnvelope('request', admitted, nativeRequest),
    ),
  );
  if (field === 'renderer-build')
    envelope.authority.renderer.identities.index.buildId = 'another-build';
  if (field === 'native-build')
    envelope.authority.worker.exposes['./Widget'].native.publisherBuildId =
      'another-native-build';
  if (field === 'runtime-abi')
    envelope.authority.worker.exposes['./Widget'].native.runtimeABI = 2;
  if (field === 'expose') envelope.expose = './Missing';
  if (field === 'locale') envelope.locale = 'fr';
  if (field === 'origin') envelope.authority.origin = 'https://another.example';
  if (field === 'source') envelope.import = './arbitrary-component.ts';
  const { handler, calls } = handlerFixture();
  expect((await handler(requestFixture(envelope)))?.status).toBe(400);
  expect(calls).toEqual([]);
});

test.each([
  'https://another.example/en/_mf/fragment/widget',
  'https://tractor.example/en/_mf/fragment/widget?source=other',
  'https://tractor.example/fr/_mf/fragment/widget',
])('compares incoming endpoint %s with its own pinned publication', url =>
  Effect.gen(function* () {
    const { handler, calls } = handlerFixture();
    expect(
      (yield* Effect.promise(() => handler(requestFixture(undefined, url))))
        ?.status,
    ).toBe(400);
    expect(calls).toEqual([]);
  }).pipe(Effect.runPromise),
);

test('leaves ordinary document routes to the existing Worker dispatcher', () =>
  Effect.gen(function* () {
    const { handler, calls } = handlerFixture();
    const actual = yield* Effect.promise(() =>
      handler(new Request('https://tractor.example/en/store')),
    );
    expect(actual).toBeUndefined();
    expect(calls).toEqual([]);
  }).pipe(Effect.runPromise));

test('rejects a registry which does not match the complete static publication', () => {
  expect(() =>
    createWorkerFederationHandler({
      publication: {
        renderer: manifest.metaData.ultramodernRenderer,
        worker: manifest.metaData.ultramodernWorkerFederation,
      },
      manifestUrl: requestCoordinate.manifestUrl,
      exposes: { './Foreign': async () => ({}) },
      admitRendererContract,
      admitNativeRequest: payload => payload,
      releaseNativeRequest: () => undefined,
      renderNativeSnapshot: () => nativeSnapshot,
    }),
  ).toThrow('registry conflicts');
});

test('bounds a stalled ingress body before any expose runs', () =>
  Effect.gen(function* () {
    useDeadlineClock();
    const reading = Promise.withResolvers<void>();
    let canceled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{'));
      },
      pull() {
        reading.resolve();
      },
      cancel() {
        canceled = true;
      },
    });
    const { handler, calls } = handlerFixture({ requestTimeout: 20 });
    const pending = handler(
      new Request(admitted.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        duplex: 'half',
      } as RequestInit),
    );
    yield* Effect.promise(() => reading.promise);
    yield* Effect.promise(() => rstest.advanceTimersByTimeAsync(20));
    const response = yield* Effect.promise(() => pending);
    expect(response?.status).toBe(504);
    expect(canceled).toBe(true);
    expect(calls).toEqual([]);
  }).pipe(Effect.runPromise));

test('bounds native rendering, forwards abort, and accepts a fresh request after recovery', async () => {
  useDeadlineClock();
  const rendering = Promise.withResolvers<void>();
  let healthy = false;
  const lateRender = Promise.withResolvers<string>();
  const { handler, executions } = handlerFixture({
    requestTimeout: 20,
    render: () => {
      rendering.resolve();
      return healthy ? Promise.resolve(nativeSnapshot) : lateRender.promise;
    },
  });
  const pending = handler(requestFixture());
  const envelopes = rstest.spyOn(
    workerFederationContract,
    'workerFederationEnvelope',
  );
  try {
    try {
      await rendering.promise;
      await rstest.advanceTimersByTimeAsync(20);
      expect((await pending)?.status).toBe(504);
      expect((executions[1] as { signal: AbortSignal }).signal.aborted).toBe(
        true,
      );
      healthy = true;
      const recovered = await handler(requestFixture());
      expect(recovered?.status).toBe(200);
      expect((await recovered?.json())?.payload).toBe(nativeSnapshot);
    } finally {
      lateRender.resolve('late snapshot');
    }
    await rstest.advanceTimersByTimeAsync(0);
    expect(
      envelopes.mock.calls.filter(([kind]) => kind === 'response'),
    ).toHaveLength(1);
  } finally {
    envelopes.mockRestore();
  }
});

test('caller disposal reaches native rendering through the same abort signal', async () => {
  const { promise: started, resolve: entered } = Promise.withResolvers<void>();
  const lateRender = Promise.withResolvers<string>();
  const { handler, executions, calls } = handlerFixture({
    render: () => {
      entered();
      return lateRender.promise;
    },
  });
  const controller = new AbortController();
  const pending = handler(
    new Request(requestFixture(), { signal: controller.signal }),
  );
  try {
    await started;
    controller.abort(new Error('host document disposed'));
    await expect(pending).rejects.toThrow('host document disposed');
    expect((executions[1] as { signal: AbortSignal }).signal.aborted).toBe(
      true,
    );
  } finally {
    lateRender.resolve('late snapshot');
  }
  await lateRender.promise;
  expect(calls.filter(value => value === 'release')).toHaveLength(1);
});

test('disposal between import resolution and its continuation prevents native rendering', async () => {
  const controller = new AbortController();
  const { handler, calls } = handlerFixture({
    load() {
      queueMicrotask(() =>
        queueMicrotask(() =>
          controller.abort(new Error('disposed after import')),
        ),
      );
      return Promise.resolve({ default: 'static native component' });
    },
  });
  await expect(
    handler(new Request(requestFixture(), { signal: controller.signal })),
  ).rejects.toThrow('disposed after import');
  expect(calls).toEqual(['native admission', 'import', 'release']);
});

test('transport and static handler agree on the complete admitted response', () =>
  Effect.gen(function* () {
    const { handler, calls } = handlerFixture();
    const transport = createWorkerFederationTransport({
      services: [
        {
          remote: 'tractor',
          manifestUrl: requestCoordinate.manifestUrl,
          fragments: [
            {
              expose: './Widget',
              boundaryId: 'tractorContainer',
              paths: { en: '/en/_mf/fragment/widget' },
            },
          ],
          fetch: async request => (await handler(request))!,
        },
      ],
      admitRendererContract,
      fetchManifest: async () => Response.json(manifestFixture()),
    });
    expect(
      (yield* Effect.promise(() =>
        transport.request({
          remote: 'tractor',
          expose: './Widget',
          locale: 'en',
          payload: nativeRequest,
        }),
      )).payload,
    ).toBe(nativeSnapshot);
    expect(calls).toEqual(['native admission', 'import', 'render', 'release']);
  }).pipe(Effect.runPromise));
