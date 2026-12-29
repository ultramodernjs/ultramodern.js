import { Transform } from 'node:stream';
import { initHooks } from '@modern-js/plugin/runtime';
import { storage } from '@modern-js/runtime-utils/node';
import React from 'react';
import {
  getInitialContext,
  setGlobalContext,
  setGlobalInternalRuntimeContext,
} from '../../../src/core/context';
import { renderStreaming as renderStreamingImpl } from '../../../src/core/server/stream';
import { renderString } from '../../../src/core/server/string';

const renderStreaming = (...args: Parameters<typeof renderStreamingImpl>) =>
  storage.run({}, () => renderStreamingImpl(...args));

const createOptions = (onError = rs.fn()) => {
  const runtimeContext = Object.assign(getInitialContext(false), {
    initialData: {},
    __i18nData__: {},
    ssrContext: {
      request: {
        params: {},
        query: {},
        pathname: '/',
        host: 'localhost',
        url: 'http://localhost/',
        headers: {},
      },
      response: { locals: {} },
      reporter: { sessionId: 'test' },
    },
  });
  return {
    resource: {
      entryName: 'main',
      htmlTemplate: '<html><head></head><body><!--<?- html ?>--></body></html>',
      routeManifest: {},
    },
    runtimeContext,
    config: {},
    onError,
    onTiming: rs.fn(),
  } as unknown as Parameters<typeof renderString>[2];
};

const installHooks = () => {
  setGlobalContext({ enableRsc: false });
  const hooks = initHooks<{}, ReturnType<typeof getInitialContext>>();
  setGlobalInternalRuntimeContext({ hooks });
  return hooks;
};

const passthrough = () =>
  new Transform({
    transform(chunk, _encoding, callback) {
      callback(null, chunk);
    },
  });

test.each([
  ['stream', 'shell'],
  ['string', 'shell'],
  ['stream', 'suspense'],
  ['string', 'suspense'],
])(
  'static %s rendering rejects React %s errors and ends the lifecycle once',
  (mode, stage) => {
    const hooks = installHooks();
    const terminal = rs.fn();
    hooks.extendStreamSSR.tap(() => ({ onTerminal: terminal }));
    hooks.extendStringSSRCollectors.tap(() => ({
      effect() {},
      onTerminal: terminal,
    }));
    const error = new Error('client retry required');
    const Article = (): never => {
      throw error;
    };
    const render = mode === 'stream' ? renderStreaming : renderString;
    return expect(
      render(
        new Request('http://localhost/en/blog/hello'),
        stage === 'shell' ? (
          <Article />
        ) : (
          <React.Suspense fallback="client-only">
            <Article />
          </React.Suspense>
        ),
        { ...createOptions(), staticGenerate: true },
      ),
    )
      .rejects.toBe(error)
      .then(() => {
        expect(terminal).toHaveBeenCalledExactlyOnceWith({
          status: 'error',
          error,
        });
      });
  },
);

test('a spoofed SSG header still permits live React shell fallback', () => {
  const hooks = installHooks();
  const terminal = rs.fn();
  hooks.extendStreamSSR.tap(() => ({ onTerminal: terminal }));
  const error = new Error('shell failed');
  const Article = (): never => {
    throw error;
  };
  return renderStreaming(
    new Request('http://localhost/', {
      headers: { 'x-modern-ssg-render': 'true' },
    }),
    <Article />,
    createOptions(),
  )
    .then(stream => new Response(stream).text())
    .then(html => {
      expect(html).toBe('<html><head></head><body></body></html>');
      expect(terminal).toHaveBeenCalledExactlyOnceWith({
        status: 'fallback',
        error,
      });
    });
});

