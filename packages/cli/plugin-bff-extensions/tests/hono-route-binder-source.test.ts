import type { Context, MiddlewareHandler } from '@modern-js/server-core';
import {
  buildOperationContractMap,
  resolveCrossProjectPolicy,
} from '@modern-js/server-runtime-extensions/bff-policy/node';
import { Effect } from 'effect';

import { bindHonoRouteHandlers } from '../src/hono';

const REQUEST_ID = 'crm.producer-a';
const handlers = [
  { name: 'getCustomer', routePath: '/api/customer', httpMethod: 'GET' },
  { name: 'createOrder', routePath: '/api/orders', httpMethod: 'POST' },
];
const contracts = buildOperationContractMap({
  handlers,
  requestId: REQUEST_ID,
});
const policy = resolveCrossProjectPolicy({
  crossProjectPolicy: { enabled: true },
  handlers,
  requestId: REQUEST_ID,
  isCrossProjectServer: true,
})!;

const createHeaders = (
  contract: ReturnType<typeof buildOperationContractMap>[string],
): Record<string, string> => ({
  'x-modernjs-bff-envelope': JSON.stringify({ requestId: REQUEST_ID }),
  'x-operation-id': contract.operationId,
  'x-modernjs-bff-operation-context': JSON.stringify({
    requestId: REQUEST_ID,
    operationId: contract.operationId,
    method: contract.method,
    routePath: contract.routePath,
    schemaHash: contract.schemaHash,
    operationVersion: contract.operationVersion,
  }),
});

const createContext = (method: string, headers: Record<string, string>) =>
  ({ req: { method, header: () => headers } }) as never;

const asHandlers = (
  value: MiddlewareHandler | MiddlewareHandler[],
): MiddlewareHandler[] => (Array.isArray(value) ? value : [value]);

describe('Hono route handler binding', () => {
  it('preserves the exact downstream Response on an allowed policy', () =>
    Effect.gen(function* () {
      const customerContract = contracts['GET:/api/customer']!;
      const downstream = new Response('downstream');
      const handler = rstest.fn<MiddlewareHandler>();
      const bound = asHandlers(
        bindHonoRouteHandlers({
          handler,
          policy,
          routePath: '/api/customer',
        }),
      );

      const result = yield* Effect.promise(() =>
        bound[0]!(
          createContext('GET', createHeaders(customerContract)),
          (async () => downstream) as never,
        ),
      );

      expect(result).toBe(downstream);
      expect(handler).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it('preserves an onError Response and wraps only the first route handler', () => {
    const expected = new Response('configured', { status: 418 });
    const second = rstest.fn<MiddlewareHandler>();
    const context = createContext('GET', {});
    const next = rstest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const routeError = new Error('route failed');
    const handler = rstest
      .fn<MiddlewareHandler>()
      .mockRejectedValue(routeError);
    const onError = rstest
      .fn<(error: Error, context: Context) => Promise<Response>>()
      .mockResolvedValueOnce(expected);
    const bound = asHandlers(
      bindHonoRouteHandlers({
        handler: [handler, second],
        routePath: '/api/customer',
        onError,
      }),
    );

    expect(bound).toHaveLength(2);
    expect(bound[1]).toBe(second);
    return expect(bound[0]!(context, next))
      .resolves.toBe(expected)
      .then(() => {
        expect(second).not.toHaveBeenCalled();
        expect(handler).toHaveBeenCalledTimes(1);
        expect(handler.mock.calls[0]![0]).toBe(context);
        expect(handler.mock.calls[0]![1]).toBe(next);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError.mock.calls[0]![0]).toBe(routeError);
        expect(onError.mock.calls[0]![1]).toBe(context);
      });
  });

  it('returns a safe failure when onError throws', () =>
    Effect.gen(function* () {
      const context = createContext('GET', {});
      const next = rstest
        .fn<() => Promise<void>>()
        .mockResolvedValue(undefined);
      const routeError = new Error('private route detail');
      const handler = rstest
        .fn<MiddlewareHandler>()
        .mockRejectedValue(routeError);
      const onError = rstest
        .fn<(error: Error, context: Context) => Promise<Response>>()
        .mockRejectedValue(new Error('configured handler failed'));
      const reportError = rstest.fn();
      const bound = asHandlers(
        bindHonoRouteHandlers({
          handler,
          routePath: '/api/customer',
          onError,
          reportError,
        }),
      );

      const response = (yield* Effect.promise(() =>
        bound[0]!(context, next),
      )) as Response;
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler.mock.calls[0]![0]).toBe(context);
      expect(handler.mock.calls[0]![1]).toBe(next);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]![0]).toBe(routeError);
      expect(onError.mock.calls[0]![1]).toBe(context);
      expect(response.status).toBe(500);
      yield* Effect.promise(() =>
        expect(response.text()).resolves.not.toContain('private route detail'),
      );
      expect(reportError).toHaveBeenCalledTimes(1);
      expect(reportError).toHaveBeenCalledWith(
        expect.stringContaining('configured handler failed'),
      );
    }).pipe(Effect.runPromise));
});
