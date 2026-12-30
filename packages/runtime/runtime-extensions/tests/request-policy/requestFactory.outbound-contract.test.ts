import { createClient as createServerClient } from '@modern-js/runtime-extensions/request-policy';
import { createClient as createBrowserClient } from '@modern-js/runtime-extensions/request-policy/client';
import { storage } from '@modern-js/runtime-utils/node';
import { Effect } from 'effect';
import {
  BFF_ENVELOPE_HEADER,
  BFF_OPERATION_CONTEXT_DETAIL_HEADER,
  BFF_OPERATION_CONTEXT_HEADER,
  type TransportTarget,
} from '../../src/request-policy/types';

const ACCEPT_HEADER = 'application/json,*/*;q=0.8';
const REQUEST_PATH = '/api/widgets';
const PORT = 8080;
const SERVER_URL = `http://127.0.0.1:${PORT}${REQUEST_PATH}`;
const PRODUCER_URL = `https://producer.example${REQUEST_PATH}`;
const CONSUMER_ORIGIN = 'https://consumer.example';
const INCOMING_TRACEPARENT =
  '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const OPERATION_TRACEPARENT =
  '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01';

type HeaderMap = Record<string, string>;

const parseHeader = (value: string | undefined) => {
  if (value === undefined) throw new Error('Missing JSON header');
  return JSON.parse(value);
};

