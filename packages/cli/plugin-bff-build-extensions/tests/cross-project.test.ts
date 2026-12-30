import path from 'node:path';
import type { AppTools } from '@modern-js/app-tools';
import type { CLIPluginAPI } from '@modern-js/plugin';
import type { UltramodernBffUserConfig } from '@modern-js/server-runtime-extensions/server-config';
import { Effect } from 'effect';
import {
  type CrossProjectBffDescriptor,
  createCrossProjectBffPlugin,
} from '../src/cross-project';

const descriptor: CrossProjectBffDescriptor = {
  native: {
    packageName: '@fixture/producer',
    prefix: '/producer',
    relativeDistPath: 'output',
    relativeApiPath: 'api',
    relativeLambdaPath: 'api/lambda',
  },
  runtimeFramework: 'effect',
  relativeEffectEntry: 'api/effect/index.js',
  requestId: 'producer-request',
  operationContracts: {
    'GET:/producer/ping': {
      schemaHash: 'generated',
      operationVersion: 3,
      requestId: 'producer-request',
      method: 'GET',
      routePath: '/producer/ping',
      operationId: 'ping',
      handlerName: 'ping',
    },
  },
};

async function run(
  config: { bff?: UltramodernBffUserConfig } = {},
  resolved: { bff?: UltramodernBffUserConfig } = {},
) {
  let callback: (config: typeof resolved) => Promise<unknown>;
  const context: Partial<ReturnType<CLIPluginAPI<AppTools>['getAppContext']>> =
    {
      appDirectory: path.resolve('consumer'),
    };
  const plugin = createCrossProjectBffPlugin(descriptor);
  await plugin.setup!({
    getAppContext: () => context,
    getConfig: () => config,
    updateAppContext: (update: Record<string, unknown>) =>
      Object.assign(context, update),
    modifyResolvedConfig: (fn: typeof callback) => {
      callback = fn;
    },
  } as never);
  await callback!(resolved);
  return { context, resolved, plugin };
}

test('retains native prefix rejection and producer runtime mismatch rejection', () =>
  Effect.gen(function* () {
    yield* Effect.promise(() =>
      expect(run({ bff: { prefix: '/other' } })).rejects.toThrow(
        'Invalid bff.prefix',
      ),
    );
    yield* Effect.promise(() =>
      expect(run({ bff: { runtimeFramework: 'hono' } })).rejects.toThrow(
        'Runtime framework mismatch',
      ),
    );
  }).pipe(Effect.runPromise));

test('initializes consumers without BFF config and composes the native path factory', () =>
  Effect.gen(function* () {
    const { context } = yield* Effect.promise(() => run());
    expect(context.apiDirectory).toBe(
      path.resolve('consumer/node_modules/@fixture/producer/output/api/effect'),
    );
    expect(context.lambdaDirectory).toBe(
      path.resolve('consumer/node_modules/@fixture/producer/output/api/lambda'),
    );
    expect(context.bffRuntimeFramework).toBe('effect');
  }).pipe(Effect.runPromise));

test('retains user policy overrides and merges generated operation contracts last', () =>
  Effect.gen(function* () {
    const { resolved } = yield* Effect.promise(() =>
      run(
        {
          bff: {
            prefix: ['/producer'],
            runtimeFramework: 'effect',
            requestId: 'configured',
          },
        },
        {
          bff: {
            requestId: 'resolved',
            crossProjectPolicy: {
              requireEnvelope: false,
              requireOperationVersion: false,
              expectedOperationContracts: {
                'GET:/producer/ping': { schemaHash: 'stale' },
                'POST:/custom': { schemaHash: 'custom' },
              },
            },
          },
        },
      ),
    );
    expect(resolved.bff?.requestId).toBe('resolved');
    expect(resolved.bff?.crossProjectPolicy?.requireEnvelope).toBe(false);
    expect(resolved.bff?.crossProjectPolicy?.requireOperationVersion).toBe(
      false,
    );
    expect(
      resolved.bff?.crossProjectPolicy?.expectedOperationContracts,
    ).toEqual({
      ...descriptor.operationContracts,
      'POST:/custom': { schemaHash: 'custom' },
    });
  }).pipe(Effect.runPromise));
