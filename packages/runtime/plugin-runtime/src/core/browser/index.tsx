// @effect-diagnostics asyncFunction:off processEnv:off

import {
  getGlobalInternalRuntimeContext,
  getInitialContext,
  type TRuntimeContext,
} from '@modern-js/runtime/context';
import { parseCookie } from 'cookie';
import type React from 'react';
import { createRoot } from 'react-dom/client';
import type { MemoryRouterConfig } from '../../router/runtime/types';
import { wrapRuntimeContextProvider } from '../react/wrapper';
import { startResourceStages, withInteractiveMark } from '../resources/start';
import type { SSRContainer } from '../types';
import { hydrateRoot, hydrateWithReact } from './hydrate';

export { hydrateWithReact };

const IS_REACT18 = process.env['IS_REACT18'] === 'true';

const getQuery = () =>
  window.location.search
    .substring(1)
    .split('&')
    .reduce<Record<string, string>>((res, item) => {
      const [key, value = ''] = item.split('=');

      if (key !== undefined && key !== '') {
        res[key] = value;
      }
      return res;
    }, {});

const getCookieMap = (): Record<string, string> => {
  const parsed = parseCookie(document.cookie);
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
};

const nonEmpty = (value: string | undefined, defaultValue: string) =>
  value === undefined || value === '' ? defaultValue : value;

function getSSRData(): SSRContainer {
  const ssrData = window._SSR_DATA;

  const ssrRequest = ssrData?.context?.request;

  const finalSSRData: SSRContainer = {
    ...(ssrData ?? {
      renderLevel: 0,
      mode: 'string',
    }),
    context: {
      ...(ssrData?.context ?? {}),
      request: {
        ...(ssrData?.context?.request ?? {}),
        params: ssrRequest?.params ?? {},
        host: nonEmpty(ssrRequest?.host, location.host),
        pathname: nonEmpty(ssrRequest?.pathname, location.pathname),
        headers: ssrRequest?.headers ?? {},
        cookieMap: getCookieMap(),
        cookie: document.cookie,
        userAgent: nonEmpty(
          ssrRequest?.headers?.['user-agent'],
          navigator.userAgent,
        ),
        referer: document.referrer,
        query: {
          ...getQuery(),
          ...(ssrRequest?.query ?? {}),
        },
        url: location.href,
      },
    },
  };

  return finalSSRData;
}

function isClientArgs(id: unknown): id is HTMLElement | string | undefined {
  return (
    typeof id === 'undefined' ||
    typeof id === 'string' ||
    (typeof HTMLElement !== 'undefined' && id instanceof HTMLElement)
  );
}

export type RenderFunc = typeof render;

async function renderApp(
  App: React.ReactElement<{
    basename?: string;
    memoryRoute?: MemoryRouterConfig;
  }>,
  id: HTMLElement | string | undefined,
  hydrateFromSsrData: boolean,
  internalRuntimeContext: ReturnType<typeof getGlobalInternalRuntimeContext>,
) {
  const context: TRuntimeContext = getInitialContext();
  const runBeforeRender = async (context: TRuntimeContext) => {
    const api = internalRuntimeContext.pluginAPI;
    if (api?.updateRuntimeContext === undefined) {
      throw new Error('Missing runtime API: updateRuntimeContext');
    }
    api.updateRuntimeContext(context);
    const beforeRender = internalRuntimeContext.hooks['onBeforeRender'];
    if (beforeRender === undefined) {
      throw new Error('Missing runtime hook: onBeforeRender');
    }
    await beforeRender.call(context);
  };

  if (isClientArgs(id)) {
    // Replaced at build time: without `performance.resourceStages` nothing of
    // resource stages is bundled.
    if (process.env['MODERN_RESOURCE_STAGES'] === 'true') {
      startResourceStages();
    }
    // TODO: This field may suitable to be called `requestData`, because both SSR and CSR can get the context
    const ssrData = getSSRData();

    Object.assign(context, {
      // garfish plugin params
      ...(App.props.basename === undefined
        ? {}
        : { _internalRouterBaseName: App.props.basename }),
      ...(App.props.memoryRoute === undefined
        ? {}
        : { _internalMemoryRoute: App.props.memoryRoute }),
      ssrContext: ssrData.context,
      ...(ssrData.data?.initialData === undefined
        ? {}
        : { initialData: ssrData.data.initialData }),
    });

    await runBeforeRender(context);
    const mount = id === undefined || id === '' ? 'root' : id;
    const element =
      typeof mount === 'string' ? document.getElementById(mount) : mount;
    if (element === null) {
      throw new Error(`Missing mount element: ${mount}`);
    }
    const rootElement = element;

    async function ModernRender(App: React.ReactElement) {
      const renderFunc = IS_REACT18 ? renderWithReact18 : renderWithReact17;
      return renderFunc(
        process.env['MODERN_RESOURCE_STAGES'] === 'true'
          ? withInteractiveMark(App)
          : App,
        rootElement,
      );
    }

    async function ModernHydrate(
      App: React.ReactElement,
      callback?: () => void,
    ) {
      if (IS_REACT18) {
        return hydrateWithReact(App, rootElement);
      }
      return hydrateWithReact17(App, rootElement, callback);
    }

    // we should hydrateRoot only when SSR or SSG is enabled
    const hydrationEnabled = Boolean(process.env['MODERN_ENABLE_HYDRATION']);
    if (hydrateFromSsrData && hydrationEnabled && window._SSR_DATA != null) {
      return hydrateRoot(App, context, ModernRender, ModernHydrate);
    }
    return ModernRender(wrapRuntimeContextProvider(App, context));
  }
  throw Error(
    '`render` function needs id in browser environment, it needs to be string or element',
  );
}

export async function render(
  App: React.ReactElement<{
    basename?: string;
    memoryRoute?: MemoryRouterConfig;
  }>,
  id?: HTMLElement | string,
) {
  return renderApp(App, id, true, getGlobalInternalRuntimeContext());
}

/** Bind a client renderer to the runtime context that owns a nested app root. */
export function createNestedAppRenderer(): RenderFunc {
  const internalRuntimeContext = getGlobalInternalRuntimeContext();
  return (App, id) => renderApp(App, id, false, internalRuntimeContext);
}

export async function renderWithReact18(
  App: React.ReactElement,
  rootElement: HTMLElement,
) {
  const root = createRoot(rootElement);
  root.render(App);
  return root;
}

export async function renderWithReact17(
  App: React.ReactElement,
  rootElement: HTMLElement,
) {
  const ReactDOM = await import('react-dom');
  if (!('render' in ReactDOM) || typeof ReactDOM.render !== 'function') {
    throw new Error('ReactDOM.render is unavailable');
  }
  ReactDOM.render(App, rootElement);
  return rootElement;
}

export async function hydrateWithReact17(
  App: React.ReactElement,
  rootElement: HTMLElement,
  callback?: () => void,
) {
  const ReactDOM = await import('react-dom');
  if (!('hydrate' in ReactDOM) || typeof ReactDOM.hydrate !== 'function') {
    throw new Error('ReactDOM.hydrate is unavailable');
  }
  return ReactDOM.hydrate(App, rootElement, callback);
}