test.each(['stream', 'string'])(
  'nested static %s HTML awaits Suspense content and keeps hydration data free of raw NUL bytes',
  mode => {
    installHooks();
    const options = createOptions();
    const url = 'http://localhost/en/blog/hello';
    Object.assign(options.runtimeContext.ssrContext!.request, {
      url,
      pathname: new URL(url).pathname,
    });
    options.runtimeContext.initialData = { value: 'before\0after' };
    options.resource.htmlTemplate =
      '<html><body><!--<?- html ?>--><!--<?- SSRDataScript ?>--></body></html>';
    const pending = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const Article = () => {
      started.resolve();
      React.use(pending.promise);
      return <h1>Article 🌍</h1>;
    };
    const render = mode === 'stream' ? renderStreaming : renderString;
    const rendering = render(
      new Request(url),
      <React.Suspense fallback="loading">
        <Article />
      </React.Suspense>,
      { ...options, staticGenerate: true },
    );
    return started.promise
      .then(() => {
        setImmediate(pending.resolve);
        return rendering.then(body => new Response(body).bytes());
      })
      .then(bytes => {
        expect(bytes.includes(0)).toBe(false);
        const html = new TextDecoder().decode(bytes);
        expect(html).toContain('<h1>Article 🌍</h1>');
        expect(html).not.toContain('loading');
        expect(html).toContain('window._SSR_DATA');
        expect(html).toContain('before\\u0000after');
        const payload = html
          .split('window._SSR_DATA = ')[1]!
          .split('</script>')[0]!;
        expect(JSON.parse(payload).context.request.pathname).toBe(
          '/en/blog/hello',
        );
      });
  },
);

test('string lifecycle receives original context and completes body before head/effects', async () => {
  const hooks = installHooks();
  const options = createOptions();
  const request = new Request('http://localhost/');
  const App = () => <main>body</main>;
  hooks.extendStringSSRCollectors.tap(({ render }) => {
    expect(render.runtimeContext).toBe(options.runtimeContext);
    expect(render.request).toBe(request);
    expect(render.resource).toBe(options.resource);
    expect(render.config).toBe(options.config);
    return {
      collect(root) {
        return root;
      },
      beforeReact() {},
      completedBody(html, { phase: _phase }) {
        return `${html}<p>completed</p>`;
      },
      getHeadData() {
        return {
          htmlAttributes: '',
          bodyAttributes: '',
          title: '<title>supplied</title>',
          base: '',
          link: '',
          meta: '',
          noscript: '',
          script: '',
          style: '',
        };
      },
      effect() {},
      onTerminal() {},
    };
  });
  const html = await renderString(request, <App />, options);
  expect(html).toContain('<title>supplied</title>');
  expect(html).toContain('<main>body</main><p>completed</p>');
});

test('string template observers retain the complete app and prior chunk edits', async () => {
  const hooks = installHooks();
  const options = createOptions();
  options.resource.htmlTemplate =
    '<html><head><!--<?- chunksMap.css ?>--></head><body><!--<?- html ?>--><!--<?- chunksMap.js ?>--><!--<?- SSRDataScript ?>--></body></html>';
  const seen: Array<{ name: string; template: string }> = [];
  hooks.extendStringSSRCollectors.tap(() => ({
    effect() {},
    transformTemplateChunk(chunk) {
      seen.push({ name: chunk.name, template: chunk.template });
      return { ...chunk, content: `<span>${chunk.name}</span>` };
    },
  }));
  const html = await renderString(
    new Request('http://localhost/'),
    <main>body</main>,
    options,
  );
  expect(seen.map(chunk => chunk.name)).toEqual(['scripts', 'styles', 'data']);
  for (const chunk of seen)
    expect(chunk.template).toContain('<main>body</main>');
  expect(seen[1]?.template).toContain('<span>scripts</span>');
  expect(seen[2]?.template).toContain('<span>styles</span>');
  expect(html).toContain('<span>data</span>');
});

test('string failures notify all collectors once and retain fallback effects', async () => {
  const hooks = installHooks();
  const terminal = rs.fn();
  const effect = rs.fn();
  hooks.extendStringSSRCollectors.tap(() => ({
    beforeReact() {
      throw new Error('setup failed');
    },
    effect,
    onTerminal: terminal,
  }));
  hooks.extendStringSSRCollectors.tap(() => ({ effect, onTerminal: terminal }));
  const options = createOptions();
  const html = await renderString(
    new Request('http://localhost/'),
    <p>unused</p>,
    options,
  );
  expect(html).toBe('<html><head></head><body></body></html>');
  expect(terminal).toHaveBeenCalledTimes(2);
  expect(terminal).toHaveBeenNthCalledWith(1, {
    status: 'fallback',
    error: expect.any(Error),
  });
  expect(effect).toHaveBeenCalledTimes(2);
  expect(options.onError).toHaveBeenCalledTimes(1);
});

