import { Effect } from 'effect';
import {
  type DataBatchRequestPayload,
  DEFAULT_DATA_BATCH_ENDPOINT,
} from '../src/data-platform';
import {
  BatchBucketRegistry,
  createBatchTransportQueue,
} from '../src/data-platform/batch/queue';

const createQueue = (
  onEvent?: () => void,
  bucketRegistry = new BatchBucketRegistry(),
) => ({
  bucketRegistry,
  request: createBatchTransportQueue({
    bucketRegistry,
    options: {
      flushIntervalMs: 100,
      maxBatchSize: 2,
      ...(onEvent === undefined ? {} : { onEvent }),
    },
    baseFetch: async (input, init) => {
      expect(String(input)).toBe(
        `http://localhost${DEFAULT_DATA_BATCH_ENDPOINT}`,
      );
      const payload = JSON.parse(String(init?.body)) as DataBatchRequestPayload;
      return Response.json({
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
    },
  }),
});

describe('Effect batch telemetry isolation', () => {
  afterEach(() => {
    rs.restoreAllMocks();
  });

  test('settles requests when the event callback throws', () =>
    Effect.gen(function* () {
      const callbackError = new Error('event callback failed');
      const onEvent = rs.fn(() => {
        throw callbackError;
      });
      const { bucketRegistry, request } = createQueue(onEvent);

      yield* Effect.promise(() =>
        expect(
          Promise.all([
            request('http://localhost/first'),
            request('http://localhost/second'),
          ]),
        ).resolves.toEqual([{ path: '/first' }, { path: '/second' }]),
      );
      expect(bucketRegistry.size).toBe(0);
      expect(onEvent).toHaveBeenCalled();
    }).pipe(Effect.runPromise));
});
