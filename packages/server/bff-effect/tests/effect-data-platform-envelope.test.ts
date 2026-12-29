import { ok } from 'node:assert/strict';
import {
  createRequestEnvelope,
  type DataBatchBody,
  type DataBatchResponsePayload,
  DEFAULT_DATA_ENVELOPE_HEADER,
  encodeRequestEnvelopeHeader,
} from '@modern-js/bff-effect/data-platform';
import {
  createHttpApiHandler,
  Effect,
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  Layer,
  Schema,
} from '@modern-js/bff-effect/effect';
import { isBatchResponsePayload } from '../src/data-platform/batch/response';

const batchJson = Schema.fromJsonString(Schema.Unknown);

const api = HttpApi.make('DataPlatformEnvelopeApi').add(
  HttpApiGroup.make('greetings')
    .add(
      HttpApiEndpoint.get('ping', '/ping', {
        success: Schema.Struct({ ok: Schema.Boolean }),
      }),
    )
    .add(
      HttpApiEndpoint.get('traceHeader', '/trace-header', {
        headers: { traceparent: Schema.String },
        success: Schema.Struct({ traceparent: Schema.String }),
      }),
    ),
);

const groupLayer = HttpApiBuilder.group(api, 'greetings', handlers =>
  handlers
    .handle('ping', () => Effect.succeed({ ok: true }))
    .handle('traceHeader', ({ headers }) =>
      Effect.succeed({ traceparent: headers.traceparent }),
    ),
);

const layer = HttpApiBuilder.layer(api).pipe(Layer.provide(groupLayer));

const createEnvelopeHeader = (input: {
  endpoint: 'ping' | 'traceHeader';
  routePath: '/ping' | '/trace-header';
  namespace?: string;
  origin?: string;
  traceContext?: {
    traceId: string;
    spanId: string;
    sampled: boolean;
  };
}) =>
  encodeRequestEnvelopeHeader(
    createRequestEnvelope({
      operation: {
        appNamespace: input.namespace ?? 'test-app',
        apiId: 'DataPlatformEnvelopeApi',
        group: 'greetings',
        endpoint: input.endpoint,
      },
      scope: {
        appNamespace: input.namespace ?? 'test-app',
        origin: input.origin ?? 'http://localhost',
      },
      requestInput: {
        method: 'GET',
        routePath: input.routePath,
      },
      requestMode: 'cache-first',
      ...(input.traceContext === undefined
        ? {}
        : { traceContext: input.traceContext }),
    }),
  );

const decodeBody = (body?: DataBatchBody) =>
  body === undefined ? '' : Buffer.from(body.data, 'base64').toString('utf8');

