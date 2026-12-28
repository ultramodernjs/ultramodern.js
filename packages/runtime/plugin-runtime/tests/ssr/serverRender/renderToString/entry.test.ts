import vm from 'node:vm';
import { RenderLevel } from '../../../../src/core/constants';
import { getInitialContext } from '../../../../src/core/context';
import { getMonitors } from '../../../../src/core/context/monitors';
import { SSRDataCollector } from '../../../../src/core/server/string/ssrData';

const createScripts = (options?: {
  useJsonScript?: boolean;
  nonce?: string;
  unsafeHeaders?: string[];
}) => {
  const chunkSet = {
    renderLevel: RenderLevel.SERVER_RENDER,
    ssrScripts: '',
    jsChunk: '',
    cssChunk: '',
  };

  const request = new Request('http://localhost/');
  const monitors = getMonitors();
  const runtimeContext = {
    ...getInitialContext(false),
    initialData: { name: 'modern.js' },
    __i18nData__: {},
  };

  const collector = new SSRDataCollector({
    runtimeContext,
    request,
    chunkSet,
    ssrContext: {
      baseUrl: '/',
      response: runtimeContext.requestContext.response,
      loaderContext: new Map(),
      htmlModifiers: [],
      onError: rstest.fn(),
      onTiming: monitors.timing,
      request: {
        raw: request,
        params: {},
        query: {},
        pathname: '/',
        host: 'localhost',
        url: 'http://localhost/',
        headers: {
          authorization: 'Bearer secret',
          cookie: 'sid=abc',
          'x-request-id': 'req-1',
          'x-internal-secret': 'hidden',
        },
      },
      reporter: {
        sessionId: 'session-1',
        init: rstest.fn(),
        reportError: monitors.error,
        reportInfo: monitors.info,
        reportWarn: monitors.warn,
        reportTiming: monitors.timing,
      },
    },
    ssrConfig:
      options?.unsafeHeaders === undefined
        ? {}
        : { unsafeHeaders: options.unsafeHeaders },
    ...(options?.nonce === undefined ? {} : { nonce: options.nonce }),
    ...(options?.useJsonScript === undefined
      ? {}
      : { useJsonScript: options.useJsonScript }),
  });

  collector.effect();
  return chunkSet.ssrScripts;
};

const parseScripts = (html: string) =>
  [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gu)].map(
    ([, attributes = '', body = '']) => ({
      attributes: Object.fromEntries(
        [...attributes.matchAll(/([\w-]+)="([^"]*)"/gu)].map(
          ([, key, value]) => [key, value],
        ),
      ),
      body,
    }),
  );

const executeScripts = (html: string) => {
  const browser: Pick<Window, '_SSR_DATA'> = {};
  const context = vm.createContext({ window: browser });
  for (const script of parseScripts(html)) {
    vm.runInContext(script.body, context);
  }
  if (browser._SSR_DATA?.context === undefined)
    throw new Error('Missing SSR data context');
  return browser._SSR_DATA;
};

describe('SSR data script generation', () => {
  it('should inject json script correctly', () => {
    const scripts = parseScripts(createScripts({ useJsonScript: true }));

    expect(scripts).toHaveLength(1);
    expect(scripts[0]?.attributes).toEqual({
      id: '__MODERN_SSR_DATA__',
      type: 'application/json',
    });
    expect(JSON.parse(scripts[0]?.body ?? '')).toMatchObject({
      data: { initialData: { name: 'modern.js' }, i18nData: {} },
      mode: 'string',
      renderLevel: RenderLevel.SERVER_RENDER,
    });
  });

  it.each([
    { name: 'without a nonce', options: {}, attributes: {} },
    {
      name: 'with a nonce',
      options: { nonce: 'test-nonce' },
      attributes: { nonce: 'test-nonce' },
    },
  ])('should inject an executable inline script $name', entry => {
    const html = createScripts(entry.options);
    expect(parseScripts(html)[0]?.attributes).toEqual(entry.attributes);
    expect(executeScripts(html)).toMatchObject({
      data: { initialData: { name: 'modern.js' }, i18nData: {} },
      context: {
        request: {
          host: 'localhost',
          params: {},
          pathname: '/',
          query: {},
          url: 'http://localhost/',
        },
        reporter: { sessionId: 'session-1' },
      },
      mode: 'string',
      renderLevel: RenderLevel.SERVER_RENDER,
    });
  });

  it('should strip denylisted headers from serialized SSR payload', () => {
    const payload = executeScripts(
      createScripts({ unsafeHeaders: ['x-request-id'] }),
    );
    expect(payload.context?.request.headers).toEqual({
      'x-request-id': 'req-1',
    });
  });
});