const createHarness = (
  target: TransportTarget,
  incomingHeaders: HeaderMap = {},
) => {
  const request = rs.fn(
    (_requestPath: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(new Response(JSON.stringify({ ok: true }))),
  );

  rs.spyOn(storage, 'useContext').mockReturnValue({ headers: incomingHeaders });
  const requestFactory =
    target === 'server' ? createServerClient() : createBrowserClient();

  const outbound = () => {
    expect(request).toHaveBeenCalledTimes(1);
    const call = request.mock.calls[0];
    const init = call?.[1];
    if (
      call === undefined ||
      init?.headers === undefined ||
      Array.isArray(init.headers) ||
      init.headers instanceof Headers
    )
      throw new Error('Expected outbound header record');
    return { url: call[0], init, headers: init.headers };
  };
  return { request, requestFactory, outbound };
};

describe('requestFactory outbound request contract', () => {
  test('browser GET drops the caller body, canonicalizes accept and withholds the incoming traceparent', () =>
    Effect.gen(function* () {
      const { request, requestFactory, outbound } = createHarness('browser', {
        traceparent: INCOMING_TRACEPARENT,
      });
      requestFactory.configure({ request });

      const send = requestFactory.createRequest({
        path: REQUEST_PATH,
        method: 'GET',
        port: PORT,
      });
      yield* Effect.promise(() =>
        send({
          body: 'drop-me',
          headers: { Accept: 'application/problem+json' },
        }),
      );

      const { url, init, headers } = outbound();
      expect(String(url)).toBe(REQUEST_PATH);
      expect(init.method).toBe('GET');
      expect(init.body).toBeUndefined();
      expect(headers['accept']).toBe(ACCEPT_HEADER);
      expect(
        Object.keys(headers).filter(key => key.toLowerCase() === 'accept'),
      ).toEqual(['accept']);
      expect(headers['traceparent']).toBeUndefined();
    }).pipe(Effect.runPromise));

  test('server POST keeps the caller body and propagates the incoming traceparent', () =>
    Effect.gen(function* () {
      const { request, requestFactory, outbound } = createHarness('server', {
        traceparent: INCOMING_TRACEPARENT,
      });
      requestFactory.configure({ request });

      const send = requestFactory.createRequest({
        path: REQUEST_PATH,
        method: 'POST',
        port: PORT,
      });
      yield* Effect.promise(() => send({ body: 'keep-me' }));

      const { url, init, headers } = outbound();
      expect(String(url)).toBe(SERVER_URL);
      expect(init.method).toBe('POST');
      expect(init.body).toBe('keep-me');
      expect(headers['traceparent']).toBe(INCOMING_TRACEPARENT);
    }).pipe(Effect.runPromise));

  test('secured producer request emits the cross-origin envelope and operation context', () =>
    Effect.gen(function* () {
      const requestId = 'producer-checkout';
      const { request, requestFactory, outbound } = createHarness('server', {
        origin: CONSUMER_ORIGIN,
      });

      requestFactory.configure({
        request,
        requestId,
        setDomain: () => 'https://producer.example',
        requireEnvelope: true,
        allowCrossOriginEnvelope: true,
        operationContract: {
          enabled: true,
          requireSchemaHash: true,
          requireOperationVersion: true,
        },
      });

      const send = requestFactory.createRequest({
        path: REQUEST_PATH,
        method: 'POST',
        port: PORT,
        requestId,
        operationContext: {
          operationId: 'create-widget',
          routePath: REQUEST_PATH,
          method: 'POST',
          schemaHash: 'sha256:create-widget',
          operationVersion: 3,
          traceparent: OPERATION_TRACEPARENT,
        },
      });
      yield* Effect.promise(() => send({ body: 'keep-me' }));

      const { url, headers } = outbound();
      expect(String(url)).toBe(PRODUCER_URL);
      expect(headers['traceparent']).toBe(OPERATION_TRACEPARENT);
      expect(headers[BFF_OPERATION_CONTEXT_HEADER]).toBe(
        'producer-checkout:create-widget',
      );
      expect(parseHeader(headers[BFF_ENVELOPE_HEADER])).toMatchObject({
        requestId,
        target: 'server',
        sourceOrigin: CONSUMER_ORIGIN,
        targetOrigin: 'https://producer.example',
        traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        spanId: 'bbbbbbbbbbbbbbbb',
      });
      expect(
        parseHeader(headers[BFF_OPERATION_CONTEXT_DETAIL_HEADER]),
      ).toMatchObject({
        operationId: 'producer-checkout:create-widget',
        schemaHash: 'sha256:create-widget',
        operationVersion: 3,
      });
    }).pipe(Effect.runPromise));

  test('forwards only allowlisted and server-derived identity headers', () =>
    Effect.gen(function* () {
      const requestId = 'producer-input-params-identity';
      const { request, requestFactory, outbound } = createHarness('server', {
        'x-tenant-id': 'tenant-server',
        'x-subject-id': 'subject-server',
        'x-forwarded-feature': 'feature-server',
        'x-private-incoming': 'must-not-forward',
      });

      requestFactory.configure({
        request,
        requestId,
        allowedHeaders: ['x-forwarded-feature'],
        operationContract: { enabled: false },
        requireEnvelope: false,
        setDomain: () => 'https://producer.example',
      });

      const send = requestFactory.createRequest({
        path: REQUEST_PATH,
        method: 'POST',
        port: PORT,
        httpMethodDecider: 'inputParams',
        requestId,
      });
      yield* Effect.promise(() => send('widget'));

      const headers = outbound().headers;
      expect(headers).toMatchObject({
        'x-tenant-id': 'tenant-server',
        'x-subject-id': 'subject-server',
        'x-forwarded-feature': 'feature-server',
      });
      expect(headers['x-private-incoming']).toBeUndefined();
    }).pipe(Effect.runPromise));

  test('uploader sends the file as form data under the same header policy', () =>
    Effect.gen(function* () {
      const requestId = 'producer-uploader-identity';
      const { request, requestFactory, outbound } = createHarness('server', {
        origin: CONSUMER_ORIGIN,
        'x-tenant-id': 'tenant-server',
        'x-private-incoming': 'must-not-forward',
      });

      requestFactory.configure({
        request,
        requestId,
        operationContract: { enabled: false },
        requireEnvelope: false,
        setDomain: () => 'https://producer.example',
      });

      const upload = requestFactory.createUploader({
        path: REQUEST_PATH,
        requestId,
      });
      yield* Effect.promise(() =>
        upload({
          files: {
            file: new File(['widget'], 'widget.txt', { type: 'text/plain' }),
          },
        }),
      );

      const { init, headers } = outbound();
      expect(init.method).toBe('POST');
      expect(init.body).toBeInstanceOf(FormData);
      if (!(init.body instanceof FormData))
        throw new Error('Expected form data');
      const uploaded = init.body.get('file');
      if (!(uploaded instanceof File))
        throw new Error('Expected uploaded file');
      expect(uploaded.name).toBe('widget.txt');
      const actual = yield* Effect.promise(() => uploaded.text());
      expect(actual).toBe('widget');
      expect(headers['x-tenant-id']).toBe('tenant-server');
      expect(headers['x-private-incoming']).toBeUndefined();
    }).pipe(Effect.runPromise));

  test('resolved headers replace caller and incoming values without injecting unlisted ones', () =>
    Effect.gen(function* () {
      const resolveHeaders = rs.fn(() => ({
        AUTHORIZATION: 'Bearer resolved',
        'x-injected': 'must-not-forward',
      }));
      const { request, requestFactory, outbound } = createHarness('server', {
        Authorization: 'Bearer incoming',
      });

      requestFactory.configure({
        request,
        allowedHeaders: ['authorization'],
        resolveHeaders,
      });

      const send = requestFactory.createRequest({
        path: REQUEST_PATH,
        method: 'GET',
        port: PORT,
      });
      yield* Effect.promise(() =>
        send({ headers: { Authorization: 'Bearer caller' } }),
      );

      expect(resolveHeaders).toHaveBeenCalledWith(
        expect.objectContaining({
          incomingHeaders: { authorization: 'Bearer incoming' },
        }),
      );
      const headers = outbound().headers;
      expect(headers['authorization']).toBe('Bearer resolved');
      expect(headers['x-injected']).toBeUndefined();
      expect(
        Object.keys(headers).filter(
          key => key.toLowerCase() === 'authorization',
        ),
      ).toEqual(['authorization']);
    }).pipe(Effect.runPromise));

  test('reconfiguration drops an omitted header and envelope policy', () =>
    Effect.gen(function* () {
      const resolveHeaders = rs.fn(() => ({ authorization: 'Bearer stale' }));
      const { request, requestFactory, outbound } = createHarness('server', {
        authorization: 'Bearer incoming',
      });

      requestFactory.configure({
        request,
        allowedHeaders: ['authorization'],
        resolveHeaders,
        requireEnvelope: true,
        identityBinding: {
          enabled: true,
          strict: false,
          protectedHeaders: ['x-user-id'],
          deriveHeaders: () => ({ 'x-user-id': 'stale-user' }),
        },
      });
      requestFactory.configure({
        request,
      });

      const send = requestFactory.createRequest({
        path: REQUEST_PATH,
        method: 'GET',
        port: PORT,
      });
      yield* Effect.promise(() => send());

      expect(resolveHeaders).not.toHaveBeenCalled();
      expect(outbound().headers).toEqual({
        accept: ACCEPT_HEADER,
      });
    }).pipe(Effect.runPromise));
});
