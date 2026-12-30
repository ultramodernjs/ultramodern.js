import { Effect } from 'effect';
import {
  createDataBatchTransport,
  type DataBatchRequestItem,
  type DataBatchRequestPayload,
  type DataBatchResponseItem,
  type DataBatchTransportOptions,
  DEFAULT_DATA_BATCH_ENDPOINT,
} from '../src/data-platform';
import { createDataPlatformBatchRequestHandler } from '../src/effect/handler/batch-handler';

type BatchFetch = NonNullable<DataBatchTransportOptions['fetch']>;

const IDENTITY_HEADERS = [
  'origin',
  'forwarded',
  'x-forwarded-client-cert',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-proto',
  'x-real-ip',
  'x-tenant-id',
  'x-subject-id',
  'x-user-id',
  'x-verified-producer',
] as const;

const parseBatchPayload = (init?: RequestInit) =>
  JSON.parse(String(init?.body)) as DataBatchRequestPayload;

const createBatchResponse = (
  payload: DataBatchRequestPayload,
  mapItem: (item: DataBatchRequestItem, index: number) => unknown,
) =>
  Response.json({
    protocolVersion: 2,
    batchId: payload.batchId,
    receivedAt: Date.now(),
    items: payload.items.map(
      (item, index): DataBatchResponseItem => ({
        id: item.id,
        status: 200,
        headers: [['content-type', 'application/json']],
        body: {
          encoding: 'base64',
          data: btoa(JSON.stringify(mapItem(item, index))),
        },
      }),
    ),
  });

const advance = async (milliseconds: number) => {
  await rs.advanceTimersByTimeAsync(milliseconds);
  await Promise.resolve();
};

