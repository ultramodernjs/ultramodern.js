import * as Effect from 'effect/Effect';

import { createEffectBffEdgeDispatcher } from '../src/effect/edge-dispatcher';
import { registerValidatorAwareHandlerFactory } from '../src/effect/entry-shape';
import type { EffectBffHandlerFactory } from '../src/effect/module';

describe('Effect edge dispatcher disposal', () => {
  test('retires immediately and drains a blocked dispatch before teardown', () => {
    const {
      promise: started,
      resolve: markStarted,
    }: { promise: Promise<void>; resolve: () => void } =
      Promise.withResolvers<void>();
    const {
      promise: blockedRequest,
      resolve: releaseRequest,
    }: { promise: Promise<void>; resolve: () => void } =
      Promise.withResolvers<void>();
    const events: string[] = [];
    const disposeRuntime = rs.fn(async () => {
      events.push('dispose');
    });
    const createHandler =
      registerValidatorAwareHandlerFactory<EffectBffHandlerFactory>(() => ({
        handler: async () => {
          events.push('dispatch:start');
          markStarted();
          await blockedRequest;
          events.push('dispatch:end');
          return Response.json({ ok: true });
        },
        dispose: disposeRuntime,
      }));
    return Effect.gen(function* () {
      const dispatcher = yield* Effect.promise(() =>
        createEffectBffEdgeDispatcher({ module: { createHandler } }),
      );

      const { responsePromise, firstDispose } = yield* Effect.gen(function* () {
        const responsePromise = dispatcher.dispatch(
          new Request('https://example.com/api/blocked'),
        );
        yield* Effect.promise(() => started);

        const firstDispose = dispatcher.dispose();
        const concurrentDispose = dispatcher.dispose();
        expect(concurrentDispose).toBe(firstDispose);
        expect(disposeRuntime).not.toHaveBeenCalled();
        yield* Effect.promise(() =>
          expect(
            dispatcher.dispatch(new Request('https://example.com/api/retired')),
          ).rejects.toThrow(
            'Edge dispatcher is disposing or has been disposed',
          ),
        );
        return { responsePromise, firstDispose };
      }).pipe(Effect.ensuring(Effect.sync(releaseRequest)));

      yield* Effect.promise(() =>
        expect(responsePromise).resolves.toBeInstanceOf(Response),
      );
      yield* Effect.promise(() => firstDispose);

      expect(events).toEqual(['dispatch:start', 'dispatch:end', 'dispose']);
      expect(disposeRuntime).toHaveBeenCalledTimes(1);
      expect(dispatcher.dispose()).toBe(firstDispose);
    }).pipe(Effect.runPromise);
  });

  test('shares cleanup rejection and remains retired', () => {
    const cleanupError = new Error('scope close failed');
    const disposeRuntime = rs.fn().mockRejectedValue(cleanupError);
    const createHandler =
      registerValidatorAwareHandlerFactory<EffectBffHandlerFactory>(() => ({
        handler: () => Response.json({ ok: true }),
        dispose: disposeRuntime,
      }));
    return Effect.gen(function* () {
      const dispatcher = yield* Effect.promise(() =>
        createEffectBffEdgeDispatcher({ module: { createHandler } }),
      );

      const firstDispose = dispatcher.dispose();
      const concurrentDispose = dispatcher.dispose();

      expect(concurrentDispose).toBe(firstDispose);
      yield* Effect.promise(() =>
        Promise.all([
          expect(firstDispose).rejects.toBe(cleanupError),
          expect(concurrentDispose).rejects.toBe(cleanupError),
        ]),
      );
      expect(disposeRuntime).toHaveBeenCalledTimes(1);
      expect(dispatcher.dispose()).toBe(firstDispose);
      yield* Effect.promise(() =>
        expect(
          dispatcher.dispatch(new Request('https://example.com/api/retired')),
        ).rejects.toThrow('Edge dispatcher is disposing or has been disposed'),
      );
    }).pipe(Effect.runPromise);
  });
});
