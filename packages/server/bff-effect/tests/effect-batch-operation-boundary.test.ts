import { ok } from 'node:assert/strict';
import { once } from 'node:events';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Logger from 'effect/Logger';
import * as Schema from 'effect/Schema';
import { isBatchResponsePayload } from '../src/data-platform/batch/response';
import {
  BatchItemTimeoutError,
  promiseWithTimeout,
} from '../src/effect/handler/batch';
import { createDataPlatformBatchRequestHandler } from '../src/effect/handler/batch-handler';

describe('Effect batch operation boundary', () => {
  test('preserves the timeout instance passed to cancellation and rejection', () =>
    Effect.gen(function* () {
      const cancellations: BatchItemTimeoutError[] = [];
      const { promise: pending, reject } = Promise.withResolvers<never>();
      const failure = yield* Effect.flip(
        Effect.tryPromise({
          try: () =>
            promiseWithTimeout(pending, 1, error => {
              cancellations.push(error);
            }),
          catch: error => {
            ok(error instanceof BatchItemTimeoutError);
            return error;
          },
        }),
      );
      expect(failure).toBe(cancellations[0]);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.name).toBe('Error');
      expect(failure.message).toBe('Batch item timeout after 1ms');

      reject(new Error('late item failure'));
      yield* Effect.callback<void>(resume => {
        setImmediate(() => resume(Effect.void));
      });
      expect(cancellations).toHaveLength(1);
      expect(cancellations[0]).toBe(failure);
    }).pipe(Effect.runPromise));

  test('isolates mixed item failures without leaking diagnostics or changing order', () =>
    Effect.gen(function* () {
      const loggedErrors: unknown[] = [];
      const loggerSpy = yield* Effect.acquireRelease(
        Effect.sync(() => rs.spyOn(Logger.defaultLogger, 'log')),
        spy => Effect.sync(() => spy.mockRestore()),
      );
      loggerSpy.mockImplementation(({ message, logLevel }) => {
        expect(logLevel).toBe('Error');
        loggedErrors.push(message);
      });
      const abortedIds: string[] = [];
      const thrownSecret = 'postgres://admin:secret@example.test/private';
      const querySecret = 'bearer-token-that-must-not-be-logged';
      const {
        promise: slowGate,
        resolve: releaseSlow,
      }: { promise: Promise<void>; resolve: () => void } =
        Promise.withResolvers<void>();
      const handler = createDataPlatformBatchRequestHandler({
        dataPlatform: {
          batch: { requestTimeoutMs: 15, maxConcurrency: 4 },
        },
        handleItem: async request => {
          const id = new URL(request.url).pathname.slice(1);
          if (id === 'slow') {
            await slowGate;
            return new Response('slow', { status: 202 });
          }
          if (id === 'timeout') {
            if (!request.signal.aborted) {
              await once(request.signal, 'abort');
            }
            abortedIds.push(id);
            throw request.signal.reason;
          }
          if (id === 'throw') {
            throw new Error(thrownSecret);
          }
          if (id === 'ok') {
            releaseSlow();
            return new Response('ok');
          }
          throw new Error(`Unexpected dispatch: ${id}`);
        },
      });

      const encodeJson = Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      );
      const sentAt = yield* Clock.currentTimeMillis;
      const body = yield* encodeJson({
        protocolVersion: 2,
        batchId: 'boundary-batch',
        sentAt,
        items: [
          { id: 'slow-id', path: '/slow', method: 'GET' },
          {
            id: 'timeout-id',
            path: `/timeout?token=${encodeURIComponent(querySecret)}`,
            method: 'GET',
          },
          {
            id: 'throw-id',
            path: `/throw?token=${encodeURIComponent(querySecret)}`,
            method: 'GET',
          },
          { id: 'ok-id', path: '/ok', method: 'GET' },
          {
            id: 'invalid-header-id',
            path: '/never-dispatched',
            method: 'GET',
            headers: { 'invalid header': 'value' },
          },
        ],
      });
      const response = yield* Effect.promise(() =>
        handler.handle(
          new Request('http://localhost/_data/batch', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
          }),
        ),
      );
      expect(response.status).toBe(200);
      const payload: unknown = yield* Effect.promise(() => response.json());
      ok(isBatchResponsePayload(payload));

      expect(response.headers.get('x-modernjs-data-batch')).toBe('2');
      expect(payload.protocolVersion).toBe(2);
      expect(payload.items.map(item => item.id)).toEqual([
        'slow-id',
        'timeout-id',
        'throw-id',
        'ok-id',
        'invalid-header-id',
      ]);
      expect(payload.items.map(item => item.status)).toEqual([
        202, 504, 500, 200, 400,
      ]);
      expect(abortedIds).toEqual(['timeout']);

      expect(loggedErrors.flat()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: 'bff.batch.item.failure',
            itemId: 'throw-id',
            path: '/throw',
          }),
          expect.objectContaining({
            event: 'bff.batch.item.timeout',
            itemId: 'timeout-id',
            path: '/timeout',
          }),
        ]),
      );
      const serializedDiagnostics = yield* encodeJson(loggedErrors);
      expect(serializedDiagnostics).not.toContain(thrownSecret);
      expect(serializedDiagnostics).not.toContain(querySecret);
    }).pipe(Effect.scoped, Effect.runPromise));
});
