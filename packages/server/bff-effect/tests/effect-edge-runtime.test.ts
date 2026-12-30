import {
  createEffectBffEdgeHandler,
  defineEffectBff,
  dispatchEffectBffRequest,
  Effect,
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  Layer,
  Rpc,
  RpcGroup,
  Schema,
  useEffectContext,
} from '../src/effect/edge';

describe('effect edge runtime', () => {
  test('dispatches direct Web Request/Response handlers with prefix-stripped context', () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        dispatchEffectBffRequest(
          (request, context) => {
            if (context === undefined || !('operationContext' in context)) {
              throw new Error('Expected a web request context');
            }
            return Response.json({
              requestPath: new URL(request.url).pathname,
              contextPath: context.path,
              routePath: context.operationContext.routePath,
              mountedPath: context.operationContext.attributes?.['mountedPath'],
              env: context.env['RUNTIME'],
            });
          },
          new Request('http://localhost/api/ping'),
          {
            prefix: '/api',
            env: {
              RUNTIME: 'cloudflare',
            },
          },
        ),
      );

      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.json())).toEqual({
        requestPath: '/ping',
        contextPath: '/api/ping',
        routePath: '/ping',
        mountedPath: '/api/ping',
        env: 'cloudflare',
      });
    }).pipe(Effect.runPromise));

  test('dispatches one-argument handlers with Effect context env', () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        dispatchEffectBffRequest(
          request => {
            const context = useEffectContext();

            return Response.json({
              requestPath: new URL(request.url).pathname,
              contextPath: context.path,
              routePath: context.operationContext.routePath,
              env: context.env['RUNTIME'],
            });
          },
          new Request('http://localhost/api/context'),
          {
            prefix: '/api',
            env: {
              RUNTIME: 'cloudflare',
            },
          },
        ),
      );

      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.json())).toEqual({
        requestPath: '/context',
        contextPath: '/api/context',
        routePath: '/context',
        env: 'cloudflare',
      });
    }).pipe(Effect.runPromise));

  test('returns handler-thrown Response instances without wrapping them as runtime errors', () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        dispatchEffectBffRequest(
          () => {
            throw new Response('missing from handler', {
              status: 404,
              headers: {
                'x-effect-edge': 'thrown-response',
              },
            });
          },
          new Request('http://localhost/api/missing'),
          {
            prefix: '/api',
          },
        ),
      );

      expect(response.status).toBe(404);
      expect(response.headers.get('x-effect-edge')).toBe('thrown-response');
      expect(yield* Effect.promise(() => response.text())).toBe(
        'missing from handler',
      );
    }).pipe(Effect.runPromise));

  test('wraps handler-thrown Error instances as JSON runtime errors', () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        dispatchEffectBffRequest(
          () => {
            throw new Error('edge handler failed');
          },
          new Request('http://localhost/api/failure'),
          {
            prefix: '/api',
          },
        ),
      );

      expect(response.status).toBe(500);
      expect(response.headers.get('content-type')).toContain(
        'application/json',
      );
      expect(yield* Effect.promise(() => response.json())).toEqual({
        success: false,
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Internal Server Error',
          status: 500,
        },
      });
    }).pipe(Effect.runPromise));

  test('wraps maintenance errors with Retry-After when no onError response is returned', () =>
    Effect.gen(function* () {
      const maintenance = Object.assign(new Error('maintenance detail'), {
        status: 503,
        retryAfter: '180',
      });
      const onErrorCalls: unknown[] = [];

      const response = yield* Effect.promise(() =>
        dispatchEffectBffRequest(
          () => {
            throw maintenance;
          },
          new Request('http://localhost/api/maintenance'),
          {
            prefix: '/api',
            onError: error => {
              onErrorCalls.push(error);
              return undefined as unknown as Response;
            },
          },
        ),
      );

      expect(onErrorCalls).toEqual([maintenance]);
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('180');
      expect(yield* Effect.promise(() => response.json())).toEqual({
        success: false,
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Service Unavailable',
          status: 503,
        },
      });
    }).pipe(Effect.runPromise));

  test('does not dispatch to the Effect handler when request path misses the configured prefix', () =>
    Effect.gen(function* () {
      let handled = false;
      const response = yield* Effect.promise(() =>
        dispatchEffectBffRequest(
          () => {
            handled = true;
            return new Response('unexpected');
          },
          new Request('http://localhost/assets/logo.png'),
          {
            prefix: '/api',
          },
        ),
      );

      expect(handled).toBe(false);
      expect(response.status).toBe(404);
      expect(yield* Effect.promise(() => response.text())).toBe('');
    }).pipe(Effect.runPromise));

  test('rejects unbranded edge createHandler exports', () =>
    Effect.gen(function* () {
      const warnings: string[] = [];

      yield* Effect.promise(() =>
        expect(
          createEffectBffEdgeHandler({
            module: {
              createHandler: () => ({
                handler: () => new Response('legacy'),
                dispose: () => Promise.resolve(),
              }),
            },
            onWarning: message => warnings.push(message),
          }),
        ).rejects.toThrow(/Invalid Effect edge module/u),
      );
      expect(
        warnings.some(message => message.includes('strictEffectApproach')),
      ).toBe(true);
    }).pipe(Effect.runPromise));

  test('rejects factories spoofing the former global validator brand', () => {
    const createHandler = () => ({
      handler: () => new Response('forged'),
      dispose: () => Promise.resolve(),
    });
    Object.defineProperty(
      createHandler,
      Symbol.for('modernjs.effect.validatorAware'),
      { value: true },
    );

    return expect(
      createEffectBffEdgeHandler({ module: { createHandler } }),
    ).rejects.toThrow(/Invalid Effect edge module/u);
  });

  test('rejects an unbranded RPC factory instead of rebuilding it with a different Effect runtime', () =>
    Effect.gen(function* () {
      const group = RpcGroup.make(Rpc.make('list', { success: Schema.String }));
      const layer = group.toLayer({ list: () => Effect.succeed('ok') });
      const runtime = defineEffectBff({
        api: HttpApi.make('UnbrandedRpcTransport'),
        layer: Layer.empty,
        rpc: {
          group,
          layer,
          path: '/rpc',
        },
      });
      const warnings: string[] = [];
      yield* Effect.promise(() =>
        expect(
          createEffectBffEdgeHandler({
            module: {
              default: {
                ...runtime,
                createHandler: () => ({
                  handler: () => Response.json({ result: 'unvalidated' }),
                  dispose: () => Promise.resolve(),
                }),
              },
            },
            onWarning: message => warnings.push(message),
          }),
        ).rejects.toThrow(/Invalid Effect edge module/u),
      );
      expect(warnings).toEqual([
        expect.stringContaining('Rejected unbranded RPC runtime'),
      ]);
    }).pipe(Effect.runPromise));

  test('serves OpenAPI, method/not-found, and data-platform validation from api/layer fallback', () =>
    Effect.gen(function* () {
      const api = HttpApi.make('EdgeEffectApi').add(
        HttpApiGroup.make('greetings').add(
          HttpApiEndpoint.get('ping', '/ping', {
            success: Schema.Struct({
              ok: Schema.Boolean,
            }),
          }),
        ),
      );
      const groupLayer = HttpApiBuilder.group(api, 'greetings', handlers =>
        handlers.handle('ping', () =>
          Effect.succeed({
            ok: true,
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const edge = yield* Effect.acquireRelease(
          Effect.promise(() =>
            createEffectBffEdgeHandler({
              module: {
                api,
                layer: HttpApiBuilder.layer(api).pipe(
                  Layer.provide(groupLayer),
                ),
              },
              prefix: '/api',
              openapi: {
                path: '/openapi.json',
              },
            }),
          ),
          handler => Effect.promise(() => handler.dispose()),
        );

        const openApiResponse = yield* Effect.promise(() =>
          edge.handler(new Request('http://localhost/api/openapi.json')),
        );
        expect(openApiResponse.status).toBe(200);
        expect(yield* Effect.promise(() => openApiResponse.json())).toEqual(
          expect.objectContaining({
            openapi: expect.any(String),
            info: expect.any(Object),
            paths: expect.objectContaining({
              '/ping': expect.any(Object),
            }),
          }),
        );

        const postResponse = yield* Effect.promise(() =>
          edge.handler(
            new Request('http://localhost/api/ping', {
              method: 'POST',
            }),
          ),
        );
        expect(postResponse.status).toBe(404);

        const missingResponse = yield* Effect.promise(() =>
          edge.handler(new Request('http://localhost/api/missing')),
        );
        expect(missingResponse.status).toBe(404);
      }).pipe(Effect.scoped);

      yield* Effect.gen(function* () {
        const disabledOpenApiEdge = yield* Effect.acquireRelease(
          Effect.promise(() =>
            createEffectBffEdgeHandler({
              module: {
                api,
                layer: HttpApiBuilder.layer(api).pipe(
                  Layer.provide(groupLayer),
                ),
              },
              prefix: '/api',
              openapi: false,
            }),
          ),
          handler => Effect.promise(() => handler.dispose()),
        );

        const disabledResponse = yield* Effect.promise(() =>
          disabledOpenApiEdge.handler(
            new Request('http://localhost/api/openapi.json'),
          ),
        );
        expect(disabledResponse.status).toBe(404);
      }).pipe(Effect.scoped);

      yield* Effect.gen(function* () {
        const strictEdge = yield* Effect.acquireRelease(
          Effect.promise(() =>
            createEffectBffEdgeHandler({
              module: {
                api,
                layer: HttpApiBuilder.layer(api).pipe(
                  Layer.provide(groupLayer),
                ),
              },
              prefix: '/api',
              dataPlatform: {
                requireEnvelope: true,
              },
            }),
          ),
          handler => Effect.promise(() => handler.dispose()),
        );

        const missingEnvelopeResponse = yield* Effect.promise(() =>
          strictEdge.handler(new Request('http://localhost/api/ping')),
        );
        expect(missingEnvelopeResponse.status).toBe(400);
        expect(
          yield* Effect.promise(() => missingEnvelopeResponse.json()),
        ).toEqual(
          expect.objectContaining({
            message: expect.stringContaining(
              'Missing required data envelope header',
            ),
          }),
        );
      }).pipe(Effect.scoped);
    }).pipe(Effect.runPromise));

  test('isolates Effect context between interleaved edge requests', () =>
    Effect.gen(function* () {
      const {
        promise: firstEntered,
        resolve: markFirstEntered,
      }: { promise: Promise<void>; resolve: () => void } =
        Promise.withResolvers<void>();
      const {
        promise: secondEntered,
        resolve: markSecondEntered,
      }: { promise: Promise<void>; resolve: () => void } =
        Promise.withResolvers<void>();
      const {
        promise: firstFinished,
        resolve: markFirstFinished,
      }: { promise: Promise<void>; resolve: () => void } =
        Promise.withResolvers<void>();

      const firstResponsePromise = dispatchEffectBffRequest(
        async () => {
          const before = useEffectContext().path;
          markFirstEntered();
          await secondEntered;
          return Response.json({ before, after: useEffectContext().path });
        },
        new Request('http://localhost/api/first'),
        { prefix: '/api' },
      );

      yield* Effect.promise(() => firstEntered);
      const secondResponsePromise = dispatchEffectBffRequest(
        async () => {
          const before = useEffectContext().path;
          markSecondEntered();
          await firstFinished;
          return Response.json({ before, after: useEffectContext().path });
        },
        new Request('http://localhost/api/second'),
        { prefix: '/api' },
      );

      const firstResponse = yield* Effect.promise(() => firstResponsePromise);
      markFirstFinished();
      const secondResponse = yield* Effect.promise(() => secondResponsePromise);

      expect(firstResponse.status).toBe(200);
      yield* Effect.promise(() =>
        expect(firstResponse.json()).resolves.toEqual({
          before: '/api/first',
          after: '/api/first',
        }),
      );
      expect(secondResponse.status).toBe(200);
      yield* Effect.promise(() =>
        expect(secondResponse.json()).resolves.toEqual({
          before: '/api/second',
          after: '/api/second',
        }),
      );
    }).pipe(Effect.runPromise));
});