test('effect rejection is a terminal error after successful React output', async () => {
  const hooks = installHooks();
  const terminal = rs.fn();
  hooks.extendStringSSRCollectors.tap(() => ({
    effect() {
      throw new Error('effect failed');
    },
    onTerminal: terminal,
  }));
  await expect(
    renderString(
      new Request('http://localhost/'),
      <p>body</p>,
      createOptions(),
    ),
  ).rejects.toThrow('effect failed');
  expect(terminal).toHaveBeenCalledExactlyOnceWith({
    status: 'error',
    error: expect.any(Error),
  });
});

test('Node processes legacy transforms before body transforms and completes delivered output', async () => {
  const hooks = installHooks();
  const options = createOptions();
  hooks.extendStreamSSR.tap(info => {
    expect(info.resource).toBe(options.resource);
    expect(info.config).toBe(options.config);
    return {};
  });
  const terminal = rs.fn();
  hooks.extendStreamSSR.tap(() => ({
    streamPhase: 'body',
    processStream(source) {
      return source.pipe(passthrough());
    },
    onTerminal: terminal,
  }));
  hooks.extendStreamSSR.tap(() => ({
    processStream(source) {
      return source.pipe(passthrough());
    },
  }));
  const stream = await renderStreaming(
    new Request('http://localhost/'),
    <p>α🌐body</p>,
    options,
  );
  expect(terminal).not.toHaveBeenCalled();
  expect(await new Response(stream).text()).toBe(
    '<html><head></head><body><p>α🌐body</p></body></html>',
  );
  expect(terminal).toHaveBeenCalledExactlyOnceWith({ status: 'complete' });
});

const rechunk = (size: number) =>
  new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      for (let start = 0; start < chunk.length; start += size)
        this.push(chunk.subarray(start, start + size));
      callback();
    },
  });

test('Node finds a shell marker split across chunks', async () => {
  const hooks = installHooks();
  hooks.extendStreamSSR.tap(() => ({ processStream: s => s.pipe(rechunk(1)) }));
  const stream = await renderStreaming(
    new Request('http://localhost/'),
    <p>α🌐body</p>,
    createOptions(),
  );
  expect(await new Response(stream).text()).toBe(
    '<html><head></head><body><p>α🌐body</p></body></html>',
  );
});

test('Node buffers a large completed shell in linear time', async () => {
  // A ~1 MB route completed at shell time stays inline in the shell (see
  // SHELL_PROGRESSIVE_CHUNK_SIZE), so the whole route is buffered before the
  // head is sealed. Rescanning the buffer per chunk copied ~chunks * size / 2
  // bytes (17 ms instead of 1.2 ms to the shell on a 1 MB route).
  const hooks = installHooks();
  hooks.extendStreamSSR.tap(() => ({
    processStream: s => s.pipe(rechunk(2048)),
  }));
  const content = 'Route content. '.repeat(70_000);
  const concat = rs.spyOn(Buffer, 'concat');
  const stream = await renderStreaming(
    new Request('http://localhost/'),
    <div id="app">
      <React.Suspense fallback="loading">
        <main>{content}</main>
      </React.Suspense>
    </div>,
    createOptions(),
  );
  const html = await new Response(stream).text();
  const copied = concat.mock.results.reduce(
    (total, result) => total + (result.value as Buffer).length,
    0,
  );
  concat.mockRestore();
  expect(html).toBe(
    `<html><head></head><body><div id="app"><!--$--><main>${content}</main><!--/$--></div></body></html>`,
  );
  // Linear buffering copies each byte a few times; the rescan copied ~270 MB.
  expect(copied).toBeLessThan(4 * content.length);
});

