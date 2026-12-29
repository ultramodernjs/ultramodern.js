import { ok } from 'node:assert/strict';
import {
  collectEffectEndpoints,
  createEffectEndpointContractHash,
  createHttpApiHandler,
  defineEffectBff,
  type EffectApiModule,
  resolveEffectBffModuleHandler,
  toOperationContractSources,
} from '@modern-js/bff-effect/effect';
import { resolveCrossProjectPolicy } from '@modern-js/server-runtime-extensions/bff-policy/node';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
} from 'effect/http-api';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import { checkCrossProjectPolicyForRequest } from '../src/cross-project-policy/evaluation';

const REQUEST_ID = 'crm.producer-app';
const PREFIX = '/api';

const pingApi = HttpApi.make('PolicyTestApi').add(
  HttpApiGroup.make('greetings').add(
    HttpApiEndpoint.get('ping', '/ping', {
      success: Schema.Struct({
        ok: Schema.Boolean,
      }),
    }),
  ),
);

const pingLayer = HttpApiBuilder.layer(pingApi).pipe(
  Layer.provide(
    HttpApiBuilder.group(pingApi, 'greetings', handlers =>
      handlers.handle('ping', () => Effect.succeed({ ok: true })),
    ),
  ),
);

const reflect: Parameters<typeof collectEffectEndpoints>[0] = (
  apiValue,
  handlers,
) =>
  HttpApi.reflect(apiValue as Parameters<typeof HttpApi.reflect>[0], {
    onGroup: handlers.onGroup ?? (() => {}),
    onEndpoint: handlers.onEndpoint,
  });

const collectEndpoints = () => collectEffectEndpoints(reflect, pingApi, PREFIX);

const resolvePolicy = (
  extraPolicy: Record<string, unknown> = {},
): NonNullable<ReturnType<typeof resolveCrossProjectPolicy>> =>
  resolveCrossProjectPolicy({
    crossProjectPolicy: { enabled: true, ...extraPolicy },
    handlers: toOperationContractSources(collectEndpoints()),
    requestId: REQUEST_ID,
    isCrossProjectServer: true,
  })!;

const createPolicyHandler = (extraPolicy: Record<string, unknown> = {}) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const policy = resolvePolicy(extraPolicy);
      return createHttpApiHandler({
        api: pingApi,
        layer: pingLayer,
        validateRequest: request =>
          checkCrossProjectPolicyForRequest(request, policy),
      });
    }),
    handler => Effect.promise(() => handler.dispose()),
  );

const json = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeEffect(json);

const validPolicyHeaders = Effect.gen(function* () {
  const endpoint = collectEndpoints()[0]!;
  const schemaHash = createEffectEndpointContractHash(endpoint, REQUEST_ID);
  return {
    'x-modernjs-bff-envelope': yield* encodeJson({ requestId: REQUEST_ID }),
    'x-operation-id': `${REQUEST_ID}:GET:${endpoint.routePath}`,
    'x-modernjs-bff-operation-context': yield* encodeJson({
      requestId: REQUEST_ID,
      operationId: `${REQUEST_ID}:GET:${endpoint.routePath}`,
      method: 'GET',
      routePath: endpoint.routePath,
      schemaHash,
      operationVersion: 1,
    }),
  };
});

