import { once } from 'node:events';
import { describe, expect, it, rstest } from '@rstest/core';
import { Effect } from 'effect';
import { createDataClient, readDataResponse } from '../../src/data/client';
import { parsePublicData, serializePublicData } from '../../src/data/codec';
import {
  createDataResponse,
  dataMetadataToDocumentPolicy,
  deferData,
  handleDataRequest,
  invokeRouteData,
  mergeDataResponseIntoResponse,
  mergeDataResponseMetadata,
  mergeHeaderFields,
  normalizeDataResult,
  publicDataError,
} from '../../src/data/server';
import {
  DATA_STREAM_CONTENT_TYPE,
  type DataOutcome,
  type PublicDataOutcome,
  type SelectedDataRoute,
} from '../../src/data/types';
import type { RendererIdentity } from '../../src/identity';

const identity: RendererIdentity = {
  renderer: 'solid',
  appId: 'app',
  entryName: 'main',
  protocolVersion: 1,
  buildId: 'build-a',
};
const expected = {
  identity,
  routeId: 'products',
  operation: 'loader' as const,
};
const input = () => ({
  request: new Request('https://example.test/products'),
  routeId: 'products',
  params: { id: 'a/b' },
  context: { secret: 'server-only' },
});
const success = (outcome: PublicDataOutcome): unknown => {
  if (outcome.kind !== 'success')
    throw new Error(`Expected success, got ${outcome.kind}`);
  return outcome.value;
};