test('Node cancellation stops a suspended render and reports one cancellation', async () => {
  const hooks = installHooks();
  const terminal = rs.fn();
  hooks.extendStreamSSR.tap(() => ({ onTerminal: terminal }));
  const never = new Promise<never>(() => {});
  const Suspend = (): never => {
    throw never;
  };
  const options = createOptions();
  const stream = await renderStreaming(
    new Request('http://localhost/'),
    <React.Suspense fallback={<p>shell</p>}>
      <Suspend />
    </React.Suspense>,
    options,
  );
  const reader = stream.getReader();
  await reader.cancel('stop');
  expect(terminal).toHaveBeenCalledExactlyOnceWith({
    status: 'cancelled',
    reason: 'stop',
  });
  expect(options.onError).not.toHaveBeenCalled();
});

test('Node stream errors reject the delivered body and report once', async () => {
  const hooks = installHooks();
  const terminal = rs.fn();
  hooks.extendStreamSSR.tap(() => ({
    processStream(source) {
      return source.pipe(
        new Transform({
          transform(_chunk, _encoding, callback) {
            callback(new Error('transform failed'));
          },
        }),
      );
    },
    onTerminal: terminal,
  }));
  const options = createOptions();
  const stream = await renderStreaming(
    new Request('http://localhost/'),
    <p>body</p>,
    options,
  );
  await expect(new Response(stream).text()).rejects.toThrow('transform failed');
  expect(terminal).toHaveBeenCalledExactlyOnceWith({
    status: 'error',
    error: expect.any(Error),
  });
  expect(options.onError).toHaveBeenCalledTimes(1);
});

test('Node cancellation after shell awaits async transform destruction', async () => {
  const hooks = installHooks();
  const { promise: destroying, resolve: started } =
    Promise.withResolvers<void>();
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  const destroy = rs.fn((_error, callback) => {
    started();
    gate.then(() => callback());
  });
  hooks.extendStreamSSR.tap(() => ({
    processStream(source) {
      return source.pipe(
        new Transform({
          transform(chunk, _encoding, callback) {
            callback(null, chunk);
          },
          destroy,
        }),
      );
    },
  }));
  const never = new Promise<never>(() => {});
  const Suspend = (): never => {
    throw never;
  };
  const stream = await renderStreaming(
    new Request('http://localhost/'),
    <div>
      <p>shell</p>
      <React.Suspense fallback={<p>waiting</p>}>
        <Suspend />
      </React.Suspense>
    </div>,
    createOptions(),
  );
  const reader = stream.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(
    '<p>shell</p>',
  );
  let settled = false;
  const cancellation = reader.cancel('stop').then(() => {
    settled = true;
  });
  await destroying;
  expect(settled).toBe(false);
  release();
  await cancellation;
  expect(destroy).toHaveBeenCalledTimes(1);
});

test('legacy stream extenders are initialized with the root element before React renders', async () => {
  const hooks = installHooks();
  const init = rs.fn();
  hooks.extendStreamSSR.tap(() => ({
    init,
    processStream: source => source.pipe(passthrough()),
  }));
  const stream = await renderStreaming(
    new Request('http://localhost/'),
    <p>body</p>,
    createOptions(),
  );
  expect(await new Response(stream).text()).toContain('<p>body</p>');
  expect(init).toHaveBeenCalledExactlyOnceWith({
    rootElement: expect.anything(),
    forceStream2String: false,
  });
});

test('response transforms observe the assembled Node document before terminal completion', async () => {
  const hooks = installHooks();
  const terminal = rs.fn();
  let response = '';
  hooks.extendStreamSSR.tap(() => ({
    onTerminal: terminal,
    processResponseStream(source) {
      const decoder = new TextDecoder();
      return source.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            expect(terminal).not.toHaveBeenCalled();
            response += decoder.decode(chunk, { stream: true });
            controller.enqueue(chunk);
          },
        }),
      );
    },
  }));
  const stream = await renderStreaming(
    new Request('http://localhost/'),
    <main>response</main>,
    createOptions(),
  );
  expect(await new Response(stream).text()).toBe(response);
  expect(response).toContain('<html><head>');
  expect(response).toContain('<body><main>response</main></body></html>');
  expect(terminal).toHaveBeenCalledExactlyOnceWith({ status: 'complete' });
});
