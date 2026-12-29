import * as Context from 'effect/Context';

import {
  createHttpApiHandler,
  defineEffectBff,
  Effect,
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  Layer,
  RpcGroup,
  Schema,
} from '../src/effect';
import { toEffectServiceContext } from '../src/effect/handler/types';

class RecommendationNotFound extends Schema.TaggedError<
  RecommendationNotFound,
  { readonly brand: unique symbol }
>()('RecommendationNotFound', {
  id: Schema.String,
}) {}

class RequestScopedValue extends Context.Service<
  RequestScopedValue,
  { value: string }
>()(
  '@modern-js/bff-effect/tests/effect-httpapi-schema-validation.test/RequestScopedValue',
) {}

const recommendationsApi = HttpApi.make('RecommendationsContractTestApi').add(
  HttpApiGroup.make('recommendations')
    .add(
      HttpApiEndpoint.get('list', '/recommendations', {
        query: {
          limit: Schema.optional(Schema.FiniteFromString),
        },
        success: Schema.Struct({
          items: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              title: Schema.String,
            }),
          ),
        }),
      }),
    )
    .add(
      HttpApiEndpoint.get('get', '/recommendations/:id', {
        params: {
          id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
        },
        success: Schema.Struct({
          id: Schema.NonEmptyString,
          title: Schema.String,
        }),
        error: RecommendationNotFound.check(
          Schema.makeFilter(error => error.id.length > 0),
        ).pipe(HttpApiSchema.status(404)),
      }),
    )
    .add(
      HttpApiEndpoint.post('create', '/recommendations', {
        payload: Schema.Struct({
          title: Schema.String,
        }),
        success: Schema.Struct({
          item: Schema.Struct({
            id: Schema.String,
            title: Schema.String,
          }),
        }),
      }),
    )
    .add(
      HttpApiEndpoint.post('reset', '/recommendations/reset', {
        success: Schema.Struct({
          ok: Schema.Boolean,
        }),
      }),
    ),
);

const createRecommendationsHandler = () => {
  const handledCalls: string[] = [];
  const items = [
    {
      id: 'starter-recommendations',
      title: 'Starter recommendations',
    },
  ];
  const groupLayer = HttpApiBuilder.group(
    recommendationsApi,
    'recommendations',
    handlers =>
      handlers
        .handle('list', ({ query }) => {
          handledCalls.push('list');
          return Effect.succeed({
            items:
              typeof query.limit === 'number'
                ? items.slice(0, query.limit)
                : items,
          });
        })
        .handle('get', ({ params }) => {
          handledCalls.push('get');
          if (params.id === 'invalid-success') {
            return Effect.succeed({
              id: '',
              title: 'Invalid success response',
            });
          }
          if (params.id === 'invalid-error') {
            return Effect.fail(new RecommendationNotFound({ id: '' }));
          }
          const item = items.find(item => item.id === params.id);
          return item !== undefined
            ? Effect.succeed(item)
            : Effect.fail(new RecommendationNotFound({ id: params.id }));
        })
        .handle('create', ({ payload }) => {
          handledCalls.push('create');
          return Effect.succeed({
            item: {
              id: `generated-${payload.title.toLowerCase()}`,
              title: payload.title,
            },
          });
        })
        .handle('reset', () => {
          handledCalls.push('reset');
          return Effect.succeed({ ok: true });
        }),
  );

  return {
    handledCalls,
    handler: createHttpApiHandler({
      api: recommendationsApi,
      layer: HttpApiBuilder.layer(recommendationsApi).pipe(
        Layer.provide(groupLayer),
      ),
    }),
  };
};

const recommendationsHandler = Effect.acquireRelease(
  Effect.sync(createRecommendationsHandler),
  ({ handler }) => Effect.promise(() => handler.dispose()),
);

const requestScopedApi = HttpApi.make('RequestScopedContextMuxTestApi').add(
  HttpApiGroup.make('context').add(
    HttpApiEndpoint.get('read', '/context', {
      success: Schema.Struct({
        value: Schema.String,
      }),
    }),
  ),
);

const createRequestScopedContextHandler = () => {
  const groupLayer = HttpApiBuilder.group(
    requestScopedApi,
    'context',
    handlers => handlers.handle('read', () => RequestScopedValue),
  );

  return createHttpApiHandler({
    api: requestScopedApi,
    layer: HttpApiBuilder.layer(requestScopedApi).pipe(
      Layer.provide(groupLayer),
    ),
    rpc: {
      group: RpcGroup.make(),
      layer: Layer.empty,
    },
  });
};

