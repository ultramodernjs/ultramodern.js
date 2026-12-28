import { DeferredData } from '@modern-js/runtime-utils/browser';
import { UNSAFE_ErrorResponseImpl as ErrorResponseImpl } from '@modern-js/runtime-utils/router';
import type { ServerLoaderBundle } from '@modern-js/server-core';
import { createWebRequest, sendResponse } from '@modern-js/server-core/node';
import type { ServerRoute } from '@modern-js/types';
import type { IncomingMessage, ServerResponse } from 'http';
import path from 'path';
import request from 'supertest';
import { handleRequest } from '../src/runtime';
import {
  errorResponseToJson,
  serializeError,
  serializeErrors,
} from '../src/runtime/errors';
import { createDeferredReadableStream } from '../src/runtime/response';

describe.sequential('handleRequest', () => {
  const serverLoaders = path.join(
    __dirname,
    './fixtures',
    'server',
    'bundles',
    'three-server-loaders/index.js',
  );
  function createHandler(serverRoutes: ServerRoute[]) {
    return async (req: IncomingMessage, res: ServerResponse) => {
      const { routes }: Pick<ServerLoaderBundle, 'routes'> = await import(
        serverLoaders
      );
      const request = createWebRequest(req, res);
      const response: unknown = await handleRequest({
        request,
        context: {
          monitors: {
            push() {},
            error() {},
            warn() {},
            info() {},
            debug() {},
            trace() {},
            timing() {},
            counter() {},
          },
        },
        serverRoutes,
        routes,
      });
      if (!res.headersSent && response != null) {
        if (!(response instanceof Response))
          throw new TypeError('Expected a loader response');
        await sendResponse(response, res);
      }
    };
  }

  test('should return 403 when routeId not match url', async () => {
    const handler = createHandler([
      {
        urlPath: '/three',
        entryName: 'three',
        entryPath: 'html/three/index.html',
        isSPA: true,
        isSSR: true,
      },
    ]);
    const res = await request(handler).get(
      '/three?__loader=user/profile/layout',
    );

    expect(res.status).toBe(403);
  });

  test('falls through to the next handler when the loader query is absent', async () => {
    const handler = createHandler([
      {
        urlPath: '/three',
        entryName: 'three',
        entryPath: 'html/three/index.html',
        isSPA: true,
        isSSR: true,
      },
    ]);

    const realHandler = async (req: IncomingMessage, res: ServerResponse) => {
      await handler(req, res);
      if (!res.headersSent) {
        res.writeHead(404).end('fallback');
      }
    };

    const res = await request(realHandler).get('/three/user/profile');
    expect(res.status).toBe(404);
    expect(res.text).toBe('fallback');
  });

  test('support return data directly', async () => {
    const handler = createHandler([
      {
        urlPath: '/three',
        entryName: 'three',
        entryPath: 'html/three/index.html',
        isSPA: true,
        isSSR: true,
      },
    ]);

    const res = await request(handler).get(
      '/three/user/profile?__loader=user/profile/layout',
    );
    expect(res.status).toBe(200);
    expect(
      res.headers['content-type']?.includes('application/json'),
    ).toBeTruthy();
    expect(res.body.message).toBe('loader0');
  });

  test('support return response directly', async () => {
    const handler = createHandler([
      {
        urlPath: '/three',
        entryName: 'three',
        entryPath: 'html/three/index.html',
        isSPA: true,
        isSSR: true,
      },
    ]);

    const res = await request(handler).get('/three/user?__loader=user/layout');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']?.includes('text/plain')).toBeTruthy();
    expect(res.text).toBe('loader1');
  });

  test('support params', async () => {
    const id = '123';
    const handler = createHandler([
      {
        urlPath: '/three',
        entryName: 'three',
        entryPath: 'html/three/index.html',
        isSPA: true,
        isSSR: true,
      },
    ]);
    const res = await request(handler).get(
      `/three/user/${id}?__loader=user/[id]/layout`,
    );

    expect(res.status).toBe(200);
    expect(
      res.headers['content-type']?.includes('application/json'),
    ).toBeTruthy();
    expect(res.text).toBe(JSON.stringify(id));
  });

  test('support error', async () => {
    const handler = createHandler([
      {
        urlPath: '/three',
        entryName: 'three',
        entryPath: 'html/three/index.html',
        isSPA: true,
        isSSR: true,
      },
    ]);

    const res = await request(handler).get(
      '/three/user/profile/name?__loader=user.profile.name/layout',
    );
    expect(res.status).toBe(500);
    expect(
      res.headers['content-type']?.includes('application/json'),
    ).toBeTruthy();
    expect(res.body.message).toBe('throw error by loader4');
  });

  afterEach(() => {
    rstest.unstubAllEnvs();
  });

  test('redacts production loader and route error serialization', async () => {
    rstest.stubEnv('NODE_ENV', 'production');
    const secretError = new Error('loader secret');
    secretError.stack = 'loader stack';
    const routeError = new ErrorResponseImpl(
      500,
      'secret status text',
      'route secret',
      true,
    );

    const serializedError = serializeError(secretError);
    const serializedErrors = serializeErrors({
      root: secretError,
      route: routeError,
    });
    const response = errorResponseToJson(routeError);
    const responseBody = await response.json();

    expect(serializedError).toEqual({
      message: 'Unexpected Server Error',
      stack: undefined,
    });
    expect(serializedErrors?.['root']).toMatchObject({
      message: 'Unexpected Server Error',
      stack: undefined,
      __type: 'Error',
    });
    expect(serializedErrors?.['route']).toEqual({
      status: 500,
      statusText: 'Internal Server Error',
      data: 'Unexpected Server Error',
      __type: 'RouteErrorResponse',
    });
    expect(response.status).toBe(500);
    expect(response.statusText).toBe('Internal Server Error');
    expect(responseBody).toEqual({
      message: 'Unexpected Server Error',
    });
    expect(JSON.stringify(serializedErrors)).not.toContain('loader secret');
    expect(JSON.stringify(serializedErrors)).not.toContain('route secret');
    expect(JSON.stringify(serializedErrors)).not.toContain(
      'secret status text',
    );
  });

  test('redacts production deferred error chunks', async () => {
    rstest.stubEnv('NODE_ENV', 'production');
    const deferredData = new DeferredData({
      delayed: Promise.reject(new Error('deferred secret')),
    });
    const body = await new Response(
      createDeferredReadableStream(deferredData, new AbortController().signal),
    ).text();

    expect(body).toContain('Unexpected Server Error');
    expect(body).not.toContain('deferred secret');
  });
});