describe('renderer-neutral HTTP data outcomes', () => {
  it('preserves repeated cookies, status and cache intent outside the public projection', () =>
    Effect.gen(function* () {
      const headers = new Headers({
        'cache-control': 'private',
        'x-secret': 'server-only',
      });
      headers.append('set-cookie', 'session=a; HttpOnly');
      headers.append('set-cookie', 'csrf=b; Secure');
      const outcome = yield* Effect.promise(() =>
        normalizeDataResult(
          Response.json({ created: true }, { status: 201, headers }),
        ),
      );
      expect(outcome.response.status).toBe(201);
      expect(outcome.response.cachePolicy).toBe('private');
      expect(
        outcome.response.headers.filter(([name]) => name === 'set-cookie'),
      ).toEqual([
        ['set-cookie', 'session=a; HttpOnly'],
        ['set-cookie', 'csrf=b; Secure'],
      ]);
      const response = createDataResponse(outcome, identity, expected);
      expect(response.status).toBe(201);
      expect(response.headers.getSetCookie()).toEqual([
        'session=a; HttpOnly',
        'csrf=b; Secure',
      ]);
      const text = yield* Effect.promise(() => response.clone().text());
      expect(text).not.toContain('server-only');
      expect(text).not.toContain('session=a');
      const actual2 = yield* Effect.promise(() =>
        readDataResponse(response, expected),
      );
      expect(actual2).toEqual({
        kind: 'success',
        value: { created: true },
        status: 201,
      });
    }).pipe(Effect.runPromise));

  it('preserves returned and thrown redirect and not-found outcomes without a renderer', () =>
    Effect.gen(function* () {
      for (const thrown of [false, true]) {
        const redirect = yield* Effect.promise(() =>
          normalizeDataResult(
            new Response(null, {
              status: 303,
              headers: { location: '/next', 'set-cookie': 'saved=yes' },
            }),
            { thrown },
          ),
        );
        const response = createDataResponse(redirect, identity, expected);
        expect(response.status).toBe(200);
        expect(response.headers.get('location')).toBeNull();
        expect(response.headers.get('x-modernjs-redirect')).toBe('/next');
        const actual2 = yield* Effect.promise(() =>
          readDataResponse(response, expected),
        );
        expect(actual2).toEqual({
          kind: 'redirect',
          location: '/next',
          status: 303,
        });
        const missing = yield* Effect.promise(() =>
          normalizeDataResult(new Response('not found', { status: 404 }), {
            thrown,
          }),
        );
        const actual3 = yield* Effect.promise(() =>
          readDataResponse(
            createDataResponse(missing, identity, expected),
            expected,
          ),
        );
        expect(actual3).toEqual({
          kind: 'not-found',
          value: 'not found',
          thrown,
          status: 404,
        });
      }
    }).pipe(Effect.runPromise));

  it('keeps non-2xx action data while redacting internal failures in production', () =>
    Effect.gen(function* () {
      const validation = yield* Effect.promise(() =>
        normalizeDataResult(
          Response.json({ field: 'required' }, { status: 422 }),
        ),
      );
      expect(validation).toMatchObject({
        kind: 'error',
        data: { field: 'required' },
        thrown: false,
        response: { status: 422 },
      });
      const serverError = yield* Effect.promise(() =>
        normalizeDataResult(
          Response.json({ secret: 'database password' }, { status: 500 }),
          { production: true },
        ),
      );
      const text = yield* Effect.promise(() =>
        createDataResponse(serverError, identity, expected).text(),
      );
      expect(text).not.toContain('database password');
      const error = yield* Effect.promise(() =>
        invokeRouteData(() => {
          throw new Error('secret stack');
        }, input()),
      );
      expect(error).toMatchObject({
        kind: 'error',
        error: { name: 'Error', message: 'Unexpected Server Error' },
        response: { status: 500, cachePolicy: 'no-store' },
      });
      const development = yield* Effect.promise(() =>
        invokeRouteData(
          () => {
            throw new Error('developer detail');
          },
          input(),
          { production: false },
        ),
      );
      expect(development).toMatchObject({
        kind: 'error',
        error: { message: 'developer detail' },
      });
    }).pipe(Effect.runPromise));

  it('projects thrown error fields without evaluating own or inherited accessors', () =>
    Effect.gen(function* () {
      for (const inherited of [false, true]) {
        for (const field of ['name', 'message', 'stack']) {
          let reads = 0;
          const error = new Error('developer detail');
          const owner = inherited ? Object.create(Error.prototype) : error;
          if (inherited) {
            Reflect.deleteProperty(error, field);
            Object.setPrototypeOf(error, owner);
          }
          Object.defineProperty(owner, field, {
            configurable: true,
            get() {
              reads++;
              throw new Error('The error accessor must never execute');
            },
          });
          const outcome = yield* Effect.promise(() =>
            invokeRouteData(
              () => {
                throw error;
              },
              input(),
              {
                production: false,
              },
            ),
          );
          expect(outcome).toMatchObject({
            kind: 'error',
            response: { status: 500 },
          });
          yield* Effect.promise(() =>
            readDataResponse(
              createDataResponse(outcome, identity, expected),
              expected,
            ),
          );
          expect(reads).toBe(0);
        }
      }
    }).pipe(Effect.runPromise));

  it('keeps DOMException diagnostics in development without running application getters', () => {
    expect(
      publicDataError(new DOMException('bad input', 'DataError'), false),
    ).toMatchObject({ name: 'DataError', message: 'bad input' });
    let reads = 0;
    class Custom extends DOMException {
      override get message() {
        reads++;
        return 'application getter';
      }
    }
    expect(publicDataError(new Custom('hidden'), false).message).toBe(
      'Unexpected Server Error',
    );
    expect(reads).toBe(0);
  });

  it('keeps safe development error data strings and never reads a lazy stack', () => {
    const error = new TypeError('developer detail');
    expect(publicDataError(error, false)).toMatchObject({
      name: 'TypeError',
      message: 'developer detail',
    });
    Object.defineProperty(error, 'stack', { value: 'explicit safe stack' });
    expect(publicDataError(error, false).stack).toBe('explicit safe stack');
    expect(publicDataError(error, true)).toEqual({
      name: 'Error',
      message: 'Unexpected Server Error',
    });
  });

  it.each([204, 205, 304])(
    'preserves HTTP %s through a body-bearing protocol envelope',
    status =>
      Effect.gen(function* () {
        const outcome = yield* Effect.promise(() =>
          normalizeDataResult(new Response(null, { status })),
        );
        const response = createDataResponse(outcome, identity, expected);
        expect(response.status).toBe(200);
        const actual2 = yield* Effect.promise(() =>
          readDataResponse(response, expected),
        );
        expect(actual2).toEqual({
          kind: 'success',
          value: undefined,
          status,
        });
      }).pipe(Effect.runPromise),
  );

  it('asks the native router to authorize a route ID and never runs another handler', () =>
    Effect.gen(function* () {
      let calls = 0;
      const request = new Request(
        'https://example.test/products?__loader=secret',
      );
      const response = yield* Effect.promise(() =>
        handleDataRequest({
          request,
          identity,
          context: {},
          selectRoute(_request, routeId, operation) {
            expect(routeId).toBe('secret');
            expect(operation).toBe('loader');
            return {
              routeId: 'products',
              params: {},
              handler() {
                calls++;
                return 'private';
              },
            };
          },
        }),
      );
      expect(response?.status).toBe(403);
      expect(calls).toBe(0);
      const actual2 = yield* Effect.promise(() =>
        handleDataRequest({
          request: new Request('https://example.test/products'),
          identity,
          context: {},
          selectRoute: () => undefined,
        }),
      );
      expect(actual2).toBeUndefined();
    }).pipe(Effect.runPromise));

  it('leaves an ordinary POST body untouched when the data transport declines it', () =>
    Effect.gen(function* () {
      const request = new Request('https://example.test/api', {
        method: 'POST',
        body: 'ordinary API body',
      });
      const actual2 = yield* Effect.promise(() =>
        handleDataRequest({
          request,
          identity,
          context: {},
          selectRoute: () => undefined,
        }),
      );
      expect(actual2).toBeUndefined();
      expect(request.bodyUsed).toBe(false);
      const actual3 = yield* Effect.promise(() => request.text());
      expect(actual3).toBe('ordinary API body');
    }).pipe(Effect.runPromise));

  it('merges repeated cookies and the strictest cache policy using native status', () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() =>
        normalizeDataResult(
          Response.json('root', {
            headers: {
              'set-cookie': 'a=1',
              'cache-control': 'public, max-age=60',
              'x-owner': 'root',
            },
          }),
        ),
      );
      const leaf = yield* Effect.promise(() =>
        normalizeDataResult(
          Response.json('leaf', {
            status: 201,
            headers: {
              'set-cookie': 'b=2',
              'cache-control': 'private',
              'x-owner': 'leaf',
            },
          }),
        ),
      );
      const metadata = mergeDataResponseMetadata([root, leaf], {
        status: 404,
        statusText: 'Not Found',
      });
      expect(metadata.status).toBe(404);
      expect(metadata.statusText).toBe('Not Found');
      expect(
        metadata.headers.filter(([name]) => name === 'set-cookie'),
      ).toEqual([
        ['set-cookie', 'a=1'],
        ['set-cookie', 'b=2'],
      ]);
      expect(metadata.headers.find(([name]) => name === 'x-owner')).toEqual([
        'x-owner',
        'leaf',
      ]);
      expect(metadata.cachePolicy).toBe('no-store');
    }).pipe(Effect.runPromise));

  it.each([
    {
      root: 'Cookie',
      leaf: 'Accept-Language',
      vary: 'Cookie, Accept-Language',
      cacheMode: 'public',
    },
    {
      root: ' Cookie , Accept-Encoding, Cookie ',
      leaf: 'cookie, Accept-Language, ACCEPT-ENCODING',
      vary: 'Cookie, Accept-Encoding, Accept-Language',
      cacheMode: 'public',
    },
    {
      root: '*',
      leaf: 'Accept-Language',
      vary: '*, Accept-Language',
      cacheMode: 'no-store',
    },
    {
      root: 'Cookie',
      leaf: '*, cookie, *',
      vary: 'Cookie, *',
      cacheMode: 'no-store',
    },
  ])(
    'unions matched loader Vary fields without losing privacy: $vary',
    ({ root, leaf, vary, cacheMode }) => {
      const outcomes = [root, leaf].map(
        (value, index) =>
          ({
            kind: 'success',
            value: index,
            response: {
              status: 200,
              statusText: '',
              headers: [
                [index === 0 ? 'Vary' : 'vArY', value],
                ['cache-control', 'public, max-age=60'],
              ],
              cachePolicy: 'public',
            },
          }) satisfies DataOutcome,
      );
      const metadata = mergeDataResponseMetadata(outcomes, { status: 200 });
      expect(new Headers(metadata.headers).get('vary')).toBe(vary);
      const policy = dataMetadataToDocumentPolicy(metadata);
      expect(
        new Headers(policy.headers.map(([name, value]) => [name, value])).get(
          'vary',
        ),
      ).toBe(vary);
      expect(policy.cache.mode).toBe(cacheMode);
    },
  );

  it('keeps every nested loader Content-Security-Policy and Server-Timing', () =>
    Effect.gen(function* () {
      const outcome = (csp: string, reportOnly: string, timing: string) =>
        normalizeDataResult(
          Response.json(
            { value: true },
            {
              headers: {
                'content-security-policy': csp,
                'content-security-policy-report-only': reportOnly,
                'server-timing': timing,
                link: `</${timing.split(';')[0]}.css>; rel=preload; as=style`,
              },
            },
          ),
        );
      const merged = mergeDataResponseMetadata(
        [
          yield* Effect.promise(() =>
            outcome("default-src 'self'", "img-src 'self'", 'layout;dur=3'),
          ),
          yield* Effect.promise(() =>
            outcome("script-src 'self'", "style-src 'self'", 'page;dur=5'),
          ),
        ],
        { status: 200 },
      );
      const headers = new Headers(merged.headers);
      expect(headers.get('content-security-policy')).toBe(
        "default-src 'self', script-src 'self'",
      );
      expect(headers.get('content-security-policy-report-only')).toBe(
        "img-src 'self', style-src 'self'",
      );
      expect(headers.get('server-timing')).toBe('layout;dur=3, page;dur=5');
      expect(headers.get('link')).toBe(
        '</layout.css>; rel=preload; as=style, </page.css>; rel=preload; as=style',
      );
    }).pipe(Effect.runPromise));

  it('projects loader metadata to HTML without data representation headers', () =>
    Effect.gen(function* () {
      const value = yield* Effect.promise(() =>
        normalizeDataResult(
          Response.json(
            { value: true },
            {
              headers: {
                'content-length': '99',
                'content-encoding': 'gzip',
                'Content-Digest': 'sha-256=:bG9hZGVyLWJvZHk=:',
                'rEpR-DiGeSt': 'sha-256=:bG9hZGVyLXJlcHJlc2VudGF0aW9u=:',
                DIGEST: 'sha-256=bG9hZGVyLWJvZHk=',
                etag: 'data-etag',
                'last-modified': 'yesterday',
                'content-range': 'bytes 1-2/3',
                'content-disposition': 'attachment',
                'content-location': '/data.json',
                'content-language': 'cs',
                'cache-control': 'public, max-age=60, s-maxage=120',
                'x-owner': 'route',
                'content-security-policy': "default-src 'self'",
              },
            },
          ),
        ),
      );
      const policy = dataMetadataToDocumentPolicy(
        mergeDataResponseMetadata([value], { status: 200 }),
      );
      const headers = new Headers(
        policy.headers.map(([name, header]) => [name, header]),
      );
      expect(headers.get('content-type')).toBe('text/html; charset=utf-8');
      for (const name of [
        'content-length',
        'content-encoding',
        'content-digest',
        'repr-digest',
        'digest',
        'etag',
        'last-modified',
        'content-range',
        'content-disposition',
        'content-location',
        'content-language',
      ])
        expect(headers.has(name)).toBe(false);
      expect(headers.get('x-owner')).toBe('route');
      expect(headers.get('content-security-policy')).toBe("default-src 'self'");
      expect(headers.get('cache-control')).toBe('public, max-age=60');
      expect(policy.cache).toEqual({ mode: 'public', maxAgeSeconds: 60 });
      const unsafe = dataMetadataToDocumentPolicy({
        ...value.response,
        headers: [
          ...value.response.headers,
          ['set-cookie', 'a=1'],
          ['set-cookie', 'b=2'],
        ],
      });
      expect(unsafe.cache).toEqual({ mode: 'no-store' });
      expect(unsafe.headers.filter(([name]) => name === 'set-cookie')).toEqual([
        ['set-cookie', 'a=1'],
        ['set-cookie', 'b=2'],
      ]);
    }).pipe(Effect.runPromise));

  it('preserves native terminal response ownership while merging layout cookies', () =>
    Effect.gen(function* () {
      const headers = new Headers({
        location: '/next',
        'content-type': 'text/plain',
        'x-native': 'native',
        'Content-Digest': 'sha-256=:bmF0aXZlLWJvZHk=:',
        'Repr-Digest': 'sha-256=:bmF0aXZlLXJlcHJlc2VudGF0aW9u=:',
        Digest: 'sha-256=bmF0aXZlLWJvZHk=',
      });
      headers.append('set-cookie', 'child=1');
      headers.append('set-cookie', 'native=2');
      const native = new Response('native redirect body', {
        status: 303,
        headers,
      });
      const root = yield* Effect.promise(() =>
        normalizeDataResult(
          Response.json(
            {},
            {
              headers: {
                'set-cookie': 'layout=1',
                'x-layout': 'layout',
                'Content-Digest': 'sha-256=:bGF5b3V0LWJvZHk=:',
                'Repr-Digest': 'sha-256=:bGF5b3V0LXJlcHJlc2VudGF0aW9u=:',
                Digest: 'sha-256=bGF5b3V0LWJvZHk=',
              },
            },
          ),
        ),
      );
      const child = yield* Effect.promise(() =>
        normalizeDataResult(
          new Response(null, {
            status: 303,
            headers: { location: '/next', 'set-cookie': 'child=1' },
          }),
        ),
      );
      const response = mergeDataResponseIntoResponse(
        native,
        mergeDataResponseMetadata([root, child], { status: 303 }),
      );
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe('/next');
      expect(response.headers.get('content-type')).toBe('text/plain');
      expect(response.headers.get('x-native')).toBe('native');
      expect(response.headers.get('x-layout')).toBe('layout');
      expect(response.headers.get('content-digest')).toBe(
        'sha-256=:bmF0aXZlLWJvZHk=:',
      );
      expect(response.headers.get('repr-digest')).toBe(
        'sha-256=:bmF0aXZlLXJlcHJlc2VudGF0aW9u=:',
      );
      expect(response.headers.get('digest')).toBe('sha-256=bmF0aXZlLWJvZHk=');
      expect(response.headers.getSetCookie()).toEqual([
        'layout=1',
        'child=1',
        'native=2',
      ]);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const actual2 = yield* Effect.promise(() => response.text());
      expect(actual2).toBe('native redirect body');
    }).pipe(Effect.runPromise));

  it.each([
    ['x-public, max-age=60', 'no-store'],
    ['foo="public", max-age=60', 'no-store'],
    ['public, max-age=60', 'public'],
    ['Public, x-no-cache, max-age=60', 'public'],
    ['no-cache="set-cookie, x-a", public, max-age=60', 'no-store'],
  ])('classifies Cache-Control %s by exact directive', (cacheControl, policy) =>
    Effect.gen(function* () {
      const outcome = yield* Effect.promise(() =>
        normalizeDataResult(
          new Response(null, { headers: { 'cache-control': cacheControl } }),
        ),
      );
      expect(outcome.response.cachePolicy).toBe(policy);
    }).pipe(Effect.runPromise),
  );

  it.each([
    'foo="x,public,max-age=3600',
    'public, max-age=3600 junk',
    'public; max-age=3600',
  ])('fails closed on malformed Cache-Control %s', cacheControl =>
    Effect.gen(function* () {
      const outcome = yield* Effect.promise(() =>
        normalizeDataResult(
          Response.json({}, { headers: { 'cache-control': cacheControl } }),
        ),
      );
      expect(outcome.response.cachePolicy).toBe('no-store');
      expect(
        dataMetadataToDocumentPolicy(
          mergeDataResponseMetadata([outcome], { status: 200 }),
        ).cache,
      ).toEqual({ mode: 'no-store' });
    }).pipe(Effect.runPromise),
  );

  it('lets primary singleton fields win while list fields keep both sources', () => {
    expect(
      mergeHeaderFields(
        [
          ['Cross-Origin-Opener-Policy', 'same-origin'],
          ['vary', 'Cookie'],
          ['link', '</a.css>; rel=preload'],
        ],
        [
          ['cross-origin-opener-policy', 'unsafe-none'],
          ['vary', 'Accept-Language'],
          ['link', '</b.css>; rel=preload'],
          ['x-loader', '1'],
        ],
      ),
    ).toEqual([
      ['Cross-Origin-Opener-Policy', 'same-origin'],
      ['vary', 'Cookie'],
      ['link', '</a.css>; rel=preload'],
      ['vary', 'Accept-Language'],
      ['link', '</b.css>; rel=preload'],
      ['x-loader', '1'],
    ]);
  });

  it('ignores lifetimes inside quoted Cache-Control extension values', () =>
    Effect.gen(function* () {
      const outcome = yield* Effect.promise(() =>
        normalizeDataResult(
          Response.json(
            {},
            { headers: { 'cache-control': 'public, foo="x,max-age=3600,y"' } },
          ),
        ),
      );
      expect(
        dataMetadataToDocumentPolicy(
          mergeDataResponseMetadata([outcome], { status: 200 }),
        ).cache,
      ).toEqual({ mode: 'no-store' });
      const quoted = yield* Effect.promise(() =>
        normalizeDataResult(
          Response.json(
            {},
            {
              headers: {
                'cache-control': 'public, foo="x,max-age=3600,y", max-age=60',
              },
            },
          ),
        ),
      );
      expect(
        dataMetadataToDocumentPolicy(
          mergeDataResponseMetadata([quoted], { status: 200 }),
        ).cache,
      ).toEqual({ mode: 'public', maxAgeSeconds: 60 });
    }).pipe(Effect.runPromise));

  it('drops hop-by-hop and Connection-named loader fields', () =>
    normalizeDataResult(
      Response.json(
        { value: true },
        {
          headers: {
            connection: 'close, x-hop',
            'keep-alive': 'timeout=5',
            trailer: 'x-checksum',
            upgrade: 'websocket',
            'x-hop': '1',
            'x-owner': 'route',
          },
        },
      ),
    ).then(outcome => {
      const document = new Headers(
        dataMetadataToDocumentPolicy(
          mergeDataResponseMetadata([outcome], { status: 200 }),
        ).headers.map(([name, value]) => [name, value]),
      );
      const envelope = createDataResponse(outcome, identity, expected).headers;
      for (const headers of [document, envelope]) {
        for (const name of [
          'connection',
          'keep-alive',
          'trailer',
          'upgrade',
          'x-hop',
        ])
          expect(headers.has(name), name).toBe(false);
        expect(headers.get('x-owner')).toBe('route');
      }
    }));

  it('rejects deferred keys the wire format would drop', () => {
    const pending = Promise.resolve(1);
    expect(() =>
      deferData({}, { [Symbol('later')]: pending } as never),
    ).toThrow('Deferred data keys must be enumerable strings');
    expect(() =>
      deferData(
        {},
        Object.defineProperty({}, 'hidden', {
          enumerable: false,
          value: pending,
        }),
      ),
    ).toThrow('Deferred data keys must be enumerable strings');
    expect(() => deferData({}, { later: pending })).not.toThrow();
  });

  it('returns a redirect without waiting on its body cancellation', () =>
    Effect.gen(function* () {
      for (const cancel of [
        () => new Promise<void>(() => {}),
        () => Promise.reject(new Error('cancel failed')),
      ]) {
        const outcome = yield* Effect.promise(() =>
          normalizeDataResult(
            new Response(new ReadableStream({ cancel }), {
              status: 302,
              headers: { location: '/next' },
            }),
          ),
        );
        expect(outcome).toMatchObject({ kind: 'redirect', location: '/next' });
      }
    }).pipe(Effect.runPromise));

  it('cancels a discarded redirect body', () => {
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    return normalizeDataResult(
      new Response(body, { status: 302, headers: { location: '/next' } }),
    ).then(outcome => {
      expect(outcome.kind).toBe('redirect');
      expect(cancelled).toBe(true);
    });
  });

  it('does not repeat list fields the terminal redirect already carries', () =>
    Effect.gen(function* () {
      const native = new Response(null, {
        status: 302,
        headers: {
          location: '/next',
          link: '</leaf.css>; rel=preload; as=style',
        },
      });
      const layout = yield* Effect.promise(() =>
        normalizeDataResult(
          new Response(null, {
            headers: { link: '</layout.css>; rel=preload; as=style' },
          }),
        ),
      );
      const leaf = yield* Effect.promise(() =>
        normalizeDataResult(
          new Response(null, {
            status: 302,
            headers: {
              location: '/next',
              link: '</leaf.css>; rel=preload; as=style',
            },
          }),
        ),
      );
      const response = mergeDataResponseIntoResponse(
        native,
        mergeDataResponseMetadata([layout, leaf], { status: 302 }),
      );
      expect(response.headers.get('link')).toBe(
        '</leaf.css>; rel=preload; as=style, </layout.css>; rel=preload; as=style',
      );
    }).pipe(Effect.runPromise));

  it('keeps commas inside quoted and bracketed list elements', () => {
    const timing = 'db;desc="read, write";dur=3';
    const link = '</a,b.css>; rel=preload; title="x, y"';
    const native = new Response(null, {
      status: 302,
      headers: { location: '/next', 'server-timing': timing, link },
    });
    return normalizeDataResult(
      new Response(null, {
        headers: {
          'server-timing': `${timing}, cache;dur=1`,
          link,
        },
      }),
    ).then(loader => {
      const response = mergeDataResponseIntoResponse(
        native,
        mergeDataResponseMetadata([loader], { status: 302 }),
      );
      expect(response.headers.get('server-timing')).toBe(
        `${timing}, cache;dur=1`,
      );
      expect(response.headers.get('link')).toBe(link);
    });
  });

  it('keeps terminal singleton fields over loader metadata', () => {
    const native = new Response(null, {
      status: 302,
      headers: {
        location: '/next',
        'cross-origin-opener-policy': 'same-origin',
      },
    });
    return normalizeDataResult(
      new Response(null, {
        headers: {
          'cross-origin-opener-policy': 'unsafe-none',
          'x-loader': '1',
        },
      }),
    ).then(loader => {
      const response = mergeDataResponseIntoResponse(
        native,
        mergeDataResponseMetadata([loader], { status: 302 }),
      );
      expect(response.headers.get('cross-origin-opener-policy')).toBe(
        'same-origin',
      );
      expect(response.headers.get('x-loader')).toBe('1');
    });
  });

  it('accumulates CSP, Server-Timing and Vary into a terminal response', () => {
    const native = new Response('native error', {
      status: 500,
      headers: {
        'content-security-policy': "default-src 'self'",
        'server-timing': 'render;dur=2',
        vary: 'Cookie',
      },
    });
    return normalizeDataResult(
      new Response(null, {
        headers: {
          'content-security-policy': "script-src 'self'",
          'server-timing': 'loader;dur=4',
          vary: 'Accept-Language, cookie',
        },
      }),
    ).then(loader => {
      const response = mergeDataResponseIntoResponse(
        native,
        mergeDataResponseMetadata([loader], { status: 500 }),
      );
      expect(response.headers.get('content-security-policy')).toBe(
        "default-src 'self', script-src 'self'",
      );
      expect(response.headers.get('server-timing')).toBe(
        'render;dur=2, loader;dur=4',
      );
      expect(response.headers.get('vary')).toBe('Cookie, Accept-Language');
    });
  });

  it('uses the shortest public lifetime and rejects malformed cache ages', async () => {
    const outcomes = await Promise.all(
      [60, 3600].map(maxAge =>
        normalizeDataResult(
          Response.json(
            {},
            { headers: { 'cache-control': `public, max-age=${maxAge}` } },
          ),
        ),
      ),
    );
    const metadata = mergeDataResponseMetadata(outcomes, { status: 200 });
    expect(dataMetadataToDocumentPolicy(metadata).cache).toEqual({
      mode: 'public',
      maxAgeSeconds: 60,
    });
    for (const cacheControl of [
      'public, max-age=wrong',
      'public, max-age=60, s-maxage=wrong',
      'public, max-age=60, max-age=120',
      'public, s-maxage=3600',
    ]) {
      const invalid = await normalizeDataResult(
        Response.json({}, { headers: { 'cache-control': cacheControl } }),
      );
      expect(dataMetadataToDocumentPolicy(invalid.response).cache).toEqual({
        mode: 'no-store',
      });
    }
  });

  it.each([
    ['private, max-age=5', 'private, max-age=3600', 5],
    ['private, max-age=3600', 'private, max-age=5', 5],
    ['public, max-age=3', 'private, max-age=5', 3],
    ['private, max-age=5', 'public, max-age=3600', 5],
    ['private, max-age=5, s-maxage=1', 'private, max-age=3600', 1],
    ['private', 'private, max-age=3600', 0],
    ['private, max-age=wrong', 'private, max-age=3600', 0],
    ['private, max-age=5, max-age=60', 'private, max-age=3600', 0],
    ['private, max-age=5, max-age', 'private, max-age=3600', 0],
    ['private, max-age=5, s-maxage', 'private, max-age=3600', 0],
    ['private, max-age, s-maxage=3600', 'private, max-age=5', 0],
    ['private, s-maxage=3600', 'private, max-age=5', 0],
    ['public, s-maxage=3600', 'private, max-age=5', 0],
  ] satisfies [string, string, number][])(
    'bounds private loader freshness from %s and %s to %s seconds',
    async (root, leaf, maxAge) => {
      const outcomes = await Promise.all(
        [root, leaf].map(cacheControl =>
          normalizeDataResult(
            Response.json({}, { headers: { 'cache-control': cacheControl } }),
          ),
        ),
      );
      const metadata = mergeDataResponseMetadata(outcomes, { status: 200 });
      expect(metadata.cachePolicy).toBe('private');
      expect(new Headers(metadata.headers).get('cache-control')).toBe(
        `private, max-age=${maxAge}, must-revalidate`,
      );
      expect(dataMetadataToDocumentPolicy(metadata).cache).toEqual({
        mode: 'private',
      });
    },
  );

  it.each(['no-store', 'no-cache'])(
    'keeps %s stricter than bounded private loader freshness',
    async cacheControl => {
      const outcomes = await Promise.all(
        ['private, max-age=5', cacheControl].map(control =>
          normalizeDataResult(
            Response.json({}, { headers: { 'cache-control': control } }),
          ),
        ),
      );
      const metadata = mergeDataResponseMetadata(outcomes, { status: 200 });
      expect(metadata.cachePolicy).toBe('no-store');
      expect(new Headers(metadata.headers).get('cache-control')).toBe(
        'no-store',
      );
    },
  );

  it.each([200, 206, 304])(
    'removes replaced representation metadata from a data envelope for HTTP %s',
    status =>
      Effect.gen(function* () {
        const headers = new Headers({
          'content-type': 'application/json',
          'content-length': '99',
          'content-encoding': 'gzip',
          'transfer-encoding': 'chunked',
          'content-range': 'bytes 1-2/3',
          'accept-ranges': 'bytes',
          'content-disposition': 'attachment; filename="data.json"',
          'content-location': '/data.json',
          'content-language': 'cs',
          'Content-Digest': 'sha-256=:bG9hZGVyLWJvZHk=:',
          'rEpR-DiGeSt': 'sha-256=:bG9hZGVyLXJlcHJlc2VudGF0aW9u=:',
          DIGEST: 'sha-256=bG9hZGVyLWJvZHk=',
          etag: 'original-etag',
          'last-modified': 'Wed, 07 Oct 2026 09:00:00 GMT',
          location: '/original',
          'cache-control': 'private, max-age=5',
          'x-owner': 'route',
          'content-security-policy': "default-src 'self'",
        });
        headers.append('set-cookie', 'session=1; HttpOnly');
        headers.append('set-cookie', 'csrf=2; Secure');
        const outcome = yield* Effect.promise(() =>
          normalizeDataResult(
            new Response(status === 304 ? null : '{"value":true}', {
              status,
              headers,
            }),
          ),
        );
        const response = createDataResponse(outcome, identity, expected);
        expect(response.status).toBe(200);
        for (const name of [
          'content-length',
          'content-encoding',
          'transfer-encoding',
          'content-range',
          'accept-ranges',
          'content-disposition',
          'content-location',
          'content-language',
          'content-digest',
          'repr-digest',
          'digest',
          'etag',
          'last-modified',
          'location',
        ])
          expect(response.headers.has(name), name).toBe(false);
        expect(response.headers.get('content-type')).toBe(
          'application/vnd.ultramodern.data+json; charset=utf-8',
        );
        expect(response.headers.get('x-owner')).toBe('route');
        expect(response.headers.get('content-security-policy')).toBe(
          "default-src 'self'",
        );
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.getSetCookie()).toEqual([
          'session=1; HttpOnly',
          'csrf=2; Secure',
        ]);
        const actual2 = yield* Effect.promise(() =>
          readDataResponse(response, expected),
        );
        expect(actual2).toEqual({
          kind: 'success',
          value: status === 304 ? undefined : { value: true },
          status,
        });
      }).pipe(Effect.runPromise),
  );

  it('bounds actual response body bytes and cancels oversized producers', () =>
    Effect.gen(function* () {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(1024 * 1024 + 1));
        },
        cancel() {
          cancelled = true;
        },
      });
      yield* Effect.promise(() =>
        expect(normalizeDataResult(new Response(body))).rejects.toThrow(
          /byte limit/,
        ),
      );
      expect(cancelled).toBe(true);
      yield* Effect.promise(() =>
        expect(
          readDataResponse(
            new Response('x'.repeat(1024 * 1024 + 1), {
              headers: {
                'content-type': 'application/vnd.ultramodern.data+json',
              },
            }),
            expected,
          ),
        ).rejects.toThrow(/byte limit/),
      );
    }).pipe(Effect.runPromise));

  it('cancels a pending ordinary data body read when its request aborts', async () => {
    const controller = new AbortController();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const pending = readDataResponse(
      new Response(body, {
        headers: { 'content-type': 'application/vnd.ultramodern.data+json' },
      }),
      expected,
      controller.signal,
    );
    controller.abort(new Error('ordinary reader closed'));
    await expect(pending).rejects.toThrow('ordinary reader closed');
    expect(cancelled).toBe(true);
  });

  it('cancels a pending loader Response body read with the same request signal', async () => {
    const controller = new AbortController();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const args = {
      ...input(),
      request: new Request('https://example.test/products', {
        signal: controller.signal,
      }),
    };
    const pending = invokeRouteData(() => new Response(body), args);
    await Promise.resolve();
    controller.abort(new Error('loader reader closed'));
    await expect(pending).rejects.toThrow('loader reader closed');
    // The abort may settle the load before or after its Response arrives;
    // either way the body is cancelled.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cancelled).toBe(true);
  });

  it('passes only request-owned context and native params to loader/action work', () =>
    Effect.gen(function* () {
      const context = { secret: 'private-cookie' };
      let received: unknown;
      const response = yield* Effect.promise(() =>
        handleDataRequest({
          request: new Request(
            'https://example.test/products?__loader=products',
            {
              method: 'POST',
              body: 'payload',
              headers: { 'content-type': 'text/plain' },
            },
          ),
          identity,
          context,
          selectRoute(_request, _routeId, operation) {
            expect(operation).toBe('action');
            return {
              routeId: 'products',
              params: { id: 'a/b' },
              async handler(args) {
                received = args.context;
                expect(args.params).toEqual({ id: 'a/b' });
                return { value: await args.request.text() };
              },
            };
          },
        }),
      );
      expect(received).toBe(context);
      const text = yield* Effect.promise(() => response!.clone().text());
      expect(text).not.toContain('private-cookie');
      const actual2 = yield* Effect.promise(() =>
        readDataResponse(response!, { ...expected, operation: 'action' }),
      );
      expect(actual2).toEqual({
        kind: 'success',
        value: { value: 'payload' },
        status: 200,
      });
    }).pipe(Effect.runPromise));

  it('propagates abort before invocation and while native work is pending', async () => {
    const controller = new AbortController();
    const args = {
      ...input(),
      request: new Request('https://example.test/products', {
        signal: controller.signal,
      }),
    };
    const reason = new DOMException('cancelled', 'AbortError');
    let entered = false;
    let observed: unknown;
    const promise = invokeRouteData(async ({ request }) => {
      const { signal } = request;
      entered = true;
      await once(signal, 'abort');
      observed = signal.reason;
      signal.throwIfAborted();
      return 'never';
    }, args);
    expect(entered).toBe(true);
    controller.abort(reason);
    await expect(promise).rejects.toBe(reason);
    expect(observed).toBe(reason);
    let calls = 0;
    await expect(
      invokeRouteData(() => {
        calls++;
      }, args),
    ).rejects.toBe(reason);
    expect(calls).toBe(0);
  });

  it('stops awaiting route selection after the request aborts', async () => {
    const controller = new AbortController();
    const { promise: started, resolve: selecting } =
      Promise.withResolvers<void>();
    const selection = Promise.withResolvers<SelectedDataRoute>();
    const handler = rstest.fn(() => 'late');
    const pending = handleDataRequest({
      request: new Request('https://example.test/products?__loader=products', {
        signal: controller.signal,
      }),
      identity,
      context: {},
      selectRoute: () => {
        selecting();
        return selection.promise;
      },
    });
    try {
      await started;
      controller.abort(new DOMException('superseded', 'AbortError'));
      await expect(pending).rejects.toThrow('superseded');
    } finally {
      selection.resolve({ routeId: 'products', params: {}, handler });
    }
    await selection.promise;
    expect(handler).not.toHaveBeenCalled();
  });

  it('stops awaiting a data handler that ignores its aborted request', () => {
    const controller = new AbortController();
    let entered = false;
    const promise = invokeRouteData(
      () => {
        entered = true;
        return new Promise<never>(() => {});
      },
      {
        routeId: expected.routeId,
        params: {},
        context: {},
        request: new Request('https://example.test/products', {
          signal: controller.signal,
        }),
      },
    );
    expect(entered).toBe(true);
    controller.abort(new DOMException('superseded', 'AbortError'));
    return expect(promise).rejects.toThrow('superseded');
  });

  it('rejects data identity and schema mismatches before exposing a value', () =>
    Effect.gen(function* () {
      const outcome = yield* Effect.promise(() => normalizeDataResult('value'));
      yield* Effect.promise(() =>
        expect(
          readDataResponse(
            createDataResponse(
              outcome,
              { ...identity, buildId: 'other' },
              expected,
            ),
            expected,
          ),
        ).rejects.toThrow(/identity mismatch/),
      );
      yield* Effect.promise(() =>
        expect(
          readDataResponse(
            createDataResponse(outcome, identity, {
              ...expected,
              routeId: 'other',
            }),
            expected,
          ),
        ).rejects.toThrow(/route identity mismatch/),
      );
      const value2 = yield* Effect.promise(() =>
        createDataResponse(outcome, identity, expected).text(),
      );
      const envelope = parsePublicData(value2) as Record<string, unknown>;
      envelope['version'] = 2;
      yield* Effect.promise(() =>
        expect(
          readDataResponse(
            new Response(serializePublicData(envelope), {
              headers: {
                'content-type': 'application/vnd.ultramodern.data+json',
              },
            }),
            expected,
          ),
        ).rejects.toThrow(/protocol/),
      );
    }).pipe(Effect.runPromise));

  it('rejects success and not-found envelopes that omit their value', () =>
    Effect.gen(function* () {
      const encoded = async (value: unknown) =>
        parsePublicData(
          await createDataResponse(
            await normalizeDataResult(value),
            identity,
            expected,
          ).text(),
        ) as { outcome: Record<string, unknown> };
      const read = (envelope: unknown) =>
        readDataResponse(
          new Response(serializePublicData(envelope), {
            headers: {
              'content-type': 'application/vnd.ultramodern.data+json',
            },
          }),
          expected,
        );
      // An explicit undefined result is a value; a missing field is not.
      const explicit = yield* Effect.promise(() => encoded(undefined));
      expect(Object.hasOwn(explicit.outcome, 'value')).toBe(true);
      yield* Effect.promise(() =>
        expect(read(explicit)).resolves.toMatchObject({
          kind: 'success',
          value: undefined,
        }),
      );
      for (const envelope of [
        yield* Effect.promise(() => encoded({ ok: true })),
        yield* Effect.promise(() =>
          encoded(new Response('not found', { status: 404 })),
        ),
      ]) {
        delete envelope.outcome['value'];
        yield* Effect.promise(() =>
          expect(read(envelope)).rejects.toThrow('Missing data protocol field'),
        );
      }
    }).pipe(Effect.runPromise));
});