describe('Effect batch queue behavior', () => {
  beforeEach(() => {
    rs.useFakeTimers();
  });

  afterEach(() => {
    rs.useRealTimers();
    rs.restoreAllMocks();
  });

  test('flushes a singleton only when its interval expires', () =>
    Effect.gen(function* () {
      const fetchMock = rs.fn<BatchFetch>(async (input, init) => {
        expect(String(input)).toBe('http://localhost/api/single');
        expect(init?.method).toBe('GET');
        return Response.json({ source: 'single' });
      });
      const request = createDataBatchTransport({
        fetch: fetchMock,
        flushIntervalMs: 25,
      });

      const pending = request('http://localhost/api/single');

      expect(fetchMock).not.toHaveBeenCalled();
      yield* Effect.promise(() => advance(24));
      expect(fetchMock).not.toHaveBeenCalled();
      yield* Effect.promise(() => advance(1));

      yield* Effect.promise(() =>
        expect(pending).resolves.toEqual({ source: 'single' }),
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }).pipe(Effect.runPromise));

  test('keeps batches within the size limit while others are in flight', async () => {
    let executed = 0;
    const handler = createDataPlatformBatchRequestHandler({
      dataPlatform: { batch: { allowedMethods: ['POST'] } },
      handleItem: async () => Response.json({ id: ++executed }),
    });
    const release = Promise.withResolvers<void>();
    const batches: string[][] = [];
    const request = createDataBatchTransport({
      allowedMethods: ['POST'],
      flushIntervalMs: 5,
      fetch: async (input, init) => {
        batches.push(parseBatchPayload(init).items.map(item => item.path));
        await release.promise;
        return handler.handle(new Request(input, init));
      },
    });

    const pending = Promise.allSettled(
      Array.from({ length: 40 }, (_, index) =>
        request(`http://localhost/items/${index}`, {
          method: 'POST',
          body: '{}',
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    try {
      await advance(5);
      expect(executed).toBe(0);
      expect(batches.map(batch => batch.length)).toEqual([16, 16, 8]);
      expect(batches.flat()).toEqual(
        Array.from({ length: 40 }, (_, index) => `/items/${index}`),
      );
    } finally {
      release.resolve();
    }

    const rejected = (await pending).filter(
      ({ status }) => status === 'rejected',
    );
    expect(rejected).toEqual([]);
    expect(executed).toBe(40);
    expect(batches.map(batch => batch.length)).toEqual([16, 16, 8]);
  });

  test('demultiplexes responses when time and randomness collide', () =>
    Effect.gen(function* () {
      const timestamp = 1_725_000_000_000;
      rs.spyOn(Date, 'now').mockReturnValue(timestamp);
      rs.spyOn(Math, 'random').mockReturnValue(0.5);

      const itemIds: string[] = [];
      const fetchMock = rs.fn<BatchFetch>(async (_input, init) => {
        const payload = parseBatchPayload(init);
        itemIds.push(...payload.items.map(item => item.id));
        return Response.json({
          protocolVersion: 2,
          batchId: payload.batchId,
          receivedAt: timestamp,
          items: payload.items.toReversed().map(
            (item): DataBatchResponseItem => ({
              id: item.id,
              status: 200,
              headers: [['content-type', 'application/json']],
              body: {
                encoding: 'base64',
                data: btoa(JSON.stringify({ path: item.path })),
              },
            }),
          ),
        });
      });
      const request = createDataBatchTransport({
        allowedMethods: ['POST'],
        fetch: fetchMock,
        flushIntervalMs: 100,
        maxBatchSize: 2,
      });

      const pending = Promise.all([
        request('http://localhost/api/first', { method: 'POST' }),
        request('http://localhost/api/second', { method: 'POST' }),
      ]);

      yield* Effect.promise(() =>
        expect(pending).resolves.toEqual([
          { path: '/api/first' },
          { path: '/api/second' },
        ]),
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(itemIds).toHaveLength(2);
      expect(new Set(itemIds).size).toBe(2);
    }).pipe(Effect.runPromise));

  const batchPath = '/internal/data-batch';
  type PartitionContext = {
    name: string;
    origin: string;
    authorization: string;
    cookie: string;
    credentials: RequestCredentials;
    requestInput?: boolean;
  };
  const partitionContexts: PartitionContext[] = [
    {
      name: 'cookie-alpha',
      origin: 'http://one.test',
      authorization: 'Bearer shared',
      cookie: 'session=alpha',
      credentials: 'same-origin',
    },
    {
      name: 'cookie-beta',
      origin: 'http://one.test',
      authorization: 'Bearer shared',
      cookie: 'session=beta',
      credentials: 'same-origin',
    },
    {
      name: 'authorization-beta',
      origin: 'http://one.test',
      authorization: 'Bearer beta',
      cookie: 'session=alpha',
      credentials: 'same-origin',
    },
    {
      name: 'credentials-include',
      origin: 'http://one.test',
      authorization: 'Bearer shared',
      cookie: 'session=alpha',
      credentials: 'include',
      requestInput: true,
    },
    {
      name: 'other-origin',
      origin: 'http://two.test',
      authorization: 'Bearer shared',
      cookie: 'session=alpha',
      credentials: 'same-origin',
    },
  ];

  const runPartitionScenario = () => {
    const trustedIdentity = Object.fromEntries(
      IDENTITY_HEADERS.map(name => [name, `trusted:${name}`]),
    );
    const handler = createDataPlatformBatchRequestHandler({
      dataPlatform: { batch: { endpoint: batchPath } },
      handleItem: async request =>
        Response.json({
          path: new URL(request.url).pathname,
          authorization: request.headers.get('authorization'),
          cookie: request.headers.get('cookie'),
          identity: Object.fromEntries(
            IDENTITY_HEADERS.map(name => [name, request.headers.get(name)]),
          ),
        }),
    });
    const outerRequests: Array<{
      endpoint: string;
      authorization: string | null;
      cookie: string | null;
      credentials: RequestCredentials | null;
      paths: string[];
      outerIdentity: Array<string | null>;
      itemCredentials: Array<Array<string | null>>;
      itemIdentity: Array<Array<string | null>>;
      serializedCredentials: boolean;
    }> = [];
    const fetchMock = rs.fn<BatchFetch>(async (input, init) => {
      const headers = new Headers(init?.headers);
      const serializedPayload = String(init?.body);
      const payload = JSON.parse(serializedPayload) as DataBatchRequestPayload;
      outerRequests.push({
        endpoint: String(input),
        authorization: headers.get('authorization'),
        cookie: headers.get('cookie'),
        credentials: init?.credentials ?? null,
        paths: payload.items.map(item => item.path),
        outerIdentity: IDENTITY_HEADERS.map(name => headers.get(name)),
        itemCredentials: payload.items.map(item => [
          item.headers?.['authorization'] ?? null,
          item.headers?.['cookie'] ?? null,
        ]),
        itemIdentity: payload.items.map(item =>
          IDENTITY_HEADERS.map(name => item.headers?.[name] ?? null),
        ),
        serializedCredentials: serializedPayload.includes('"credentials"'),
      });

      for (const [name, value] of Object.entries(trustedIdentity)) {
        headers.set(name, value);
      }
      return handler.handle(new Request(String(input), { ...init, headers }));
    });
    const request = createDataBatchTransport({
      endpoint: batchPath,
      fetch: fetchMock,
      flushIntervalMs: 100,
      maxBatchSize: 2,
    });

    const pending = Promise.all(
      partitionContexts.flatMap(context =>
        ['a', 'b'].map(suffix => {
          const url = `${context.origin}/api/${context.name}-${suffix}`;
          const init: RequestInit = {
            credentials: context.credentials,
            headers: {
              ...Object.fromEntries(
                IDENTITY_HEADERS.map(name => [
                  name,
                  `spoofed:${name}:${context.name}`,
                ]),
              ),
              authorization: context.authorization,
              cookie: context.cookie,
            },
          };
          return context.requestInput === true
            ? request(new Request(url, init))
            : request(url, init);
        }),
      ),
    );

    return { pending, outerRequests, trustedIdentity };
  };

  test('partitions by endpoint, credentials, and outer auth', () =>
    Effect.gen(function* () {
      const { pending, outerRequests, trustedIdentity } =
        runPartitionScenario();

      yield* Effect.promise(() =>
        expect(pending).resolves.toEqual(
          partitionContexts.flatMap(context =>
            ['a', 'b'].map(suffix => ({
              path: `/api/${context.name}-${suffix}`,
              authorization: context.authorization,
              cookie: context.cookie,
              identity: trustedIdentity,
            })),
          ),
        ),
      );
      expect(outerRequests).toHaveLength(partitionContexts.length);
      expect(
        outerRequests.map(call => ({
          endpoint: call.endpoint,
          authorization: call.authorization,
          cookie: call.cookie,
          credentials: call.credentials,
          paths: call.paths,
        })),
      ).toEqual(
        expect.arrayContaining(
          partitionContexts.map(context => ({
            endpoint: `${context.origin}${batchPath}`,
            authorization: context.authorization,
            cookie: context.cookie,
            credentials: context.credentials,
            paths: [`/api/${context.name}-a`, `/api/${context.name}-b`],
          })),
        ),
      );
    }).pipe(Effect.runPromise));

  test('does not promote spoofed identity headers to the outer request', () =>
    Effect.gen(function* () {
      const { pending, outerRequests } = runPartitionScenario();
      yield* Effect.promise(() => pending);

      expect(
        outerRequests.every(call =>
          call.outerIdentity.every(value => value === null),
        ),
      ).toBe(true);
      expect(
        outerRequests.every(call =>
          call.itemCredentials.every(values =>
            values.every(value => value === null),
          ),
        ),
      ).toBe(true);
      expect(
        outerRequests.every(call =>
          call.itemIdentity.every(values =>
            values.every(value => value?.startsWith('spoofed:')),
          ),
        ),
      ).toBe(true);
      expect(
        outerRequests.every(call => call.serializedCredentials === false),
      ).toBe(true);
    }).pipe(Effect.runPromise));

  test('holds requests enqueued during a flush for the next interval', async () => {
    const firstFlush = Promise.withResolvers<void>();
    const batches: string[][] = [];
    const fetchMock = rs.fn<BatchFetch>(async (_input, init) => {
      const payload = parseBatchPayload(init);
      batches.push(payload.items.map(item => item.path));
      if (batches.length === 1) {
        await firstFlush.promise;
      }
      return createBatchResponse(payload, item => ({ path: item.path }));
    });
    const request = createDataBatchTransport({
      fetch: fetchMock,
      flushIntervalMs: 30,
      maxBatchSize: 8,
    });

    const firstBatch = Promise.all([
      request('http://localhost/api/in-flight-a'),
      request('http://localhost/api/in-flight-b'),
    ]);
    let nextBatch: Promise<unknown[]>;
    try {
      await advance(30);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      nextBatch = Promise.all([
        request('http://localhost/api/queued-a'),
        request('http://localhost/api/queued-b'),
      ]);
      await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      firstFlush.resolve();
    }
    await expect(firstBatch).resolves.toEqual([
      { path: '/api/in-flight-a' },
      { path: '/api/in-flight-b' },
    ]);
    await advance(29);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);

    await expect(nextBatch).resolves.toEqual([
      { path: '/api/queued-a' },
      { path: '/api/queued-b' },
    ]);
    expect(batches).toEqual([
      ['/api/in-flight-a', '/api/in-flight-b'],
      ['/api/queued-a', '/api/queued-b'],
    ]);
  });

  test('deduplicates unsignaled reads but preserves identical mutations', () =>
    Effect.gen(function* () {
      const calls: Array<{ url: string; paths?: string[] }> = [];
      const fetchMock = rs.fn<BatchFetch>(async (input, init) => {
        const url = String(input);
        if (!url.endsWith(DEFAULT_DATA_BATCH_ENDPOINT)) {
          calls.push({ url });
          return Response.json({ value: 'deduped' });
        }
        const payload = parseBatchPayload(init);
        calls.push({ url, paths: payload.items.map(item => item.path) });
        return createBatchResponse(payload, (_item, index) => ({ index }));
      });
      const request = createDataBatchTransport({
        allowedMethods: ['GET', 'POST'],
        fetch: fetchMock,
        flushIntervalMs: 10,
        maxBatchSize: 2,
      });

      const firstRead = request('http://localhost/api/dedupe', {
        headers: { 'x-stable': 'same' },
      });
      const secondRead = request('http://localhost/api/dedupe', {
        headers: { 'x-stable': 'same' },
      });
      expect(secondRead).toBe(firstRead);
      const reads = Promise.all([firstRead, secondRead]);
      yield* Effect.promise(() => advance(9));
      expect(fetchMock).not.toHaveBeenCalled();
      yield* Effect.promise(() => advance(1));
      expect(calls).toEqual([{ url: 'http://localhost/api/dedupe' }]);
      yield* Effect.promise(() =>
        expect(reads).resolves.toEqual([
          { value: 'deduped' },
          { value: 'deduped' },
        ]),
      );

      const mutations = Promise.all([
        request('http://localhost/api/mutation', { method: 'POST' }),
        request('http://localhost/api/mutation', { method: 'POST' }),
      ]);
      yield* Effect.promise(() =>
        expect(mutations).resolves.toEqual([{ index: 0 }, { index: 1 }]),
      );
      expect(calls).toEqual([
        { url: 'http://localhost/api/dedupe' },
        {
          url: `http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`,
          paths: ['/api/mutation', '/api/mutation'],
        },
      ]);
    }).pipe(Effect.runPromise));
});
