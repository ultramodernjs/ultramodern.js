import type { App } from '@modelcontextprotocol/ext-apps';
import {
  type UseAppOptions,
  useApp,
  useHostStyles,
} from '@modelcontextprotocol/ext-apps/react';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { type ComponentType, createElement, useReducer } from 'react';
import {
  reduceViewState,
  resultProps,
  type ViewEvent,
  type ViewState,
} from './state';

export type { App } from '@modelcontextprotocol/ext-apps';
export {
  useApp,
  useDocumentTheme,
  useHostFonts,
  useHostStyles,
  useHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/react';
export type McpCapabilities = NonNullable<UseAppOptions['capabilities']>;

export type McpViewProps<T extends object = Record<string, unknown>> = Omit<
  T,
  'mcpApp'
> & { mcpApp: App };

export interface McpErrorViewProps {
  result: CallToolResult;
  mcpApp: App;
}

export interface McpViewOptions {
  /** Render tool failures without treating their output as successful card props. */
  errorView?: ComponentType<McpErrorViewProps>;
  /** URL pages can render after the host handshake, before receiving a tool result. */
  bootstrap?: 'result' | 'connected';
}

export function useMcpApp(
  options: Omit<UseAppOptions, 'onAppCreated'>,
  viewOptions: McpViewOptions = {},
) {
  const [state, dispatch] = useReducer(
    (
      state: ViewState & { tornDown?: boolean },
      event: ViewEvent,
    ): ViewState & { tornDown?: boolean } => {
      if (state.tornDown === true) return state;
      const view = reduceViewState(state, event);
      return event.type === 'teardown' ? { ...view, tornDown: true } : view;
    },
    { cancelled: false },
  );
  const connection = useApp({
    ...options,
    onAppCreated(app) {
      app.ontoolinput = () =>
        dispatch({
          type: 'input',
          keepResult: viewOptions.bootstrap === 'connected',
        });
      app.ontoolinputpartial = () =>
        dispatch({
          type: 'input',
          keepResult: viewOptions.bootstrap === 'connected',
        });
      app.ontoolresult = result => dispatch({ type: 'result', result });
      app.ontoolcancelled = () => dispatch({ type: 'cancelled' });
      app.onteardown = async () => {
        dispatch({ type: 'teardown' });
        return {};
      };
    },
  });
  useHostStyles(connection.app, connection.app?.getHostContext());
  return { ...connection, ...state, viewProps: resultProps(state.result) };
}

export function createMcpView<P extends object>(
  View: ComponentType<P>,
  appInfo: { name: string; version: string },
  capabilities: McpCapabilities = {},
  options: McpViewOptions = {},
) {
  // The HTTP view handler marks URL delivery so the same compiled page can also
  // serve resource cards, which default to waiting for a tool result. An explicit
  // bootstrap option takes precedence over the delivery marker.
  const bootstrap =
    options.bootstrap ??
    (typeof document !== 'undefined' &&
    document
      .querySelector('meta[name="modern-mcp-bootstrap"]')
      ?.getAttribute('content') === 'connected'
      ? 'connected'
      : 'result');
  // This only selects when to render. Neither mode invokes the entry tool:
  // URL applications fetch initial business data explicitly through the SDK.
  const appCapabilities: McpCapabilities = {
    availableDisplayModes: ['inline', 'fullscreen'],
    ...capabilities,
  };
  return function McpView() {
    const { app, isConnected, error, cancelled, tornDown, result, viewProps } =
      useMcpApp({ appInfo, capabilities: appCapabilities }, { bootstrap });
    if (tornDown === true) return null;
    if (error != null)
      return createElement('p', { role: 'alert' }, error.message);
    if (cancelled)
      return createElement('p', { role: 'status' }, 'Tool cancelled');
    // Both modes require the SDK handshake. Directly opened URL apps may never
    // receive a tool result, so connected mode can render before business data arrives.
    if (
      app == null ||
      !isConnected ||
      (result === undefined && bootstrap !== 'connected')
    )
      return null;
    if (result?.isError === true) {
      if (options.errorView !== undefined)
        return createElement(options.errorView, { result, mcpApp: app });
      const message = result.content
        .filter(item => item.type === 'text')
        .map(item => item.text)
        .filter(text => text.trim())
        .join('\n');
      return createElement(
        'p',
        { role: 'alert' },
        message || 'Tool execution failed',
      );
    }
    return createElement(View, { ...viewProps, mcpApp: app } as P);
  };
}

export { connectEntryMcpApp } from './entry-connection';
export type { EntryMcpState } from './entry-react';
export { useEntryMcpApp } from './entry-react';
