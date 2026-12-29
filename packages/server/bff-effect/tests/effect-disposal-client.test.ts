import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { Rpc, RpcGroup, RpcMiddleware } from 'effect/rpc';

import { makeEffectRpcClient } from '../src/effect-client';

class DisposalProbe extends RpcMiddleware.Service<DisposalProbe>()(
  'DisposalProbe',
  { requiredForClient: true },
) {}
const group = RpcGroup.make(Rpc.make('ping').middleware(DisposalProbe));

describe('Effect RPC client disposal', () => {
  test('runs acquired finalizers once across concurrent and repeated disposal', () => {
    const disposed = rs.fn();
    const middlewareLayer = Layer.mergeAll(
      RpcMiddleware.layerClient(DisposalProbe, ({ next, request }) =>
        next(request),
      ),
      Layer.effectDiscard(
        Effect.acquireRelease(Effect.void, () => Effect.sync(disposed)),
      ),
    );
    return Effect.gen(function* () {
      const client = yield* makeEffectRpcClient(group, {
        url: 'https://example.com/rpc',
        middlewareLayer,
      });
      expect(disposed).not.toHaveBeenCalled();
      yield* Effect.promise(() =>
        Promise.all([client.dispose(), client.dispose()]),
      );
      expect(disposed).toHaveBeenCalledTimes(1);
      yield* Effect.promise(() => client.dispose());
      expect(disposed).toHaveBeenCalledTimes(1);
    }).pipe(Effect.runPromise);
  });

  test('preserves the construction error when client scope creation fails', () => {
    const scopeError = new Error('scope creation failed');
    const failedSetup: Effect.Effect<
      RpcMiddleware.RpcMiddlewareClient<never, never, never>,
      Error
    > = Effect.fail(scopeError);
    const failingLayer = RpcMiddleware.layerClient(DisposalProbe, failedSetup);

    return expect(
      Effect.runPromise(
        makeEffectRpcClient(group, {
          url: 'https://example.com/rpc',
          middlewareLayer: failingLayer,
        }),
      ),
    ).rejects.toMatchObject({
      _tag: 'EffectRpcClientError',
      cause: scopeError,
    });
  });
});
