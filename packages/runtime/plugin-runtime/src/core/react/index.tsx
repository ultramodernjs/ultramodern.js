import {
  getGlobalApp,
  getGlobalInternalRuntimeContext,
} from '@modern-js/runtime/context';
import { parsedJSONFromElement } from '@modern-js/runtime-utils/parsed';
import type React from 'react';
import { isBrowser } from '../../common';
import { ROUTER_DATA_JSON_ID, SSR_DATA_JSON_ID } from '../constants';

export function createRoot(UserApp?: React.ComponentType | null) {
  const App = UserApp ?? getGlobalApp();

  if (isBrowser()) {
    // we should get data from HTMLElement when set server.useJsonScript = true
    window._SSR_DATA =
      window._SSR_DATA ?? parsedJSONFromElement(SSR_DATA_JSON_ID);

    window._ROUTER_DATA =
      window._ROUTER_DATA ?? parsedJSONFromElement(ROUTER_DATA_JSON_ID);
  }

  const internalRuntimeContext = getGlobalInternalRuntimeContext();
  const hooks = internalRuntimeContext.hooks;
  /**
   * when use routes entry, after running router plugin, the App will be define
   */
  const wrapRoot = hooks['wrapRoot'];
  if (wrapRoot === undefined) {
    throw new Error('Missing runtime hook: wrapRoot');
  }
  return wrapRoot.call(App);
}