describe('deferred data stream', () => {
  it.each([204, 205, 304])(
    'rejects deferred HTTP %s before creating a stream',
    status =>
      expect(
        normalizeDataResult(deferData({ critical: true }, {}, { status })),
      ).rejects.toThrow(
        'Deferred data must have a successful body-bearing response status',
      ),
  );

  it('validates and snapshots critical data before a response can commit headers', () =>
    Effect.gen(function* () {
      const critical = { value: 'original' };
      const outcome = yield* Effect.promise(() =>
        normalizeDataResult(deferData(critical, {})),
      );
      const response = createDataResponse(outcome, identity, expected);
      critical.value = 'changed after response';
      const value2 = yield* Effect.promise(() =>
        readDataResponse(response, expected),
      );
      expect(success(value2)).toEqual({
        value: 'original',
      });
      const unsupported = yield* Effect.promise(() =>
        normalizeDataResult(deferData({ huge: 10n ** 10000n }, {})),
      );
      expect(() => createDataResponse(unsupported, identity, expected)).toThrow(
        /codec limits/,
      );
    }).pipe(Effect.runPromise));

  it('delivers critical data before unresolved work, then resolves rich values', async () => {
    const late = Promise.withResolvers<unknown>();
    const outcome = await normalizeDataResult(
      deferData({ critical: 'shell' }, { late: late.promise }),
    );
    const response = createDataResponse(outcome, identity, expected);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const decoded = await readDataResponse(response, expected);
    const value = success(decoded) as {
      critical: string;
      late: Promise<unknown>;
    };
    expect(value.critical).toBe('shell');
    let settled = false;
    void value.late.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    late.resolve(new Map([['date', new Date('2026-10-02')]]));
    expect(await value.late).toEqual(
      new Map([['date', new Date('2026-10-02')]]),
    );
  });

  it('reports a late error through its promise without changing committed HTTP status', () =>
    Effect.gen(function* () {
      const late = Promise.withResolvers<unknown>();
      const outcome = yield* Effect.promise(() =>
        normalizeDataResult(
          deferData(
            { critical: true },
            { late: late.promise },
            { status: 202 },
          ),
        ),
      );
      const response = createDataResponse(outcome, identity, expected);
      const value2 = yield* Effect.promise(() =>
        readDataResponse(response, expected),
      );
      const value = success(value2) as {
        late: Promise<unknown>;
      };
      late.reject(new Error('private deferred stack'));
      yield* Effect.promise(() =>
        expect(value.late).rejects.toThrow('Unexpected Server Error'),
      );
      expect(response.status).toBe(202);
    }).pipe(Effect.runPromise));

  it('rejects late HTTP response values rather than changing sent headers', () =>
    Effect.gen(function* () {
      const outcome = yield* Effect.promise(() =>
        normalizeDataResult(
          deferData(
            {},
            {
              late: Promise.resolve(
                Response.redirect('https://example.test/next'),
              ),
            },
          ),
        ),
      );
      const response = createDataResponse(outcome, identity, expected);
      const value2 = yield* Effect.promise(() =>
        readDataResponse(response, expected),
      );
      const value = success(value2) as {
        late: Promise<unknown>;
      };
      yield* Effect.promise(() =>
        expect(value.late).rejects.toThrow('Unexpected Server Error'),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('location')).toBeNull();
    }).pipe(Effect.runPromise));

  it('propagates reader cancellation into the request supplied to deferred work', () =>
    Effect.gen(function* () {
      let signal: AbortSignal | undefined;
      const late = Promise.withResolvers<unknown>();
      const response = yield* Effect.promise(() =>
        handleDataRequest({
          request: new Request(
            'https://example.test/products?__loader=products',
          ),
          identity,
          context: {},
          selectRoute: () => ({
            routeId: 'products',
            params: {},
            handler({ request }) {
              signal = request.signal;
              return deferData({}, { late: late.promise });
            },
          }),
        }),
      );
      const reader = response!.body!.getReader();
      expect((yield* Effect.promise(() => reader.read())).done).toBe(false);
      yield* Effect.promise(() => reader.cancel('client disconnected'));
      yield* Effect.promise(() => Promise.resolve());
      expect(signal?.aborted).toBe(true);
      late.resolve('cleanup');
    }).pipe(Effect.runPromise));

  it('contains cancellation callback failures and invokes cleanup only once', async () => {
    for (const asynchronous of [false, true]) {
      let calls = 0;
      const late = Promise.withResolvers<unknown>();
      const outcome = await normalizeDataResult(
        deferData({}, { late: late.promise }),
      );
      const controller = new AbortController();
      const response = createDataResponse(outcome, identity, {
        ...expected,
        signal: controller.signal,
        onCancel() {
          calls++;
          if (asynchronous)
            return Promise.reject(new Error('async owner cancel failed'));
          throw new Error('owner cancel failed');
        },
      });
      const reader = response.body!.getReader();
      await reader.read();
      await reader.cancel('closed');
      controller.abort('later abort');
      late.resolve('late cleanup');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(calls).toBe(1);
    }
  });

  it('handles frame boundaries split across UTF-8 and script strings', () =>
    Effect.gen(function* () {
      const outcome = yield* Effect.promise(() =>
        normalizeDataResult(
          deferData(
            { text: '</script>🚜' },
            { late: Promise.resolve('<script>') },
          ),
        ),
      );
      const original = createDataResponse(outcome, identity, expected);
      const value2 = yield* Effect.promise(() => original.arrayBuffer());
      const bytes = new Uint8Array(value2);
      const chunks = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      });
      const response = new Response(chunks, {
        headers: { 'content-type': DATA_STREAM_CONTENT_TYPE },
      });
      const value3 = yield* Effect.promise(() =>
        readDataResponse(response, expected),
      );
      const value = success(value3) as {
        text: string;
        late: Promise<string>;
      };
      expect(value.text).toBe('</script>🚜');
      const actual4 = yield* Effect.promise(() => value.late);
      expect(actual4).toBe('<script>');
    }).pipe(Effect.runPromise));

  it('keeps a cyclic, null-prototype critical record when installing deferred values', () =>
    Effect.gen(function* () {
      const critical = Object.create(null) as Record<string, unknown>;
      critical['name'] = 'tractor';
      critical['self'] = critical;
      const outcome = yield* Effect.promise(() =>
        normalizeDataResult(
          deferData(critical, { late: Promise.resolve('later') }),
        ),
      );
      const value2 = yield* Effect.promise(() =>
        readDataResponse(
          createDataResponse(outcome, identity, expected),
          expected,
        ),
      );
      const value = success(value2) as {
        self: unknown;
        name: string;
        late: Promise<string>;
      };
      expect(value.self).toBe(value);
      expect(Object.getPrototypeOf(value)).toBeNull();
      expect(value.name).toBe('tractor');
      const actual3 = yield* Effect.promise(() => value.late);
      expect(actual3).toBe('later');
    }).pipe(Effect.runPromise));

  it('rejects truncated and unexpected deferred frames deterministically', () =>
    Effect.gen(function* () {
      const outcome = yield* Effect.promise(() =>
        normalizeDataResult(deferData({}, { late: Promise.resolve(1) })),
      );
      const text = yield* Effect.promise(() =>
        createDataResponse(outcome, identity, expected).text(),
      );
      const first = `${text.split('\n')[0]}\n`;
      const decoded = yield* Effect.promise(() =>
        readDataResponse(
          new Response(first, {
            headers: { 'content-type': DATA_STREAM_CONTENT_TYPE },
          }),
          expected,
        ),
      );
      const value = success(decoded) as { late: Promise<unknown> };
      yield* Effect.promise(() =>
        expect(value.late).rejects.toThrow(/Truncated/),
      );
      const bad = `${serializePublicData({ type: 'resolve', key: 'late', value: 1 })}\n`;
      yield* Effect.promise(() =>
        expect(
          readDataResponse(
            new Response(bad, {
              headers: { 'content-type': DATA_STREAM_CONTENT_TYPE },
            }),
            expected,
          ),
        ).rejects.toThrow(/before the initial/),
      );
    }).pipe(Effect.runPromise));

  it('rejects a resolve frame that omits its value', () =>
    Effect.gen(function* () {
      const outcome = yield* Effect.promise(() =>
        normalizeDataResult(deferData({}, { late: Promise.resolve(1) })),
      );
      const text = yield* Effect.promise(() =>
        createDataResponse(outcome, identity, expected).text(),
      );
      const [initial] = text.split('\n');
      const decoded = yield* Effect.promise(() =>
        readDataResponse(
          new Response(
            `${initial}\n${serializePublicData({ type: 'resolve', key: 'late' })}\n`,
            { headers: { 'content-type': DATA_STREAM_CONTENT_TYPE } },
          ),
          expected,
        ),
      );
      const value = success(decoded) as { late: Promise<unknown> };
      yield* Effect.promise(() =>
        expect(value.late).rejects.toThrow('Missing data protocol field'),
      );
      yield* Effect.promise(() =>
        expect(decoded.completion).rejects.toThrow(
          'Missing data protocol field',
        ),
      );
    }).pipe(Effect.runPromise));

  it('exposes terminal integrity failure after every deferred value already resolved', () =>
    Effect.gen(function* () {
      const outcome = yield* Effect.promise(() =>
        normalizeDataResult(deferData({}, { late: Promise.resolve(1) })),
      );
      const text = yield* Effect.promise(() =>
        createDataResponse(outcome, identity, expected).text(),
      );
      const lines = text.trimEnd().split('\n');
      for (const malformed of [
        `${lines.slice(0, -1).join('\n')}\n`,
        `${text}${serializePublicData({ type: 'resolve', key: 'late', value: 2 })}\n`,
      ]) {
        const decoded = yield* Effect.promise(() =>
          readDataResponse(
            new Response(malformed, {
              headers: { 'content-type': DATA_STREAM_CONTENT_TYPE },
            }),
            expected,
          ),
        );
        const value = success(decoded) as { late: Promise<unknown> };
        const actual2 = yield* Effect.promise(() => value.late);
        expect(actual2).toBe(1);
        yield* Effect.promise(() =>
          expect(decoded.completion).rejects.toThrow(
            /Truncated|follow stream completion/,
          ),
        );
      }
      const valid = yield* Effect.promise(() =>
        readDataResponse(
          new Response(text, {
            headers: { 'content-type': DATA_STREAM_CONTENT_TYPE },
          }),
          expected,
        ),
      );
      yield* Effect.promise(() =>
        expect(valid.completion).resolves.toBeUndefined(),
      );
    }).pipe(Effect.runPromise));

  it('encodes at most one ready large frame while the native consumer is paused', () =>
    Effect.gen(function* () {
      const original = TextEncoder.prototype.encode;
      let largeEncodes = 0;
      TextEncoder.prototype.encode = function (value?: string) {
        if (value !== undefined && value.length > 500_000) largeEncodes++;
        return original.call(this, value);
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          TextEncoder.prototype.encode = original;
        }),
      );

      const ready = Object.fromEntries(
        Array.from({ length: 8 }, (_, index) => [
          String(index),
          Promise.resolve('x'.repeat(600_000)),
        ]),
      );
      const outcome = yield* Effect.promise(() =>
        normalizeDataResult(deferData({}, ready)),
      );
      const response = createDataResponse(outcome, identity, expected);
      const reader = response.body!.getReader();
      yield* Effect.promise(() => reader.read());
      for (let index = 0; index < 20; index++)
        yield* Effect.promise(() => Promise.resolve());
      // Each frame is encoded once for its byte bound and once for transport.
      expect(largeEncodes).toBeLessThanOrEqual(2);
      yield* Effect.promise(() => reader.cancel('test finished'));
    }).pipe(Effect.scoped, Effect.runPromise));
});

