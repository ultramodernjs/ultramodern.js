import {
  type CloudflareExecutionContext,
  type CloudflareWorkerRequestHandlerOptions,
  isCloudflareWorkerRequestHandlerOptions,
} from '@modern-js/app-tools-extensions/cloudflare/worker-options';
import { Effect } from 'effect';
import { bundleWorkerRuntime } from '../../src/cloudflare/worker-entry';

type Bindings = {
  token: string;
  ASSETS: { fetch(request: Request): Promise<Response> };
};
type WorkerOptions = CloudflareWorkerRequestHandlerOptions<Bindings>;
type Worker = {
  fetch(
    request: Request,
    env?: Bindings,
    context?: CloudflareExecutionContext,
  ): Promise<Response>;
};
type Form = 'request-handler' | 'flight' | 'fetch-export';
const forms: Form[] = ['request-handler', 'flight', 'fetch-export'];
const route = {
  urlPath: '/',
  entryName: 'main',
  entryPath: 'html/main/index.html',
  isSSR: true,
  worker: 'worker/main.js',
};
let templateSource: string;

beforeAll(() =>
  Effect.gen(function* () {
    templateSource = yield* Effect.promise(() => bundleWorkerRuntime());
  }).pipe(Effect.runPromise),
);

function emittedWorker(module: Record<string, unknown>): Worker {
  const manifest = {
    routeSpec: { routes: [route] },
    resources: {
      html: {
        [route.entryPath]: '<html><head></head><body>embedded</body></html>',
      },
      routeManifest: JSON.stringify({ token: 'embedded', routeAssets: {} }),
      loadableStats: JSON.stringify({ token: 'embedded' }),
    },
    rendererIdentities: {
      main: {
        renderer: 'react',
        appId: 'worker-bindings-fixture',
        entryName: 'main',
        protocolVersion: 1,
        buildId: 'fixture-build',
      },
    },
  };
  return new Function(
    'manifest',
    'loaders',
    `${templateSource}\nreturn modernWorkerRuntime.createWorkerRuntime(manifest, loaders).worker;`,
  )(manifest, { [route.worker]: async () => module }) as Worker;
}

function bindings(token: string): Bindings {
  return {
    token,
    ASSETS: {
      async fetch(request) {
        throw new Error(`Rendering read an asset: ${request.url}`);
      },
    },
  };
}

function executionContext() {
  const tasks: Promise<unknown>[] = [];
  let passThroughCalls = 0;
  const context: CloudflareExecutionContext = {
    waitUntil(promise) {
      expect(this).toBe(context);
      tasks.push(promise);
    },
    passThroughOnException() {
      expect(this).toBe(context);
      passThroughCalls += 1;
    },
  };
  return { context, tasks, passThroughCalls: () => passThroughCalls };
}

function request(token: string, form: Form, signal?: AbortSignal) {
  return new Request(`https://worker.example/?request=${token}`, {
    method: 'POST',
    headers: {
      cookie: `request=${token}`,
      'x-private-request': token,
      ...(form === 'flight' ? { 'x-rsc-tree': '1' } : {}),
    },
    body: `body:${token}`,
    ...(signal === undefined ? {} : { signal }),
  });
}

function moduleFor(
  form: Form,
  handler: (
    request: Request,
    options: WorkerOptions | undefined,
    env: Bindings | undefined,
    context: CloudflareExecutionContext | undefined,
  ) => Promise<Response>,
) {
  if (form === 'fetch-export') {
    return {
      default: {
        fetch: (
          request: Request,
          env?: Bindings,
          context?: CloudflareExecutionContext,
        ) => handler(request, undefined, env, context),
      },
    };
  }
  return {
    [form === 'flight' ? 'rscPayloadHandler' : 'requestHandler']: (
      request: Request,
      options: WorkerOptions,
    ) =>
      handler(
        request,
        options,
        options.platform.bindings,
        options.executionContext,
      ),
  };
}

