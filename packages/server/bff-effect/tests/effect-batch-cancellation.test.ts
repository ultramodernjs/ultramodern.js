import { Effect } from 'effect';
import {
  type DataBatchRequestPayload,
  type DataBatchTransportEvent,
  DEFAULT_DATA_BATCH_ENDPOINT,
} from '../src/data-platform';
import {
  BatchBucketRegistry,
  createBatchTransportQueue,
} from '../src/data-platform/batch/queue';

type BatchDispatch = {
  payload: DataBatchRequestPayload;
  signal: RequestInit['signal'];
};

const batchResponse = (payload: DataBatchRequestPayload) =>
  Response.json({
    protocolVersion: 2,
    batchId: payload.batchId,
    receivedAt: payload.sentAt,
    items: payload.items.map(item => ({
      id: item.id,
      status: 200,
      headers: [['content-type', 'application/json']],
      body: {
        encoding: 'base64',
        data: btoa(JSON.stringify({ path: item.path })),
      },
    })),
  });

const parseBatchPayload = (init?: RequestInit) =>
  JSON.parse(String(init?.body)) as DataBatchRequestPayload;

const createQueue = (
  fetch: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
  options: {
    allowedMethods?: string[];
    flushIntervalMs?: number;
    maxBatchSize?: number;
    requestTimeoutMs?: number;
    onEvent?: (event: DataBatchTransportEvent) => void;
  } = {},
  bucketRegistry?: BatchBucketRegistry,
) =>
  createBatchTransportQueue({
    baseFetch: fetch,
    ...(bucketRegistry === undefined ? {} : { bucketRegistry }),
    options: {
      flushIntervalMs: 100,
      maxBatchSize: 8,
      ...options,
    },
  });

const advance = async (milliseconds: number) => {
  await rs.advanceTimersByTimeAsync(milliseconds);
  await Promise.resolve();
};

