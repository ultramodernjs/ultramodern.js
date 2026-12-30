import { Hono } from '@modern-js/server-core';
import {
  buildOperationContractMap,
  resolveCrossProjectPolicy,
} from '@modern-js/server-runtime-extensions/bff-policy/node';
import { Effect } from 'effect';

import { createHonoCrossProjectPolicyMiddleware } from '../src/hono/cross-project-policy';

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
});
if (policy === undefined) throw new Error('Expected a cross-project policy');

const operation = (key: string) => {
  const contract = contracts[key];
  if (contract === undefined) throw new Error(`Missing operation: ${key}`);
  return contract;
};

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

const createContext = (method: string, headers: Record<string, string>) => ({
  req: { method, header: () => headers },
});

describe('exact-route Hono cross-project policy', () => {
  it('rejects valid credentials for a different registered route', () =>
    Effect.gen(function* () {
      const orderContract = operation('POST:/api/orders');
      const middleware = createHonoCrossProjectPolicyMiddleware(
        policy,
        '/api/customer',
      );
      const next = rstest
        .fn<() => Promise<undefined>>()
        .mockResolvedValue(undefined);

      const result = yield* Effect.promise(() =>
        middleware(createContext('GET', createHeaders(orderContract)), next),
      );

      expect(result).toBeInstanceOf(Response);
      if (result === undefined) throw new Error('Missing policy rejection');
      expect(result.status).toBe(403);
      yield* Effect.promise(() =>
        expect(result.json()).resolves.toMatchObject({
          reason: 'operation_context_mismatch',
        }),
      );
      expect(next).not.toHaveBeenCalled();
    }).pipe(Effect.runPromise));

  it.each([true, false])(
    'returns the downstream Response unchanged when policy is enabled=%s',
    enabled =>
      Effect.gen(function* () {
        const customerContract = operation('GET:/api/customer');
        const downstream = new Response('customer');
        const middleware = createHonoCrossProjectPolicyMiddleware(
          { ...policy, enabled },
          '/api/customer',
        );

        const result = yield* Effect.promise(() =>
          middleware(
            createContext('GET', createHeaders(customerContract)),
            async () => downstream,
          ),
        );

        expect(result).toBe(downstream);
      }).pipe(Effect.runPromise),
  );

  it('preserves the standard void next contract', () =>
    Effect.gen(function* () {
      const customerContract = operation('GET:/api/customer');
      const next = rstest
        .fn<() => Promise<undefined>>()
        .mockResolvedValue(undefined);
      const middleware = createHonoCrossProjectPolicyMiddleware(
        policy,
        '/api/customer',
      );
      yield* Effect.promise(() =>
        expect(
          middleware(
            createContext('GET', createHeaders(customerContract)),
            next,
          ),
        ).resolves.toBeUndefined(),
      );
      expect(next).toHaveBeenCalledTimes(1);
    }).pipe(Effect.runPromise));

  it.each([
    ['absent', undefined],
    ['disabled', false],
    ['enabled', true],
  ] as const)(
    'preserves the native Hono empty-handler response with policy %s',
    async (_label, enabled) => {
      const app = new Hono();
      if (enabled !== undefined) {
        app.get(
          '/api/customer',
          createHonoCrossProjectPolicyMiddleware(
            { ...policy, enabled },
            '/api/customer',
          ),
        );
      }
      app.get('/api/customer', () => Promise.resolve());
      const response = await app.request('/api/customer', {
        headers:
          enabled === true ? createHeaders(operation('GET:/api/customer')) : {},
      });
      const control = new Hono();
      if (enabled !== undefined) {
        control.get('/api/customer', async (_context, next) => {
          await next();
        });
      }
      control.get('/api/customer', () => Promise.resolve());
      const expected = await control.request('/api/customer');
      expect(response).toBeInstanceOf(Response);
      expect(response.status).toBe(expected.status);
      await expect(response.text()).resolves.toBe(await expected.text());
    },
  );
});