it.each(forms)(
  'isolates overlapping %s requests and retains native bindings across awaits',
  form =>
    Effect.gen(function* () {
      const createFixture = (token: string) => ({
        token,
        env: bindings(token),
        ...executionContext(),
        request: request(token, form),
        entered: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
      });
      const fixtures = [
        createFixture('first'),
        createFixture('second'),
      ] as const;
      const received: WorkerOptions[] = [];
      const worker = emittedWorker(
        moduleFor(form, async (receivedRequest, options, env, context) => {
          const fixture = fixtures.find(
            item => item.request === receivedRequest,
          );
          if (fixture === undefined)
            throw new Error('Worker replaced the native Request');
          expect(env).toBe(fixture.env);
          expect(context).toBe(fixture.context);
          expect(receivedRequest.signal).toBe(fixture.request.signal);
          expect(receivedRequest.bodyUsed).toBe(false);
          if (options !== undefined) {
            expect(isCloudflareWorkerRequestHandlerOptions(options)).toBe(true);
            received.push(options);
            expect(options.platform.kind).toBe('worker');
            expect(options.params).toEqual({});
            expect(options.config).toEqual({});
            expect(options.resource.entryName).toBe('main');
            const { routeManifest, loadableStats } = options.resource;
            expect(routeManifest['token']).toBe('embedded');
            expect(loadableStats['token']).toBe('embedded');
            routeManifest['token'] = fixture.token;
            loadableStats['token'] = fixture.token;
            if (form === 'flight')
              expect(options.resource).not.toHaveProperty('htmlTemplate');
            else expect(options.resource.htmlTemplate).toContain('embedded');
            options.loaderContext.set('private-request', fixture.token);
          }
          fixture.entered.resolve();
          await fixture.release.promise;
          expect(env).toBe(fixture.env);
          expect(context).toBe(fixture.context);
          if (options !== undefined) {
            expect(options.platform.bindings).toBe(fixture.env);
            expect(options.executionContext).toBe(fixture.context);
            expect(options.loaderContext.get('private-request')).toBe(
              fixture.token,
            );
          }
          context?.waitUntil(Promise.resolve(fixture.token));
          context?.passThroughOnException();
          const headers = new Headers({
            'content-type':
              form === 'flight' ? 'text/x-component' : 'text/plain',
            'x-private-response':
              receivedRequest.headers.get('x-private-request') ?? '',
          });
          headers.append('set-cookie', `first=${fixture.token}; Path=/`);
          headers.append('set-cookie', `second=${fixture.token}; Path=/`);
          return new Response(await receivedRequest.text(), {
            status: 202,
            headers,
          });
        }),
      );
      const send = (fixture: (typeof fixtures)[number]) =>
        worker.fetch(fixture.request, fixture.env, fixture.context);
      const pending = [send(fixtures[0]), send(fixtures[1])] as const;
      yield* Effect.promise(() =>
        Promise.all(fixtures.map(fixture => fixture.entered.promise)),
      );
      fixtures[1].release.resolve();
      const second = yield* Effect.promise(() => pending[1]);
      fixtures[0].release.resolve();
      const first = yield* Effect.promise(() => pending[0]);
      for (const [fixture, response] of [
        [fixtures[0], first],
        [fixtures[1], second],
      ] as const) {
        expect(response.status).toBe(202);
        expect(response.headers.get('x-private-response')).toBe(fixture.token);
        expect(response.headers.getSetCookie()).toEqual([
          `first=${fixture.token}; Path=/`,
          `second=${fixture.token}; Path=/`,
        ]);
        expect(yield* Effect.promise(() => response.text())).toBe(
          `body:${fixture.token}`,
        );
        yield* Effect.promise(() =>
          expect(Promise.all(fixture.tasks)).resolves.toEqual([fixture.token]),
        );
        expect(fixture.passThroughCalls()).toBe(1);
      }
      if (form !== 'fetch-export') {
        if (received[0] === undefined || received[1] === undefined)
          throw new Error('Expected both worker options');
        expect(received[0]).not.toBe(received[1]);
        expect(received[0].platform).not.toBe(received[1].platform);
        expect(received[0].loaderContext).not.toBe(received[1].loaderContext);
        expect(received[0].locals).not.toBe(received[1].locals);
      }
    }).pipe(Effect.runPromise),
);