describe('effect lane cross-project policy enforcement', () => {
  test('denies requests without the cross-project envelope', () =>
    Effect.gen(function* () {
      const handler = yield* createPolicyHandler();
      const response = yield* Effect.promise(() =>
        handler.handler(new Request('http://localhost/ping')),
      );
      expect(response.status).toBe(403);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        code: 'BFF_CROSS_PROJECT_POLICY_DENIED',
        reason: 'missing_envelope',
      });
    }).pipe(Effect.scoped, Effect.runPromise));

  test('allows requests carrying a valid envelope and operation contract', () =>
    Effect.gen(function* () {
      const handler = yield* createPolicyHandler();
      const responseHeaders = yield* validPolicyHeaders;
      const response = yield* Effect.promise(() =>
        handler.handler(
          new Request('http://localhost/ping', {
            headers: responseHeaders,
          }),
        ),
      );
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.json())).toEqual({
        ok: true,
      });
    }).pipe(Effect.scoped, Effect.runPromise));

  test('denies a valid client contract when it does not match the observed request method', () =>
    Effect.gen(function* () {
      const response = checkCrossProjectPolicyForRequest(
        new Request('http://localhost/ping', {
          method: 'POST',
          headers: yield* validPolicyHeaders,
        }),
        resolvePolicy(),
      );

      expect(response).toBeInstanceOf(Response);
      ok(response);
      expect(response.status).toBe(403);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        reason: 'operation_context_mismatch',
      });
    }).pipe(Effect.scoped, Effect.runPromise));

  test('denies stale schema hashes (contract mismatch)', () =>
    Effect.gen(function* () {
      const handler = yield* createPolicyHandler();
      const headers = yield* validPolicyHeaders;
      const details = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
      )(headers['x-modernjs-bff-operation-context']);
      headers['x-modernjs-bff-operation-context'] = yield* encodeJson({
        ...details,
        schemaHash: 'deadbeef',
      });

      const response = yield* Effect.promise(() =>
        handler.handler(new Request('http://localhost/ping', { headers })),
      );
      expect(response.status).toBe(403);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        reason: 'operation_schema_hash_mismatch',
      });
    }).pipe(Effect.scoped, Effect.runPromise));

  test('denies requests when no operation contracts were reflected', () =>
    Effect.gen(function* () {
      const policy = resolveCrossProjectPolicy({
        crossProjectPolicy: { enabled: true },
        handlers: [],
        requestId: REQUEST_ID,
        isCrossProjectServer: true,
      })!;

      const response = checkCrossProjectPolicyForRequest(
        new Request('http://localhost/ping', {
          headers: yield* validPolicyHeaders,
        }),
        policy,
      );

      expect(response).toBeInstanceOf(Response);
      ok(response);
      expect(response.status).toBe(403);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        code: 'BFF_CROSS_PROJECT_POLICY_DENIED',
        reason: 'operation_context_mismatch',
      });
    }).pipe(Effect.scoped, Effect.runPromise));

  test('denies spoofed namespaces when bound to a verified identity', () =>
    Effect.gen(function* () {
      const handler = yield* createPolicyHandler({
        allowedNamespaces: ['crm'],
        verifyProducerIdentity: (headers: Record<string, unknown>) =>
          typeof headers['x-verified-producer'] === 'string'
            ? headers['x-verified-producer']
            : undefined,
      });
      // Client-asserted envelope claims "crm" but the verified channel says
      // "billing": the client-controlled header must not win.
      const spoofedHeaders = yield* validPolicyHeaders;
      const spoofed = yield* Effect.promise(() =>
        handler.handler(
          new Request('http://localhost/ping', {
            headers: {
              ...spoofedHeaders,
              'x-verified-producer': 'billing',
            },
          }),
        ),
      );
      expect(spoofed.status).toBe(403);
      expect(yield* Effect.promise(() => spoofed.json())).toMatchObject({
        reason: 'producer_identity_mismatch',
      });

      const verifiedHeaders = yield* validPolicyHeaders;
      const verified = yield* Effect.promise(() =>
        handler.handler(
          new Request('http://localhost/ping', {
            headers: {
              ...verifiedHeaders,
              'x-verified-producer': 'crm',
            },
          }),
        ),
      );
      expect(verified.status).toBe(200);
    }).pipe(Effect.scoped, Effect.runPromise));

  test('batched items cannot bypass the policy seam', () =>
    Effect.gen(function* () {
      const handler = yield* createPolicyHandler();
      const batchPayload = {
        protocolVersion: 2,
        batchId: 'batch-policy-test',
        sentAt: yield* Clock.currentTimeMillis,
        items: [
          {
            id: 'no-headers',
            path: '/ping',
            method: 'GET',
          },
          {
            id: 'with-headers',
            path: '/ping',
            method: 'GET',
            headers: yield* validPolicyHeaders,
          },
        ],
      };

      const body = yield* encodeJson(batchPayload);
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
      const payload = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          items: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              status: Schema.Number,
              body: Schema.optional(
                Schema.Struct({
                  encoding: Schema.Literal('base64'),
                  data: Schema.String,
                }),
              ),
            }),
          ),
        }),
      )(yield* Effect.promise(() => response.json()));
      expect(payload.items).toHaveLength(2);

      const unauthenticated = payload.items.find(
        item => item.id === 'no-headers',
      );
      expect(unauthenticated?.status).toBe(403);
      ok(unauthenticated?.body);
      expect(
        yield* Schema.decodeEffect(json)(atob(unauthenticated.body.data)),
      ).toMatchObject({
        reason: 'missing_envelope',
      });

      const authenticated = payload.items.find(
        item => item.id === 'with-headers',
      );
      expect(authenticated?.status).toBe(200);
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('custom createHandler factory policy enforcement', () => {
  test('defineEffectBff policy binds the observed operation before interceptors', () =>
    Effect.gen(function* () {
      const policy = resolvePolicy();
      let interceptedRequests = 0;
      const runtime = defineEffectBff({
        api: pingApi,
        layer: pingLayer,
        interceptRequest: ({ request, next }) => {
          interceptedRequests += 1;
          return new URL(request.url).pathname === '/legacy'
            ? Response.json({ source: 'interceptor' })
            : next();
        },
      });
      const loaded = yield* Effect.acquireRelease(
        Effect.promise(() =>
          resolveEffectBffModuleHandler(runtime as unknown as EffectApiModule, {
            validateRequest: request =>
              checkCrossProjectPolicyForRequest(request, policy),
          }),
        ),
        server =>
          server?.dispose !== undefined
            ? Effect.promise(server.dispose.bind(server))
            : Effect.void,
      );
      expect(loaded).not.toBeNull();
      ok(loaded);
      const headers = yield* validPolicyHeaders;
      const malformed = {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: '{',
      };
      const denials: Array<[Request, string]> = [
        [new Request('http://localhost/legacy'), 'missing_envelope'],
        [
          new Request('http://localhost/legacy', { headers }),
          'operation_context_mismatch',
        ],
        [
          new Request('http://localhost/legacy', malformed),
          'operation_context_mismatch',
        ],
        [
          new Request('http://localhost/ping', malformed),
          'operation_context_mismatch',
        ],
      ];
      for (const [request, reason] of denials) {
        const result = loaded.handler(request);
        const denied =
          result instanceof Response
            ? result
            : yield* Effect.promise(() => result);
        expect(denied.status).toBe(403);
        expect(yield* Effect.promise(() => denied.json())).toMatchObject({
          reason,
        });
        expect(interceptedRequests).toBe(0);
      }
      const result = loaded.handler(
        new Request('http://localhost/ping', { headers }),
      );
      const delegated =
        result instanceof Response
          ? result
          : yield* Effect.promise(() => result);
      expect(delegated.status).toBe(200);
      expect(yield* Effect.promise(() => delegated.json())).toEqual({
        ok: true,
      });
      expect(interceptedRequests).toBe(1);
    }).pipe(Effect.scoped, Effect.runPromise));
});
