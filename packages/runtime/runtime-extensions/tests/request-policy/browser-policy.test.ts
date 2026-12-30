import {
  configure,
  createRequest,
} from '@modern-js/runtime-extensions/request-policy/client';
import { Effect } from 'effect';

describe('configure', () => {
  const path = '/api';
  const method = 'GET';
  const response = {
    code: 200,
    data: {
      message: 'hello Modernjs',
    },
  };

  test('should allow explicit cross-origin policy and attach envelope header', async () => {
    const producer = 'producer-browser-policy';
    const producerUrl = 'https://producer.internal';
    const previousEnv = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';

    try {
      const customRequest = rs.fn(
        (_requestPath: RequestInfo | URL, _init?: RequestInit) =>
          Promise.resolve(new Response(JSON.stringify(response))),
      );

      configure({
        request: customRequest,
        requestId: producer,
        operationContract: {
          enabled: false,
        },
        setDomain: () => producerUrl,
        allowCrossOriginEnvelope: true,
      });

      const request = createRequest(
        path,
        method,
        8080,
        undefined,
        undefined,
        producer,
      );
      const res = await request();
      expect(customRequest.mock.calls[0]?.[0]).toBe(`${producerUrl}${path}`);

      const headers = new Headers(customRequest.mock.calls[0]?.[1]?.headers);
      const raw = headers.get('x-modernjs-bff-envelope');
      if (raw === null) throw new Error('Missing envelope');
      const envelope = JSON.parse(raw);
      expect(envelope.requestId).toBe(producer);
      expect(envelope.target).toBe('browser');
      expect(res instanceof Response).toBe(true);
      await expect(res.json()).resolves.toEqual(response);
    } finally {
      process.env['NODE_ENV'] = previousEnv;
    }
  });

  test('should not require process to exist in browser runtime', () =>
    Effect.gen(function* () {
      const previousProcess = globalThis.process;
      const customRequest = rs.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              code: 200,
              data: {
                message: 'ok',
              },
            }),
          ),
        ),
      );

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          Object.defineProperty(globalThis, 'process', {
            configurable: true,
            value: previousProcess,
          });
        }),
      );

      Object.defineProperty(globalThis, 'process', {
        configurable: true,
        value: undefined,
      });
      configure({
        request: customRequest,
      });

      const request = createRequest({
        path,
        method,
        port: 8080,
      });
      const response = yield* Effect.promise(() => request());
      const data = yield* Effect.promise(() => response.json());

      expect(data).toStrictEqual({
        code: 200,
        data: {
          message: 'ok',
        },
      });
    }).pipe(Effect.scoped, Effect.runPromise));
});
