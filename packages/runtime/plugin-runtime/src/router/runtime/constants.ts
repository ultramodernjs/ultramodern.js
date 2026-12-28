// The same classic scripts are embedded in streamed HTML and served from static/.
// Keep the bootstrap self-contained: it runs before the client runtime loads.
export function createModernInline(routerDataId: string) {
  return `(() => {
  /** @param {unknown} value @returns {value is Record<string, unknown>} */
  function record(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }
  const element = document.getElementById(${JSON.stringify(routerDataId)});
  /** @type {unknown} */
  let initial = '_ROUTER_DATA' in window ? window._ROUTER_DATA : undefined;
  if (element !== null) {
    try {
      initial = JSON.parse(element.textContent ?? '');
      if (!record(initial)) throw new TypeError('Expected router data');
    } catch (error) {
      initial = undefined;
      window.reportError(error);
    }
  }
  const state = record(initial) ? initial : { errors: null };
  const loaderData = record(state['loaderData']) ? state['loaderData'] : {};
  /** @type {Map<string, Map<string, PromiseWithResolvers<unknown>>>} */
  const pending = new Map();
  /** @param {string} route @param {string} key */
  function s(route, key) {
    let keys = pending.get(route);
    if (keys === undefined) {
      keys = new Map();
      pending.set(route, keys);
    }
    const entry = keys.get(key) ?? Promise.withResolvers();
    keys.set(key, entry);
    return entry.promise;
  }
  /** @param {string} route @param {string} key @param {unknown} value @param {unknown} [error] */
  function r(route, key, value, error) {
    const keys = pending.get(route);
    const entry = keys?.get(key);
    if (keys === undefined || entry === undefined) return;
    keys.delete(key);
    if (keys.size === 0) pending.delete(route);
    if (error === undefined) entry.resolve(value);
    else entry.reject(error);
  }
  /** @param {unknown} value @param {unknown} [error] */
  function p(value, error) {
    if (error === undefined) return Promise.resolve(value);
    return Promise.reject(new Error(String(record(error) ? error['message'] : error)));
  }
  /** @param {unknown} arg @returns {unknown} */
  function decode(arg) {
    if (arg === 'undefined' || arg === null) return undefined;
    if (typeof arg !== 'string') throw new TypeError('Expected serialized loader data');
    return JSON.parse(arg);
  }
  /** @param {unknown} route @param {unknown} manifest */
  function mergeLoaderData(route, manifest) {
    if (typeof route !== 'string' || !Array.isArray(manifest)) throw new TypeError('Invalid loader manifest');
    const entries = manifest.map(item => {
      if (!record(item)) throw new TypeError('Invalid deferred entry');
      const { key, routerDataFnName: name, routerDataFnArgs: args } = item;
      if (typeof key !== 'string' || !Array.isArray(args)) throw new TypeError('Invalid deferred arguments');
      const [first, second] = args.map(decode);
      if (name === 's' && first === route && second === key) return { key, create: () => s(route, key) };
      if (name === 'p') return { key, create: () => p(first, second) };
      throw new TypeError('Invalid deferred operation');
    });
    const current = Object.hasOwn(loaderData, route) ? loaderData[route] : undefined;
    const data = record(current) ? current : {};
    for (const { key, create } of entries) {
      if (Object.hasOwn(data, key) && data[key] instanceof Promise) continue;
      const value = create();
      // Hydration may subscribe later. Keep the rejecting promise for the router.
      value.catch(() => undefined);
      Object.defineProperty(data, key, { value, writable: true, enumerable: true, configurable: true });
    }
    Object.defineProperty(loaderData, route, { value: data, writable: true, enumerable: true, configurable: true });
  }
  /** @param {string} name @returns {unknown[]} */
  function readArgs(name) {
    const script = document.currentScript;
    const text = script?.getAttribute('data-fn-args');
    if (script?.getAttribute('data-fn-name') !== name || text == null) throw new TypeError('Invalid deferred script');
    const args = JSON.parse(text);
    if (!Array.isArray(args)) throw new TypeError('Expected deferred arguments');
    return args;
  }
  Object.assign(window, {
    _ROUTER_DATA: Object.assign(state, { loaderData, s, r, p }),
    mergeLoaderData,
    runWindowFn() {
      const [route, manifest] = readArgs('mergeLoaderData');
      mergeLoaderData(route, manifest);
    },
    runRouterDataFn() {
      const [route, key, value, error] = readArgs('r');
      if (typeof route !== 'string' || typeof key !== 'string') throw new TypeError('Invalid deferred key');
      r(route, key, value, error);
    }
  });
})();`;
}

function dispatch(name: 'runRouterDataFn' | 'runWindowFn') {
  return `if (!('${name}' in window) || typeof window.${name} !== 'function') throw new Error('Router data not initialized');\nwindow.${name}();`;
}

export const runRouterDataFnStr = dispatch('runRouterDataFn');
export const runWindowFnStr = dispatch('runWindowFn');
