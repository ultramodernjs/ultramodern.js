import { runtime } from '@modern-js/plugin/runtime';
import * as actualRouter from '@modern-js/runtime-utils/router' with {
  rstest: 'importActual',
};
import { render } from '@testing-library/react';
import type React from 'react';
import {
  getInitialContext,
  InternalRuntimeContext,
} from '../../src/core/context';
import type { RuntimeExtends } from '../../src/core/plugin/types';
import type { RouterExtendsHooks } from '../../src/router/runtime/hooks';
import { routerPlugin } from '../../src/router/runtime/plugin';
import type { RouterConfig } from '../../src/router/runtime/types';

type ProviderProps = { useTransitions?: boolean };
const routerProviderProps: ProviderProps[] = [];

rstest.mock('@modern-js/runtime-utils/router', () => ({
  ...actualRouter,
  RouterProvider: (props: ProviderProps) => {
    routerProviderProps.push(props);
    return null;
  },
}));

rstest.mock('../../src/router/runtime/rsc-router', () => ({
  createClientRouterFromPayload: () => null,
}));

const renderWithRouterConfig = (
  runtimeRouterConfig: Partial<RouterConfig> | undefined,
) => {
  const { runtimeContext: manager } = runtime.run<
    RuntimeExtends & { extendHooks: RouterExtendsHooks }
  >({
    config: { router: runtimeRouterConfig },
    plugins: [
      routerPlugin({
        createRoutes: () => [{ path: '/', element: null }],
      }),
    ],
  });
  const Shell = ({ children }: React.PropsWithChildren) => <>{children}</>;
  const RouterWrapper = manager.hooks.wrapRoot.call(Shell);
  const previousCalls = routerProviderProps.length;
  render(
    <InternalRuntimeContext.Provider value={getInitialContext()}>
      <RouterWrapper />
    </InternalRuntimeContext.Provider>,
  );

  const props = routerProviderProps.at(-1);
  if (props === undefined || routerProviderProps.length === previousCalls) {
    throw new Error('Expected RouterProvider to render');
  }
  return props;
};

describe('router useTransitions', () => {
  beforeEach(() => {
    routerProviderProps.length = 0;
  });

  it('does not pass useTransitions by default', () => {
    expect(renderWithRouterConfig(undefined)).not.toHaveProperty(
      'useTransitions',
    );
  });

  it('passes useTransitions to RouterProvider', () => {
    expect(
      renderWithRouterConfig({ useTransitions: false }).useTransitions,
    ).toBe(false);
    expect(
      renderWithRouterConfig({ useTransitions: true }).useTransitions,
    ).toBe(true);
  });

  it('falls back to future.v7_startTransition', () => {
    expect(
      renderWithRouterConfig({ future: { v7_startTransition: false } })
        .useTransitions,
    ).toBe(false);
    expect(
      renderWithRouterConfig({
        useTransitions: false,
        future: { v7_startTransition: true },
      }).useTransitions,
    ).toBe(false);
    expect(
      renderWithRouterConfig({
        useTransitions: true,
        future: { v7_startTransition: false },
      }).useTransitions,
    ).toBe(true);
  });
});