describe('client data proxies', () => {
  it('keeps mutation bodies, caller headers, credentials and cancellation', async () => {
    for (const [contentType, body] of [
      ['application/json', '{"value":1}'],
      ['text/plain', 'hello'],
      ['application/x-www-form-urlencoded', 'value=hello+world'],
    ] as const) {
      const controller = new AbortController();
      const request = new Request(
        'https://example.test/products?q=1&__loader=old',
        {
          method: 'POST',
          headers: { 'content-type': contentType, 'x-csrf-token': 'csrf' },
          body,
          signal: controller.signal,
        },
      );
      const proxy = createDataClient('products', identity, {
        fetch: (async (input, init) => {
          const forwarded = input as Request;
          expect(forwarded.headers.get('x-csrf-token')).toBe('csrf');
          expect(forwarded.headers.get('content-type')).toBe(contentType);
          expect(await forwarded.text()).toBe(body);
          expect(
            new URL(forwarded.url).searchParams.getAll('__loader'),
          ).toEqual(['products']);
          expect(new URL(forwarded.url).searchParams.get('q')).toBe('1');
          expect(init?.credentials).toBe('same-origin');
          expect(init?.redirect).toBe('manual');
          const outcome = await normalizeDataResult(
            Response.json({ field: 'required' }, { status: 422 }),
          );
          return createDataResponse(outcome, identity, {
            ...expected,
            operation: 'action',
          });
        }) as typeof fetch,
      });
      const result = await proxy.action({ request });
      expect(result).toMatchObject({
        kind: 'error',
        data: { field: 'required' },
        status: 422,
      });
    }
  });

  it('stops waiting for an injected fetch that ignores the aborted request', async () => {
    for (const operation of ['loader', 'action'] as const) {
      const controller = new AbortController();
      const { promise: started, resolve: fetching } =
        Promise.withResolvers<void>();
      const client = createDataClient('products', identity, {
        fetch: (() => {
          fetching();
          return new Promise<never>(() => {});
        }) as typeof fetch,
      });
      const request = new Request('https://example.test/products', {
        method: operation === 'loader' ? 'GET' : 'POST',
        signal: controller.signal,
      });
      const pending = client[operation]({ request });
      await started;
      controller.abort(new Error(`${operation} superseded`));
      await expect(pending).rejects.toThrow(`${operation} superseded`);
    }
  });

  it('cancels a pending action body when the request aborts', async () => {
    const controller = new AbortController();
    const secondRead = Promise.withResolvers<void>();
    let cancelled: unknown;
    const request = new Request('https://example.test/products', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>(
        {
          start(source) {
            source.enqueue(new TextEncoder().encode('partial'));
          },
          pull() {
            secondRead.resolve();
          },
          cancel(reason) {
            cancelled = reason;
          },
        },
        { highWaterMark: 0 },
      ),
      duplex: 'half',
      signal: controller.signal,
    } as RequestInit);
    const fetchData = rstest
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null));
    const proxy = createDataClient('products', identity, { fetch: fetchData });
    const action = proxy.action({ request });
    await Promise.race([secondRead.promise, action]);
    controller.abort(new Error('superseded'));
    await expect(action).rejects.toThrow('superseded');
    expect(cancelled).toBeInstanceOf(Error);
    expect(fetchData).not.toHaveBeenCalled();
  });

  it('sends a multipart action body from its source, not a JavaScript copy', () =>
    Effect.gen(function* () {
      const form = new FormData();
      form.set('name', 'tractor');
      form.set('photo', new File(['x'.repeat(4096)], 'photo.jpg'));
      const request = new Request('https://example.test/products', {
        method: 'POST',
        body: form,
      });
      const blob = rstest.spyOn(request, 'blob');
      let sent: Request | undefined;
      const proxy = createDataClient('products', identity, {
        fetch: (async (input: Request) => {
          sent = input;
          return createDataResponse(
            await normalizeDataResult({ saved: true }),
            identity,
            { routeId: 'products', operation: 'action' },
          );
        }) as typeof fetch,
      });
      const actual2 = yield* Effect.promise(() => proxy.action({ request }));
      expect(actual2).toMatchObject({
        kind: 'success',
        value: { saved: true },
      });
      expect(blob).toHaveBeenCalledTimes(1);
      const received = yield* Effect.promise(() => sent!.formData());
      expect(received.get('name')).toBe('tractor');
      expect((received.get('photo') as File).size).toBe(4096);
    }).pipe(Effect.runPromise));

  it('stops waiting for a multipart action body when the request aborts', async () => {
    const controller = new AbortController();
    const form = new FormData();
    form.set('photo', new File(['x'], 'photo.jpg'));
    const request = new Request('https://example.test/products', {
      method: 'POST',
      body: form,
      signal: controller.signal,
    });
    const body = Promise.withResolvers<Blob>();
    const blob = rstest.spyOn(request, 'blob').mockReturnValue(body.promise);
    const fetchData = rstest
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null));
    const proxy = createDataClient('products', identity, { fetch: fetchData });
    const action = proxy.action({ request });
    expect(blob).toHaveBeenCalledTimes(1);
    controller.abort(new Error('superseded'));
    await expect(action).rejects.toThrow('superseded');
    expect(fetchData).not.toHaveBeenCalled();
    body.resolve(new Blob(['late upload']));
    await body.promise;
    expect(fetchData).not.toHaveBeenCalled();
  });

  it('releases the body of a response it rejects by content type', () =>
    Effect.gen(function* () {
      let cancelled: unknown;
      const response = new Response(
        new ReadableStream({
          cancel(reason) {
            cancelled = reason;
          },
        }),
        { status: 502, headers: { 'content-type': 'text/html' } },
      );
      yield* Effect.promise(() =>
        expect(readDataResponse(response, expected)).rejects.toThrow(
          /HTTP 502/,
        ),
      );
      expect(cancelled).toBeInstanceOf(Error);
    }).pipe(Effect.runPromise));

  it('does not accept a non-protocol server response or follow a native redirect itself', () =>
    Effect.gen(function* () {
      const forbidden = rstest
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('Forbidden', { status: 403 }));
      const proxy = createDataClient('products', identity, {
        fetch: forbidden,
      });
      yield* Effect.promise(() =>
        expect(proxy.loader({ request: input().request })).rejects.toThrow(
          /HTTP 403/,
        ),
      );
      expect(forbidden).toHaveBeenCalledTimes(1);
      const redirect = yield* Effect.promise(() =>
        normalizeDataResult(
          Response.redirect('https://other.test/target', 307),
        ),
      );
      const redirectFetch = rstest
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          createDataResponse(redirect, identity, expected),
        );
      const native = createDataClient('products', identity, {
        fetch: redirectFetch,
      });
      const actual2 = yield* Effect.promise(() =>
        native.loader({ request: input().request }),
      );
      expect(actual2).toEqual({
        kind: 'redirect',
        location: 'https://other.test/target',
        status: 307,
      });
      expect(redirectFetch).toHaveBeenCalledTimes(1);
    }).pipe(Effect.runPromise));

  it('preserves multipart file data and a caller abort after Fetch starts', async () => {
    const controller = new AbortController();
    const form = new FormData();
    form.set('name', 'tractor');
    form.set(
      'photo',
      new File([Uint8Array.of(1, 2, 3)], 'tractor.bin', {
        type: 'application/octet-stream',
      }),
    );
    const listening = Promise.withResolvers<void>();
    const proxy = createDataClient('products', identity, {
      fetch: (async (input, init) => {
        const request = input as Request;
        const sent = await request.formData();
        expect(sent.get('name')).toBe('tractor');
        const file = sent.get('photo') as File;
        expect(file.name).toBe('tractor.bin');
        expect(file.type).toBe('application/octet-stream');
        expect(Array.from(new Uint8Array(await file.arrayBuffer()))).toEqual([
          1, 2, 3,
        ]);
        expect(request.headers.get('x-csrf-token')).toBe('csrf');
        const response = Promise.withResolvers<Response>();
        init!.signal!.addEventListener(
          'abort',
          () => response.reject(init!.signal!.reason),
          { once: true },
        );
        listening.resolve();
        return response.promise;
      }) as typeof fetch,
    });
    const pending = proxy.action({
      request: new Request('https://example.test/products', {
        method: 'POST',
        body: form,
        headers: { 'x-csrf-token': 'csrf' },
        signal: controller.signal,
      }),
    });
    await Promise.race([listening.promise, pending]);
    controller.abort(new DOMException('cancelled form', 'AbortError'));
    await expect(pending).rejects.toThrow('cancelled form');
  });
});