describe('Effect HttpApi schema and error handling', () => {
  test('applies the configured path limit before HttpApi validation', () => {
    const api = HttpApi.make('LongIds').add(
      HttpApiGroup.make('items').add(
        HttpApiEndpoint.get('read', '/items/:id', {
          params: { id: Schema.String.check(Schema.isMaxLength(120)) },
          success: Schema.String,
        }),
      ),
    );
    const group = HttpApiBuilder.group(api, 'items', handlers =>
      handlers.handle('read', ({ params }) => Effect.succeed(params.id)),
    );
    const runtime = defineEffectBff({
      api,
      layer: HttpApiBuilder.layer(api).pipe(Layer.provide(group)),
      routerConfig: { maxParamLength: 128 },
    });
    return Effect.gen(function* () {
      const { handler } = yield* Effect.acquireRelease(
        Effect.sync(() => runtime.createHandler()),
        server => Effect.promise(() => server.dispose()),
      );
      const read = (length: number) =>
        Effect.promise(() =>
          handler(new Request(`http://localhost/items/${'a'.repeat(length)}`)),
        );
      const valid = yield* read(120);
      expect(valid.status).toBe(200);
      expect(yield* Effect.promise(() => valid.json())).toBe('a'.repeat(120));
      expect((yield* read(121)).status).toBe(400);
      expect((yield* read(129)).status).toBe(404);
    }).pipe(Effect.scoped, Effect.runPromise);
  });

  test.each([
    {
      expectedBody: '',
      expectedCalls: [],
      expectedStatus: 400,
      name: 'rejects invalid params before dispatch',
      readBody: (response: Response) => response.text(),
      request: () => new Request('http://localhost/recommendations/INVALID'),
    },
    {
      expectedBody: '',
      expectedCalls: [],
      expectedStatus: 400,
      name: 'rejects invalid query values before dispatch',
      readBody: (response: Response) => response.text(),
      request: () =>
        new Request('http://localhost/recommendations?limit=invalid'),
    },
    {
      expectedBody: '',
      expectedCalls: [],
      expectedStatus: 400,
      name: 'rejects invalid payload values before dispatch',
      readBody: (response: Response) => response.text(),
      request: () =>
        new Request('http://localhost/recommendations', {
          body: JSON.stringify({ title: 123 }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }),
    },
    {
      expectedBody: {
        _tag: 'RecommendationNotFound',
        id: 'missing',
      },
      expectedCalls: ['get'],
      expectedStatus: 404,
      name: 'maps declared typed errors to their HttpApi status',
      readBody: (response: Response) => response.json(),
      request: () => new Request('http://localhost/recommendations/missing'),
    },
    {
      expectedBody: { message: 'Invalid JSON request body' },
      expectedCalls: [],
      expectedStatus: 400,
      name: 'maps malformed JSON to 400 before dispatch',
      readBody: (response: Response) => response.json(),
      request: () =>
        new Request('http://localhost/recommendations', {
          body: '{',
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }),
    },
    {
      expectedBody: { ok: true },
      expectedCalls: ['reset'],
      expectedStatus: 200,
      name: 'accepts an empty JSON-typed body for a bodyless endpoint',
      readBody: (response: Response) => response.json(),
      request: () =>
        new Request('http://localhost/recommendations/reset', {
          body: '',
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }),
    },
    {
      expectedBody: { ok: true },
      expectedCalls: ['reset'],
      expectedStatus: 200,
      name: 'accepts an absent JSON-typed body for a bodyless endpoint',
      readBody: (response: Response) => response.json(),
      request: () =>
        new Request('http://localhost/recommendations/reset', {
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }),
    },
  ])(
    '$name',
    ({ expectedBody, expectedCalls, expectedStatus, readBody, request }) =>
      Effect.gen(function* () {
        const { handledCalls, handler } = yield* recommendationsHandler;
        const response = yield* Effect.promise(() =>
          handler.handler(request()),
        );

        expect(response.status).toBe(expectedStatus);
        expect(yield* Effect.promise(() => readBody(response))).toEqual(
          expectedBody,
        );
        expect(handledCalls).toEqual(expectedCalls);
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  test.each([
    {
      expectedStatus: 500,
      name: 'success',
      request: () =>
        new Request('http://localhost/recommendations/invalid-success'),
    },
    {
      expectedStatus: 500,
      name: 'error',
      request: () =>
        new Request('http://localhost/recommendations/invalid-error'),
    },
  ])(
    'returns an opaque failure for invalid $name response schema encoding',
    ({ expectedStatus, request }) =>
      Effect.gen(function* () {
        const { handledCalls, handler } = yield* recommendationsHandler;
        const response = yield* Effect.promise(() =>
          handler.handler(request()),
        );

        expect(response.status).toBe(expectedStatus);
        expect(yield* Effect.promise(() => response.text())).toBe('');
        expect(handledCalls).toEqual(['get']);
      }).pipe(Effect.scoped, Effect.runPromise),
  );

  test('preserves Effect request context for HttpApi requests when RPC is enabled', () =>
    Effect.gen(function* () {
      const handler = yield* Effect.acquireRelease(
        Effect.sync(createRequestScopedContextHandler),
        server => Effect.promise(() => server.dispose()),
      );
      const requestContext = Context.make(RequestScopedValue, {
        value: 'from-request-context',
      });
      const response = yield* Effect.promise(() =>
        handler.handler(
          new Request('http://localhost/context'),
          toEffectServiceContext(requestContext),
        ),
      );

      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.json())).toEqual({
        value: 'from-request-context',
      });
    }).pipe(Effect.scoped, Effect.runPromise));
});
