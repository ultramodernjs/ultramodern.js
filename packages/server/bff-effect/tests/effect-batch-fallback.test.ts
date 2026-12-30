import { Effect } from 'effect';
import {
  createDataBatchTransport,
  type DataBatchRequestItem,
  type DataBatchRequestPayload,
  type DataBatchResponseItem,
  type DataBatchTransportEvent,
  type DataBatchTransportOptions,
  DEFAULT_DATA_BATCH_ENDPOINT,
} from '../src/data-platform';

type BatchFetch = NonNullable<DataBatchTransportOptions['fetch']>;

const jsonResponse = (body: unknown, init: ResponseInit = {}) => {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json; charset=utf-8');
  }
  return new Response(JSON.stringify(body), { ...init, headers });
};

const parseBatchPayload = (init?: RequestInit) =>
  JSON.parse(String(init?.body)) as DataBatchRequestPayload;

const jsonBatchItem = (
  item: DataBatchRequestItem,
  body: unknown,
): DataBatchResponseItem => ({
  id: item.id,
  status: 200,
  headers: [['content-type', 'application/json; charset=utf-8']],
  body: {
    encoding: 'base64',
    data: btoa(JSON.stringify(body)),
  },
});

const createTransport = (
  fetch: BatchFetch,
  options: Partial<DataBatchTransportOptions> = {},
) =>
  createDataBatchTransport({
    allowedMethods: ['GET'],
    flushIntervalMs: 1_000,
    maxBatchSize: 2,
    fetch,
    ...options,
  });