describe('Effect batch cancellation and deadlines', () => {
  beforeEach(() => {
    rs.useFakeTimers();
  });

  afterEach(() => {
    rs.useRealTimers();
    rs.restoreAllMocks();
  });

  test('rejects an already-aborted request without enqueueing or fetching', () =>
    Effect.gen(function* () {
      const registry = new BatchBucketRegistry();
      const fetchMock = rs.fn(async () => Response.json({ unexpected: true }));
      const controller = new AbortController();
      const reason = new DOMException('caller stopped', 'AbortError');
      controller.abort(reason);

      const request = createQueue(fetchMock, {}, registry);
      yield* Effect.promise(() =>
        expect(
          request('http://localhost/already-aborted', {
            signal: controller.signal,
          }),
        ).rejects.toBe(reason),
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(registry.size).toBe(0);
    }).pipe(Effect.runPromise));

  test('removes an aborted queued item and batches only the survivors', () =>
    Effect.gen(function* () {
      const registry = new BatchBucketRegistry();
      const payloads: DataBatchRequestPayload[] = [];
      const fetchMock = rs.fn(async (input, init?: RequestInit) => {
        expect(String(input)).toBe(
          `http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`,
        );
        const payload = parseBatchPayload(init);
        payloads.push(payload);
        return batchResponse(payload);
      });
      const request = createQueue(fetchMock, { maxBatchSize: 2 }, registry);
      const controller = new AbortController();
      const reason = new DOMException('queued caller stopped', 'AbortError');

      const aborted = request('http://localhost/removed', {
        signal: controller.signal,
      });
      const abortedOutcome = Promise.allSettled([aborted]);
      yield* Effect.promise(() => Promise.resolve());
      expect(registry.size).toBe(1);
      controller.abort(reason);
      yield* Effect.promise(() =>
        expect(abortedOutcome).resolves.toEqual([
          { status: 'rejected', reason },
        ]),
      );

      const survivors = Promise.all([
        request('http://localhost/survivor-a'),
        request('http://localhost/survivor-b'),
      ]);
      yield* Effect.promise(() =>
        expect(survivors).resolves.toEqual([
          { path: '/survivor-a' },
          { path: '/survivor-b' },
        ]),
      );
      expect(payloads).toHaveLength(1);
      expect(payloads[0]?.items.map(item => item.path)).toEqual([
        '/survivor-a',
        '/survivor-b',
      ]);
      expect(registry.size).toBe(0);
    }).pipe(Effect.runPromise));

  test('does not deduplicate a signaled caller or abort its shared-key peer', async () => {
    const dispatched = Promise.withResolvers<BatchDispatch>();
    const release = Promise.withResolvers<void>();

    const fetchMock = rs.fn(async (_input, init?: RequestInit) => {
      const payload = parseBatchPayload(init);
      dispatched.resolve({ payload, signal: init?.signal });
      await release.promise;
      return batchResponse(payload);
    });
    const request = createQueue(fetchMock, { maxBatchSize: 2 });
    const controller = new AbortController();
    const reason = new DOMException('only one caller stopped', 'AbortError');

    const signaled = request('http://localhost/same-key', {
      signal: controller.signal,
    });
    const unsignaled = request('http://localhost/same-key');
    const outcomes = Promise.allSettled([signaled, unsignaled]);
    try {
      const { payload, signal } = await dispatched.promise;
      expect(payload.items).toHaveLength(2);
      controller.abort(reason);
      await expect(signaled).rejects.toBe(reason);
      expect(signal?.aborted).toBe(false);
    } finally {
      release.resolve();
    }

    await expect(outcomes).resolves.toEqual([
      { status: 'rejected', reason },
      { status: 'fulfilled', value: { path: '/same-key' } },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('aborts the outer POST only after every in-flight caller aborts', async () => {
    const registry = new BatchBucketRegistry();
    const events: DataBatchTransportEvent[] = [];
    const release = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<BatchDispatch>();
    const responses: Response[] = [];
    const fetchMock = rs.fn(async (_input, init?: RequestInit) => {
      const payload = parseBatchPayload(init);
      dispatched.resolve({ payload, signal: init?.signal });
      const response = batchResponse(payload);
      responses.push(response);
      await release.promise;
      return response;
    });
    const request = createQueue(
      fetchMock,
      { maxBatchSize: 2, onEvent: event => events.push(event) },
      registry,
    );
    const firstController = new AbortController();
    const secondController = new AbortController();
    const firstReason = new DOMException('first stopped', 'AbortError');
    const secondReason = new DOMException('second stopped', 'AbortError');
    const outcomes = Promise.allSettled([
      request('http://localhost/first', {
        signal: firstController.signal,
      }),
      request('http://localhost/second', {
        signal: secondController.signal,
      }),
    ]);

    try {
      const { signal: batchSignal } = await dispatched.promise;
      expect(batchSignal?.aborted).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      firstController.abort(firstReason);
      expect(batchSignal?.aborted).toBe(false);
      secondController.abort(secondReason);

      await expect(outcomes).resolves.toEqual([
        { status: 'rejected', reason: firstReason },
        { status: 'rejected', reason: secondReason },
      ]);
      expect(batchSignal?.aborted).toBe(true);
      expect(registry.size).toBe(0);
      expect(
        events.filter(event => event.reason === 'batch-transport-error'),
      ).toHaveLength(0);
    } finally {
      release.resolve();
    }
    await advance(0);
    expect(responses[0]?.bodyUsed).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(
      Promise.all([
        request('http://localhost/first'),
        request('http://localhost/second'),
      ]),
    ).resolves.toEqual([{ path: '/first' }, { path: '/second' }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      events.filter(event => event.reason === 'batch-transport-error'),
    ).toHaveLength(0);
    expect(registry.size).toBe(0);
  });

  test('starts the deadline while queued and frees the pending key', () =>
    Effect.gen(function* () {
      const registry = new BatchBucketRegistry();
      const payloads: DataBatchRequestPayload[] = [];
      const fetchMock = rs.fn(async (_input, init?: RequestInit) => {
        const payload = parseBatchPayload(init);
        payloads.push(payload);
        return batchResponse(payload);
      });
      const request = createQueue(
        fetchMock,
        { flushIntervalMs: 100, maxBatchSize: 2, requestTimeoutMs: 20 },
        registry,
      );

      const expired = request('http://localhost/reusable');
      const expiredOutcome = Promise.allSettled([expired]);
      yield* Effect.promise(() => advance(20));
      yield* Effect.promise(() =>
        expect(expiredOutcome).resolves.toEqual([
          {
            status: 'rejected',
            reason: expect.objectContaining({ name: 'TimeoutError' }),
          },
        ]),
      );
      expect(fetchMock).not.toHaveBeenCalled();
      expect(registry.size).toBe(0);

      yield* Effect.promise(() =>
        expect(
          Promise.all([
            request('http://localhost/reusable'),
            request('http://localhost/peer'),
          ]),
        ).resolves.toEqual([{ path: '/reusable' }, { path: '/peer' }]),
      );
      expect(payloads[0]?.items.map(item => item.path)).toEqual([
        '/reusable',
        '/peer',
      ]);
      expect(registry.size).toBe(0);
    }).pipe(Effect.runPromise));

  test('does not retain an empty bucket after oversized singleton fallback', () =>
    Effect.gen(function* () {
      const registry = new BatchBucketRegistry();
      const fetchMock = rs.fn(async (_input: string | URL | Request) =>
        Response.json({ direct: true }),
      );
      const request = createBatchTransportQueue({
        baseFetch: fetchMock,
        bucketRegistry: registry,
        options: {
          flushIntervalMs: 1_000,
          maxBatchBytes: 1_024,
        },
      });

      yield* Effect.promise(() =>
        expect(
          request(`http://localhost/${'x'.repeat(2_000)}`, {
            headers: {
              authorization: 'Bearer unique-credential',
              cookie: 'session=unique-partition',
            },
          }),
        ).resolves.toEqual({ direct: true }),
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain(
        DEFAULT_DATA_BATCH_ENDPOINT,
      );
      expect(registry.size).toBe(0);
    }).pipe(Effect.runPromise));

  test('does not replay reads or mutations after their in-flight deadline', async () => {
    const registry = new BatchBucketRegistry();
    const events: DataBatchTransportEvent[] = [];
    const calls: string[] = [];
    const mutationExecutions: string[] = [];
    const release = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<BatchDispatch>();
    const fetchMock = rs.fn(async (input, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith(DEFAULT_DATA_BATCH_ENDPOINT)) {
        const payload = parseBatchPayload(init);
        dispatched.resolve({ payload, signal: init?.signal });
        mutationExecutions.push(
          ...payload.items
            .filter(item => item.method === 'POST')
            .map(item => item.path),
        );
        if (calls.length === 1) {
          await release.promise;
          return new Response(null, { status: 404 });
        }
        return batchResponse(payload);
      }
      return Response.json({ replayed: true });
    });
    const request = createQueue(
      fetchMock,
      {
        allowedMethods: ['GET', 'POST'],
        maxBatchSize: 2,
        requestTimeoutMs: 25,
        onEvent: event => events.push(event),
      },
      registry,
    );
    const outcomes = Promise.allSettled([
      request('http://localhost/mutation', { method: 'POST' }),
      request('http://localhost/read'),
    ]);

    try {
      const { signal: batchSignal } = await dispatched.promise;

      expect(calls).toEqual([`http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`]);
      await advance(25);

      await expect(outcomes).resolves.toEqual([
        {
          status: 'rejected',
          reason: expect.objectContaining({ name: 'TimeoutError' }),
        },
        {
          status: 'rejected',
          reason: expect.objectContaining({ name: 'TimeoutError' }),
        },
      ]);
      expect(batchSignal?.aborted).toBe(true);
      expect(mutationExecutions).toEqual(['/mutation']);
      expect(calls).toEqual([`http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`]);
      expect(
        events.filter(event => event.reason === 'batch-timeout'),
      ).toHaveLength(1);
      expect(
        events.filter(event => event.reason === 'batch-transport-error'),
      ).toHaveLength(0);
      expect(registry.size).toBe(0);
    } finally {
      release.resolve();
    }
    await advance(0);
    const endpoint = `http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`;
    expect(calls).toEqual([endpoint]);
    await expect(
      Promise.all([
        request('http://localhost/read'),
        request('http://localhost/peer'),
      ]),
    ).resolves.toEqual([{ path: '/read' }, { path: '/peer' }]);
    expect(calls).toEqual([endpoint, endpoint]);
    expect(mutationExecutions).toEqual(['/mutation']);
    expect(
      events.filter(event => event.reason === 'batch-transport-error'),
    ).toHaveLength(0);
    expect(registry.size).toBe(0);
  });

  test('honors the signal carried by a source Request', () =>
    Effect.gen(function* () {
      const fetchMock = rs.fn(async () => Response.json({ unexpected: true }));
      const controller = new AbortController();
      const reason = new DOMException('source request stopped', 'AbortError');
      const sourceRequest = new Request('http://localhost/source-signal', {
        signal: controller.signal,
      });
      const request = createQueue(fetchMock);
      const pending = request(sourceRequest);
      const outcome = Promise.allSettled([pending]);
      yield* Effect.promise(() => Promise.resolve());
      controller.abort(reason);

      yield* Effect.promise(() =>
        expect(outcome).resolves.toEqual([{ status: 'rejected', reason }]),
      );
      expect(fetchMock).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));
});
