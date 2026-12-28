import { Outlet as TanstackOutlet } from '@tanstack/react-router';
import {
  createElement,
  type ElementType,
  memo,
  type ReactElement,
} from 'react';

type RouteComponentProps = Record<string, unknown>;
type PreloadableComponent = ElementType<RouteComponentProps> & {
  load?: () => Promise<unknown>;
  preload?: () => Promise<unknown>;
};
type WrappedPreloadableComponent = ((
  props: RouteComponentProps,
) => ReactElement | null) & {
  load?: () => Promise<unknown>;
  preload?: () => Promise<void>;
};

export const Outlet = memo(function ModernTanstackOutlet() {
  return <TanstackOutlet />;
});

export function withModernRouteMatchContext(
  component: unknown,
  _routeId: string,
): WrappedPreloadableComponent | null | undefined {
  if (component === null || component === undefined) {
    return component;
  }

  const Component = component as ElementType<RouteComponentProps>;
  const WrappedRouteComponent: WrappedPreloadableComponent = props =>
    createElement(Component, props);

  const preloadable = component as PreloadableComponent;
  // Hydration needs the loaded module; TanStack preload only signals readiness.
  const load =
    typeof preloadable.load === 'function'
      ? preloadable.load
      : preloadable.preload;
  if (typeof load === 'function') {
    WrappedRouteComponent.load = load.bind(preloadable);
    const preload =
      typeof preloadable.preload === 'function' ? preloadable.preload : load;
    WrappedRouteComponent.preload = () =>
      Promise.resolve(preload.call(preloadable)).then(() => undefined);
  }

  return WrappedRouteComponent;
}
