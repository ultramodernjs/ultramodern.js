import { createContext, runInContext } from 'node:vm';
import { ROUTER_DATA_JSON_ID } from '../../src/core/constants';
import {
  createModernInline,
  runRouterDataFnStr,
  runWindowFnStr,
} from '../../src/router/runtime/constants';

function bootstrap(json?: string, inline?: object) {
  const reportError = rstest.fn();
  const document: {
    getElementById(id: string): { textContent: string } | null;
    currentScript: { getAttribute(name: string): string | null } | null;
  } = {
    getElementById: (id: string) =>
      id === ROUTER_DATA_JSON_ID && json !== undefined
        ? { textContent: json }
        : null,
    currentScript: null,
  };
  const context = createContext({ document, reportError });
  runInContext('window = globalThis', context);
  if (inline !== undefined) context['_ROUTER_DATA'] = inline;
  runInContext(createModernInline(ROUTER_DATA_JSON_ID), context);
  function run(script: string, name: string, args: unknown[]) {
    const attributes = new Map([
      ['data-fn-name', name],
      ['data-fn-args', JSON.stringify(args)],
    ]);
    document.currentScript = {
      getAttribute: attribute => attributes.get(attribute) ?? null,
    };
    try {
      runInContext(script, context);
    } finally {
      document.currentScript = null;
    }
  }
  return {
    reportError,
    read: (expression: string): unknown => runInContext(expression, context),
    merge: (route: string, manifest: unknown[]) =>
      run(runWindowFnStr, 'mergeLoaderData', [route, manifest]),
    resolve: (...args: unknown[]) => run(runRouterDataFnStr, 'r', args),
    run,
  };
}

const pending = (route: string, key: string) => ({
  key,
  routerDataFnName: 's',
  routerDataFnArgs: [JSON.stringify(route), JSON.stringify(key)],
});

test('preserves the inline payload and keeps pending keys separate from function properties', () => {
  const route = { visible: 0 };
  const initial = { loaderData: { name: route }, errors: null };
  const browser = bootstrap(undefined, initial);
  browser.merge('name', [pending('name', 'length'), pending('name', 'call')]);
  expect(browser.read('_ROUTER_DATA')).toBe(initial);
  expect(browser.read('_ROUTER_DATA.loaderData.name')).toBe(route);
  expect(route.visible).toBe(0);
  const first = browser.read('_ROUTER_DATA.loaderData.name.length');
  const second = browser.read('_ROUTER_DATA.loaderData.name.call');
  browser.resolve('name', 'call', null, { message: 'second' });
  browser.resolve('name', 'length', false);
  browser.resolve('name', 'length', true);
  browser.merge('name', [pending('name', 'length')]);
  expect(browser.read('_ROUTER_DATA.loaderData.name.length')).toBe(first);
  return Promise.all([
    expect(first).resolves.toBe(false),
    expect(second).rejects.toEqual({ message: 'second' }),
  ]).then(() => undefined);
});

test('decodes pre-settled values, errors and nulls from JSON router data', () => {
  const browser = bootstrap('{"loaderData":{},"errors":{"home":"original"}}');
  browser.merge('home', [
    { key: 'a', routerDataFnName: 'p', routerDataFnArgs: ['null'] },
    { key: 'b', routerDataFnName: 'p', routerDataFnArgs: ['""'] },
    {
      key: 'c',
      routerDataFnName: 'p',
      routerDataFnArgs: ['undefined', '{"message":"rejected"}'],
    },
  ]);
  expect(browser.read('_ROUTER_DATA.errors.home')).toBe('original');
  return Promise.all([
    expect(browser.read('_ROUTER_DATA.loaderData.home.a')).resolves.toBeNull(),
    expect(browser.read('_ROUTER_DATA.loaderData.home.b')).resolves.toBe(''),
    expect(browser.read('_ROUTER_DATA.loaderData.home.c')).rejects.toThrow(
      'rejected',
    ),
  ]).then(() => undefined);
});

test.each([undefined, '{', 'null'])(
  'initializes a usable router even with missing or malformed data: %s',
  text => {
    const browser = bootstrap(text);
    expect(browser.reportError).toHaveBeenCalledTimes(
      text === undefined ? 0 : 1,
    );
    browser.merge('home', [pending('home', 'field')]);
    browser.resolve('home', 'field', 0);
    return expect(
      browser.read('_ROUTER_DATA.loaderData.home.field'),
    ).resolves.toBe(0);
  },
);

test('rejects missing scripts and dispatch names outside the deferred protocol', () => {
  const browser = bootstrap();
  expect(() => browser.read(runWindowFnStr)).toThrow('Invalid deferred script');
  expect(() =>
    browser.run(runWindowFnStr, 'reportError', ['unexpected']),
  ).toThrow('Invalid deferred script');
  expect(browser.reportError).not.toHaveBeenCalled();
  browser.merge('home', []);
  expect(() =>
    browser.merge('home', [
      pending('home', 'first'),
      pending('other', 'field'),
    ]),
  ).toThrow('Invalid deferred operation');
  expect(browser.read('_ROUTER_DATA.loaderData.home')).toEqual({});
});