describe('Effect batch fallback behavior', () => {
  for (const status of [404]) {
    test(`${status} disables the batch endpoint and makes future requests bypass it`, () =>
      Effect.gen(function* () {
        const events: DataBatchTransportEvent[] = [];
        const calls: string[] = [];
        const transport = createTransport(
          async input => {
            const url = String(input);
            calls.push(url);
            if (url.endsWith(DEFAULT_DATA_BATCH_ENDPOINT)) {
              return new Response('unavailable', { status });
            }
            return jsonResponse({ url });
          },
          {
            allowedMethods: ['GET', 'HEAD'],
            onEvent: event => events.push(event),
          },
        );

        yield* Effect.promise(() =>
          expect(
            Promise.all([
              transport('http://localhost/api/disabled-a'),
              transport('http://localhost/api/disabled-b', { method: 'HEAD' }),
            ]),
          ).resolves.toEqual([
            { url: 'http://localhost/api/disabled-a' },
            { url: 'http://localhost/api/disabled-b' },
          ]),
        );
        expect(calls).toEqual([
          `http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`,
          'http://localhost/api/disabled-a',
          'http://localhost/api/disabled-b',
        ]);
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'disable',
            endpoint: `http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`,
            reason: `batch-endpoint-unavailable-${String(status)}`,
          }),
        );

        yield* Effect.promise(() =>
          expect(transport('http://localhost/api/disabled-c')).resolves.toEqual(
            { url: 'http://localhost/api/disabled-c' },
          ),
        );
        expect(calls).toEqual([
          `http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`,
          'http://localhost/api/disabled-a',
          'http://localhost/api/disabled-b',
          'http://localhost/api/disabled-c',
        ]);
      }).pipe(Effect.runPromise));
  }

  test('replays a read but never a mutation after malformed or non-2xx batch responses', () =>
    Effect.gen(function* () {
      const scenarios = [
        {
          name: 'invalid-payload',
          reason: 'invalid-batch-response',
          response: () => jsonResponse({ not: 'a batch response' }),
        },
        {
          name: 'malformed-json',
          reason: 'batch-transport-error',
          response: () =>
            new Response('{', {
              headers: { 'content-type': 'application/json' },
            }),
        },
        {
          name: 'non-2xx',
          reason: 'batch-response-500',
          response: () => jsonResponse({ error: 'upstream' }, { status: 500 }),
        },
      ];

      for (const scenario of scenarios) {
        const events: DataBatchTransportEvent[] = [];
        const calls: string[] = [];
        const mutationExecutions: string[] = [];
        const transport = createTransport(
          async (input, init) => {
            const url = String(input);
            calls.push(url);
            if (url.endsWith(DEFAULT_DATA_BATCH_ENDPOINT)) {
              const payload = parseBatchPayload(init);
              mutationExecutions.push(
                ...payload.items
                  .filter(item => item.method === 'POST')
                  .map(item => item.path),
              );
              return scenario.response();
            }
            if (init?.method === 'POST') {
              mutationExecutions.push(new URL(url).pathname);
            }
            return jsonResponse({ source: 'fallback', url });
          },
          {
            allowedMethods: ['GET', 'POST'],
            onEvent: event => events.push(event),
          },
        );

        const outcomes = yield* Effect.promise(() =>
          Promise.allSettled([
            transport(`http://localhost/api/${scenario.name}-mutation`, {
              method: 'POST',
            }),
            transport(`http://localhost/api/${scenario.name}-read`),
          ]),
        );

        expect(outcomes).toEqual([
          {
            status: 'rejected',
            reason: expect.objectContaining({
              message: expect.stringContaining(scenario.reason),
            }),
          },
          {
            status: 'fulfilled',
            value: {
              source: 'fallback',
              url: `http://localhost/api/${scenario.name}-read`,
            },
          },
        ]);
        expect(mutationExecutions).toEqual([`/api/${scenario.name}-mutation`]);
        expect(calls).toEqual([
          `http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`,
          `http://localhost/api/${scenario.name}-read`,
        ]);
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'fallback',
            endpoint: `http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`,
            reason: scenario.reason,
            size: 2,
          }),
        );
      }
    }).pipe(Effect.runPromise));

  function createPartialBatch(
    mutationMethod: 'DELETE' | 'POST',
    present: 'read' | 'mutation',
  ) {
    const calls: Array<{ method: string; url: string }> = [];
    const executions: Array<{ method: string; path: string }> = [];
    const transport = createTransport(
      async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push({ method, url });
        if (url.endsWith(DEFAULT_DATA_BATCH_ENDPOINT)) {
          const payload = parseBatchPayload(init);
          const mutation = payload.items.find(
            item => item.method === mutationMethod,
          );
          const read = payload.items.find(item => item.method === 'GET');
          if (mutation === undefined || read === undefined) {
            throw new Error('Expected one mutation and one read');
          }
          for (const item of payload.items) {
            executions.push({ method: item.method, path: item.path });
          }
          const result = present === 'read' ? read : mutation;
          return jsonResponse({
            protocolVersion: 2,
            batchId: payload.batchId,
            receivedAt: payload.sentAt,
            items: [
              jsonBatchItem(result, { source: 'batch', path: result.path }),
            ],
          });
        }
        executions.push({ method, path: new URL(url).pathname });
        return jsonResponse({ source: 'single', url });
      },
      { allowedMethods: ['GET', mutationMethod] },
    );
    return { transport, calls, executions };
  }

  test('demuxes a present read without replaying a missing mutation result', () =>
    Effect.gen(function* () {
      const { transport, calls, executions } = createPartialBatch(
        'DELETE',
        'read',
      );

      const outcomes = yield* Effect.promise(() =>
        Promise.allSettled([
          transport('http://localhost/api/missing-mutation', {
            method: 'DELETE',
          }),
          transport('http://localhost/api/present-read'),
        ]),
      );

      expect(outcomes).toEqual([
        {
          status: 'rejected',
          reason: expect.objectContaining({
            message: expect.stringContaining('missing-batch-result'),
          }),
        },
        {
          status: 'fulfilled',
          value: {
            source: 'batch',
            path: '/api/present-read',
          },
        },
      ]);
      expect(executions).toEqual([
        { method: 'DELETE', path: '/api/missing-mutation' },
        { method: 'GET', path: '/api/present-read' },
      ]);
      expect(calls).toEqual([
        {
          method: 'POST',
          url: `http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`,
        },
      ]);
    }).pipe(Effect.runPromise));

  test('demuxes a present mutation and safely replays a missing read result', () =>
    Effect.gen(function* () {
      const { transport, calls, executions } = createPartialBatch(
        'POST',
        'mutation',
      );

      const outcomes = yield* Effect.promise(() =>
        Promise.allSettled([
          transport('http://localhost/api/present-mutation', {
            method: 'POST',
          }),
          transport('http://localhost/api/missing-read'),
        ]),
      );

      expect(outcomes).toEqual([
        {
          status: 'fulfilled',
          value: {
            source: 'batch',
            path: '/api/present-mutation',
          },
        },
        {
          status: 'fulfilled',
          value: {
            source: 'single',
            url: 'http://localhost/api/missing-read',
          },
        },
      ]);
      expect(executions).toEqual([
        { method: 'POST', path: '/api/present-mutation' },
        { method: 'GET', path: '/api/missing-read' },
        { method: 'GET', path: '/api/missing-read' },
      ]);
      expect(calls).toEqual([
        {
          method: 'POST',
          url: `http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`,
        },
        { method: 'GET', url: 'http://localhost/api/missing-read' },
      ]);
    }).pipe(Effect.runPromise));

  test('replays GET and HEAD but never POST or unknown methods after a batch transport error', () =>
    Effect.gen(function* () {
      const calls: Array<{ method: string; url: string }> = [];
      const mutationExecutions: string[] = [];
      const events: DataBatchTransportEvent[] = [];
      const transport = createTransport(
        async (input, init) => {
          const url = String(input);
          const method = init?.method || 'GET';
          calls.push({ method, url });
          if (url.endsWith(DEFAULT_DATA_BATCH_ENDPOINT)) {
            const payload = parseBatchPayload(init);
            mutationExecutions.push(
              ...payload.items
                .filter(item => item.method === 'POST')
                .map(item => item.path),
            );
            throw new Error('batch response was lost after dispatch');
          }
          if (method === 'POST') {
            mutationExecutions.push(new URL(url).pathname);
          }
          return jsonResponse({ source: 'fallback', url });
        },
        {
          allowedMethods: ['GET', 'HEAD', 'POST', 'UNKNOWN'],
          maxBatchSize: 4,
          onEvent: event => events.push(event),
        },
      );

      const outcomes = yield* Effect.promise(() =>
        Promise.allSettled([
          transport('http://localhost/api/mutation', { method: 'POST' }),
          transport('http://localhost/api/read'),
          transport('http://localhost/api/head', { method: 'HEAD' }),
          transport('http://localhost/api/unknown', { method: 'UNKNOWN' }),
        ]),
      );

      expect(outcomes).toEqual([
        {
          status: 'rejected',
          reason: expect.objectContaining({
            message: expect.stringContaining('batch-transport-error'),
          }),
        },
        {
          status: 'fulfilled',
          value: {
            source: 'fallback',
            url: 'http://localhost/api/read',
          },
        },
        {
          status: 'fulfilled',
          value: {
            source: 'fallback',
            url: 'http://localhost/api/head',
          },
        },
        {
          status: 'rejected',
          reason: expect.objectContaining({
            message: expect.stringContaining('batch-transport-error'),
          }),
        },
      ]);
      expect(mutationExecutions).toEqual(['/api/mutation']);
      expect(calls).toEqual([
        {
          method: 'POST',
          url: `http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`,
        },
        { method: 'GET', url: 'http://localhost/api/read' },
        { method: 'HEAD', url: 'http://localhost/api/head' },
      ]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'fallback',
          endpoint: `http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`,
          reason: 'batch-transport-error',
          size: 4,
        }),
      );
    }).pipe(Effect.runPromise));

  test.each(['POST'] as const)('bypasses batching for %s by default', method =>
    Effect.gen(function* () {
      const path = method.toLowerCase();
      const calls: Array<{ method: string; url: string }> = [];
      const transport = createDataBatchTransport({
        fetch: async (input, init) => {
          const call = {
            method: init?.method || 'GET',
            url: String(input),
          };
          calls.push(call);
          return jsonResponse(call);
        },
      });

      yield* Effect.promise(() =>
        expect(
          transport(`http://localhost/api/default-${path}`, { method }),
        ).resolves.toEqual({
          method,
          url: `http://localhost/api/default-${path}`,
        }),
      );
      expect(calls).toEqual([
        { method, url: `http://localhost/api/default-${path}` },
      ]);
    }).pipe(Effect.runPromise),
  );
});
