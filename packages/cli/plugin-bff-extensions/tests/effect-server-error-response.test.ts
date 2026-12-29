import type { Context, ServerPluginAPI } from '@modern-js/server-core';
import { describe, expect, test } from '@rstest/core';
import { Effect, Schema } from 'effect';

import { createEffectServerRuntimeErrorResponse } from '../src/effect-server/error-response';

const createApi = (
  onError?: (error: Error, context: Context) => Response | void,
): ServerPluginAPI =>
  ({
    getServerConfig: () => ({ onError }),
  }) as unknown as ServerPluginAPI;

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

describe('Effect server failure responses', () => {
  test('keeps the safe failure envelope and drops private error fields', () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        createEffectServerRuntimeErrorResponse(
          createApi(),
          Object.assign(new Error('database-password'), {
            status: 503,
            code: 'SECRET_CODE',
            details: 'internal-details',
            retryAfter: '120',
          }),
          {} as Context,
        ),
      );

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('120');
      const serialized = yield* Effect.promise(() => response.text());
      expect(yield* decodeJson(serialized)).toEqual({
        success: false,
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Service Unavailable',
          status: 503,
        },
      });
      expect(serialized).not.toContain('database-password');
      expect(serialized).not.toContain('SECRET_CODE');
      expect(serialized).not.toContain('internal-details');
    }).pipe(Effect.runPromise));

  test('provides c.json to a configured onError handler', () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        createEffectServerRuntimeErrorResponse(
          createApi((_error, context) =>
            context.json(
              { handled: true },
              {
                status: 409,
                headers: { 'x-error-source': 'configured' },
              },
            ),
          ),
          new Error('hidden'),
          {} as Context,
        ),
      );

      expect(response.status).toBe(409);
      expect(response.headers.get('x-error-source')).toBe('configured');
      expect(
        yield* decodeJson(yield* Effect.promise(() => response.text())),
      ).toEqual({ handled: true });
    }).pipe(Effect.runPromise));

  test('falls back safely when configured onError throws', () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        createEffectServerRuntimeErrorResponse(
          createApi(() => {
            throw new Error('configuration-secret');
          }),
          new Error('request-secret'),
          {} as Context,
        ),
      );

      expect(response.status).toBe(500);
      const serialized = yield* Effect.promise(() => response.text());
      expect(yield* decodeJson(serialized)).toEqual({
        success: false,
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Internal Server Error',
          status: 500,
        },
      });
      expect(serialized).not.toContain('configuration-secret');
      expect(serialized).not.toContain('request-secret');
    }).pipe(Effect.runPromise));
});