it.each(forms)(
  'keeps the %s producer unread until consumption and cleans up once on cancellation',
  form =>
    Effect.gen(function* () {
      let pulls = 0;
      const cleanupReasons: unknown[] = [];
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls += 1;
            controller.enqueue(new TextEncoder().encode('native shell'));
          },
          cancel(reason) {
            cleanupReasons.push(reason);
          },
        },
        { highWaterMark: 0 },
      );
      const worker = emittedWorker(
        moduleFor(
          form,
          async () =>
            new Response(body, {
              status: 202,
              statusText: 'Native pending response',
              headers: {
                'content-type':
                  form === 'flight' ? 'text/x-component' : 'text/plain',
              },
            }),
        ),
      );
      const response = yield* Effect.promise(() =>
        worker.fetch(request('cancel', form), bindings('cancel')),
      );
      expect(response.body).toBe(body);
      expect(response.body?.locked).toBe(false);
      expect(pulls).toBe(0);
      expect(response.status).toBe(202);
      expect(response.statusText).toBe('Native pending response');
      const reader = response.body?.getReader();
      if (reader === undefined)
        throw new Error('Native response body is absent');
      expect(
        new TextDecoder().decode(
          (yield* Effect.promise(() => reader.read())).value,
        ),
      ).toBe('native shell');
      expect(pulls).toBe(1);
      const reason = new Error('native consumer cancellation');
      yield* Effect.promise(() => reader.cancel(reason));
      reader.releaseLock();
      yield* Effect.promise(() =>
        Promise.resolve(response.body?.cancel(reason)),
      );
      expect(cleanupReasons).toEqual([reason]);
      expect(pulls).toBe(1);
    }).pipe(Effect.runPromise),
);

it.each(forms)('preserves the %s request abort during deferred work', form =>
  Effect.gen(function* () {
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    let cleanups = 0;
    const worker = emittedWorker(
      moduleFor(form, async receivedRequest => {
        const pending = Promise.withResolvers<Response>();
        const abort = () => pending.reject(receivedRequest.signal.reason);
        receivedRequest.signal.addEventListener('abort', abort, { once: true });
        entered.resolve();
        try {
          return await pending.promise;
        } finally {
          receivedRequest.signal.removeEventListener('abort', abort);
          cleanups += 1;
        }
      }),
    );
    const pending = worker.fetch(
      request('abort', form, controller.signal),
      bindings('abort'),
    );
    yield* Effect.promise(() => entered.promise);
    const reason = new Error('abort deferred producer');
    const rejected = expect(pending).rejects.toBe(reason);
    controller.abort(reason);
    yield* Effect.promise(() => rejected);
    expect(cleanups).toBe(1);
  }).pipe(Effect.runPromise),
);

it.each(['request-handler', 'flight'] as const)(
  'keeps omitted %s bindings and context absent',
  form =>
    Effect.gen(function* () {
      const worker = emittedWorker(
        moduleFor(form, async (_request, options) => {
          expect(options?.platform.kind).toBe('worker');
          expect(options?.platform).toHaveProperty('bindings', undefined);
          expect(options).toHaveProperty('executionContext', undefined);
          if (options === undefined)
            throw new Error('Manifest options are absent');
          expect(isCloudflareWorkerRequestHandlerOptions(options)).toBe(true);
          return new Response('direct invocation');
        }),
      );
      const response = yield* Effect.promise(() =>
        worker.fetch(request('direct', form)),
      );
      expect(yield* Effect.promise(() => response.text())).toBe(
        'direct invocation',
      );
    }).pipe(Effect.runPromise),
);

it('rejects missing or malformed worker additions when narrowing native options', () =>
  Effect.gen(function* () {
    const worker = emittedWorker(
      moduleFor('request-handler', async (_request, options) => {
        if (options === undefined)
          throw new Error('Manifest options are absent');
        const { platform: _platform, ...missingPlatform } = options;
        const { executionContext: _context, ...missingContext } = options;
        expect(isCloudflareWorkerRequestHandlerOptions(missingPlatform)).toBe(
          false,
        );
        expect(isCloudflareWorkerRequestHandlerOptions(missingContext)).toBe(
          false,
        );
        for (const platform of [
          null,
          'worker',
          { kind: 'node', bindings: {} },
          { kind: 'worker' },
          { kind: 'worker', bindings: null },
          { kind: 'worker', bindings: [] },
          { kind: 'worker', bindings: 'native' },
        ]) {
          const malformed = { ...options, platform };
          expect(isCloudflareWorkerRequestHandlerOptions(malformed)).toBe(
            false,
          );
        }
        for (const executionContext of [
          null,
          'context',
          {},
          { waitUntil() {} },
          { waitUntil: true, passThroughOnException() {} },
          { waitUntil() {}, passThroughOnException: true },
        ]) {
          const malformed = { ...options, executionContext };
          expect(isCloudflareWorkerRequestHandlerOptions(malformed)).toBe(
            false,
          );
        }
        return new Response('narrowed native options');
      }),
    );
    expect(
      (yield* Effect.promise(() =>
        worker.fetch(request('narrow', 'request-handler'), bindings('narrow')),
      )).status,
    ).toBe(200);
  }).pipe(Effect.runPromise));