describe('Effect data-platform envelope integration', () => {
  test('dispatches a valid envelope and rejects namespace and origin mismatches', () =>
    Effect.gen(function* () {
      const handler = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createHttpApiHandler({
            api,
            layer,
            dataPlatform: {
              requireEnvelope: true,
              expectedNamespace: 'test-app',
            },
          }),
        ),
        server => Effect.promise(() => server.dispose()),
      );

      const validResponse = yield* Effect.promise(() =>
        handler.handler(
          new Request('http://127.0.0.1:3399/ping', {
            headers: {
              origin: 'http://allowed.test',
              [DEFAULT_DATA_ENVELOPE_HEADER]: createEnvelopeHeader({
                endpoint: 'ping',
                routePath: '/ping',
                origin: 'http://allowed.test',
              }),
            },
          }),
        ),
      );

      expect(validResponse.status).toBe(200);
      expect(yield* Effect.promise(() => validResponse.json())).toEqual({
        ok: true,
      });

      const namespaceResponse = yield* Effect.promise(() =>
        handler.handler(
          new Request('http://127.0.0.1:3399/ping', {
            headers: {
              origin: 'http://allowed.test',
              [DEFAULT_DATA_ENVELOPE_HEADER]: createEnvelopeHeader({
                endpoint: 'ping',
                routePath: '/ping',
                namespace: 'remote-app',
                origin: 'http://allowed.test',
              }),
            },
          }),
        ),
      );

      expect(namespaceResponse.status).toBe(400);
      expect(
        yield* Effect.promise(() => namespaceResponse.json()),
      ).toMatchObject({
        message: 'Invalid data envelope',
        errors: expect.arrayContaining([
          expect.stringContaining('Namespace mismatch'),
        ]),
      });

      const originResponse = yield* Effect.promise(() =>
        handler.handler(
          new Request('http://127.0.0.1:3399/ping', {
            headers: {
              origin: 'http://allowed.test',
              [DEFAULT_DATA_ENVELOPE_HEADER]: createEnvelopeHeader({
                endpoint: 'ping',
                routePath: '/ping',
                origin: 'http://forged.test',
              }),
            },
          }),
        ),
      );

      expect(originResponse.status).toBe(400);
      expect(yield* Effect.promise(() => originResponse.json())).toMatchObject({
        message: 'Invalid data envelope',
        errors: expect.arrayContaining([
          expect.stringContaining('Origin mismatch'),
        ]),
      });
    }).pipe(Effect.scoped, Effect.runPromise));

  test('validates each protocol-v2 batch envelope and propagates its trace context', () =>
    Effect.gen(function* () {
      const handler = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createHttpApiHandler({
            api,
            layer,
            dataPlatform: {
              requireEnvelope: true,
              expectedNamespace: 'test-app',
              batch: { enabled: true },
            },
          }),
        ),
        server => Effect.promise(() => server.dispose()),
      );

      const body = yield* Schema.encodeEffect(batchJson)({
        protocolVersion: 2,
        batchId: 'batch-envelope-validation',
        sentAt: 1_700_000_000_000,
        items: [
          {
            id: 'traced',
            path: '/trace-header',
            method: 'GET',
            headers: {
              [DEFAULT_DATA_ENVELOPE_HEADER]: createEnvelopeHeader({
                endpoint: 'traceHeader',
                routePath: '/trace-header',
                traceContext: {
                  traceId: '11111111111111111111111111111111',
                  spanId: '2222222222222222',
                  sampled: true,
                },
              }),
            },
          },
          {
            id: 'wrong-namespace',
            path: '/ping',
            method: 'GET',
            headers: {
              [DEFAULT_DATA_ENVELOPE_HEADER]: createEnvelopeHeader({
                endpoint: 'ping',
                routePath: '/ping',
                namespace: 'remote-app',
              }),
            },
          },
        ],
      });
      const response = yield* Effect.promise(() =>
        handler.handler(
          new Request('http://localhost/_data/batch', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
          }),
        ),
      );
      expect(response.status).toBe(200);
      const decoded: unknown = yield* Effect.promise(() => response.json());
      ok(isBatchResponsePayload(decoded));
      const payload: DataBatchResponsePayload = decoded;

      expect(payload.protocolVersion).toBe(2);
      expect(payload.items.map(item => [item.id, item.status])).toEqual([
        ['traced', 200],
        ['wrong-namespace', 400],
      ]);
      expect(
        yield* Schema.decodeEffect(batchJson)(
          decodeBody(payload.items[0]?.body),
        ),
      ).toEqual({
        traceparent: '00-11111111111111111111111111111111-2222222222222222-01',
      });
      expect(decodeBody(payload.items[1]?.body)).toContain(
        'Namespace mismatch',
      );
    }).pipe(Effect.scoped, Effect.runPromise));

  test('falls through to the HttpApi router when the batch gateway is disabled', () =>
    Effect.gen(function* () {
      const handler = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createHttpApiHandler({
            api,
            layer,
            dataPlatform: { batch: { enabled: false } },
          }),
        ),
        server => Effect.promise(() => server.dispose()),
      );

      const body = yield* Schema.encodeEffect(batchJson)({
        protocolVersion: 2,
        batchId: 'batch-disabled',
        sentAt: 1_700_000_000_000,
        items: [{ id: 'ping', path: '/ping', method: 'GET' }],
      });
      const response = yield* Effect.promise(() =>
        handler.handler(
          new Request('http://localhost/_data/batch', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
          }),
        ),
      );

      expect(response.status).toBe(404);
      expect(response.headers.get('x-modernjs-data-batch')).toBeNull();
    }).pipe(Effect.scoped, Effect.runPromise));
});
