import React from 'react';
import { getInitialContext } from '../../src/core/context/runtime';
import { type RuntimePlugin, registerPlugin } from '../../src/core/plugin';
import type { RuntimeConfig } from '../../src/core/plugin/types';
import { wrapRuntimeContextProvider } from '../../src/core/react/wrapper';

export type WrapOptions = RuntimeConfig;

export const initialWrapper =
  (plugins: RuntimePlugin[]) =>
  <P extends object>(App: React.ComponentType<P>, config: WrapOptions) =>
    wrap(App, config, plugins);

export const wrapRuntimeProvider =
  <P extends object>(App: React.ComponentType<P>) =>
  (props: P) =>
    wrapRuntimeContextProvider(
      React.createElement(App, props),
      getInitialContext(),
    );

export const wrap = <P extends object>(
  App: React.ComponentType<P>,
  config: WrapOptions,
  plugins: RuntimePlugin[] = [],
) => {
  const { hooks } = registerPlugin(plugins, config);
  return wrapRuntimeProvider<P>(hooks.wrapRoot.call(App));
};
