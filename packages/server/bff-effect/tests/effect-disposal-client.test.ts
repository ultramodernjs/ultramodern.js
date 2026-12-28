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
  test('runs acquired finalizers once across concurrent and repeated disposal', async () => {
    const disposed = rs.fn();
    const middlewareLayer = Layer.mergeAll(
      RpcMiddleware.layerClient(DisposalProbe, ({ next, request }) =>
        next(request),
      ),
      Layer.effectDiscard(
        Effect.acquireRelease(Effect.void, () => Effect.sync(disposed)),
      ),
    );
    const client = await Effect.runPromise(
      makeEffectRpcClient(group, {
        url: 'https://example.com/rpc',
        middlewareLayer,
      }),
    );

    const firstDispose = client.dispose();
    const concurrentDispose = client.dispose();
    await Promise.all([firstDispose, concurrentDispose]);
    await client.dispose();

    expect(disposed).toHaveBeenCalledTimes(1);
  });

  test('preserves the construction error when client scope creation fails', async () => {
    const scopeError = new Error('scope creation failed');
    const failedSetup: Effect.Effect<
      RpcMiddleware.RpcMiddlewareClient<never, never, never>,
      Error
    > = Effect.fail(scopeError);
    const failingLayer = RpcMiddleware.layerClient(DisposalProbe, failedSetup);

    await expect(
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
