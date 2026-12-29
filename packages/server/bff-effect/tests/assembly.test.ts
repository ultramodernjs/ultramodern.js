import * as Effect from 'effect/Effect';
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from 'effect/http-api';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import {
  assembleEffectBffRuntime,
  type EffectBffRuntimeAssembly,
} from '../src/assembly';
import { defineEffectBff } from '../src/effect/handler/definition';

const group = HttpApiGroup.make('status').add(
  HttpApiEndpoint.get('read', '/status', {
    query: { fail: Schema.optional(Schema.String) },
    success: Schema.Struct({ ok: Schema.Boolean }),
    error: Schema.String.pipe(HttpApiSchema.status(409)),
  }),
);
const api = HttpApi.make('AssemblyApi').add(group);
const handlers = HttpApiBuilder.group(api, 'status', handlers =>
  handlers.handle('read', ({ query }) =>
    query.fail === 'true'
      ? Effect.fail('status conflict')
      : Effect.succeed({ ok: true }),
  ),
);
const assembly: EffectBffRuntimeAssembly<'AssemblyApi', typeof group, never> = {
  api,
  handlers,
};

describe('Effect BFF runtime assembly', () => {
  test.each([false, true])(
    'preserves native requests, errors, and handler options with transport=%s',
    withTransport => {
      const transport = withTransport ? Layer.empty : undefined;
      const runtime = assembleEffectBffRuntime(
        transport === undefined ? assembly : { ...assembly, transport },
      );
      const nativeApiLayer = HttpApiBuilder.layer(api).pipe(
        Layer.provide(handlers),
      );
      const native = defineEffectBff({
        api,
        layer:
          transport === undefined
            ? nativeApiLayer
            : nativeApiLayer.pipe(Layer.merge(transport)),
      });
      const options = { openapi: { path: '/schema.json' } };
      return Effect.gen(function* () {
        const assembledHandler = yield* Effect.acquireRelease(
          Effect.sync(() => runtime.createHandler(options)),
          handler => Effect.promise(() => handler.dispose()),
        );
        const nativeHandler = yield* Effect.acquireRelease(
          Effect.sync(() => native.createHandler(options)),
          handler => Effect.promise(() => handler.dispose()),
        );

        for (const [pathname, status] of [
          ['/status', 200],
          ['/status?fail=true', 409],
          ['/missing', 404],
          ['/schema.json', 200],
          ['/openapi.json', 404],
        ] as const) {
          const response = yield* Effect.promise(() =>
            assembledHandler.handler(
              new Request(`http://localhost${pathname}`),
            ),
          );
          const reference = yield* Effect.promise(() =>
            nativeHandler.handler(new Request(`http://localhost${pathname}`)),
          );
          expect(response.status).toBe(status);
          expect(response.status).toBe(reference.status);
          expect(response.headers.get('content-type')).toBe(
            reference.headers.get('content-type'),
          );
          expect(yield* Effect.promise(() => response.text())).toBe(
            yield* Effect.promise(() => reference.text()),
          );
        }
      }).pipe(Effect.scoped, Effect.runPromise);
    },
  );

  test('forwards validation options through the canonical factory', () => {
    const runtime = assembleEffectBffRuntime(assembly);
    const denial = new Response('denied by policy', { status: 403 });
    return Effect.gen(function* () {
      const validated = yield* Effect.acquireRelease(
        Effect.sync(() =>
          runtime.createHandler({ validateRequest: () => denial }),
        ),
        handler => Effect.promise(() => handler.dispose()),
      );
      const strict = yield* Effect.acquireRelease(
        Effect.sync(() =>
          runtime.createHandler({ dataPlatform: { requireEnvelope: true } }),
        ),
        handler => Effect.promise(() => handler.dispose()),
      );

      expect(
        yield* Effect.promise(() =>
          validated.handler(new Request('http://localhost/status')),
        ),
      ).toBe(denial);
      const response = yield* Effect.promise(() =>
        strict.handler(new Request('http://localhost/status')),
      );
      expect(response.status).toBe(400);
      expect(yield* Effect.promise(() => response.json())).toEqual(
        expect.objectContaining({
          message: expect.stringContaining(
            'Missing required data envelope header',
          ),
        }),
      );
    }).pipe(Effect.scoped, Effect.runPromise);
  });

  test('acquires the supplied transport lazily and releases it once', () => {
    const lifecycle: string[] = [];
    const transport = Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.sync(() => lifecycle.push('acquire')),
        () => Effect.sync(() => lifecycle.push('release')),
      ),
    );
    const runtime = assembleEffectBffRuntime({ ...assembly, transport });
    expect(lifecycle).toEqual([]);
    return Effect.gen(function* () {
      const handler = yield* Effect.scoped(
        Effect.gen(function* () {
          const acquired = yield* Effect.acquireRelease(
            Effect.sync(() => runtime.createHandler()),
            handler => Effect.promise(() => handler.dispose()),
          );
          for (let index = 0; index < 2; index++) {
            const response = yield* Effect.promise(() =>
              acquired.handler(new Request('http://localhost/status')),
            );
            expect(response.status).toBe(200);
            expect(yield* Effect.promise(() => response.json())).toEqual({
              ok: true,
            });
            expect(lifecycle).toEqual(['acquire']);
          }
          return acquired;
        }),
      );
      expect(lifecycle).toEqual(['acquire', 'release']);
      yield* Effect.promise(() => handler.dispose());
      expect(lifecycle).toEqual(['acquire', 'release']);
    }).pipe(Effect.runPromise);
  });
});
