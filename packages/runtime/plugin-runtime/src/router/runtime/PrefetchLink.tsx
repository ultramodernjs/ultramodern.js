import { asRoutePrefetch } from '../../core/resources/requestSource';

// @effect-diagnostics asyncFunction:off globalConsole:off globalTimers:off unnecessaryArrowBlock:off
('use client');

import { InternalRuntimeContext } from '@modern-js/runtime/context';
import {
  matchRoutes,
  type Path,
  type RouteObject,
  Link as RouterLink,
  type LinkProps as RouterLinkProps,
  NavLink as RouterNavLink,
  type NavLinkProps as RouterNavLinkProps,
  useHref,
  useLocation,
  useMatches,
  useResolvedPath,
} from '@modern-js/runtime-utils/router';
import type { Ref } from 'react';
import React, { useContext, useMemo } from 'react';
import type { RouteAssets, RouteManifest } from './types';

declare const __webpack_public_path__: string | undefined;
declare const WEBPACK_CHUNK_LOAD:
  | ((chunkId: string | number) => Promise<unknown>)
  | undefined;
const getWebpackChunkLoader = (): typeof WEBPACK_CHUNK_LOAD =>
  typeof WEBPACK_CHUNK_LOAD === 'function' ? WEBPACK_CHUNK_LOAD : undefined;
const getWebpackPublicPath = () => {
  try {
    return __webpack_public_path__ ?? '';
  } catch {
    return '';
  }
};

type PrefetchHandlers = Pick<
  RouterLinkProps,
  | 'onFocus'
  | 'onBlur'
  | 'onMouseEnter'
  | 'onMouseLeave'
  | 'onTouchStart'
  | 'onClick'
>;

function composeEventHandlers<EventType extends React.SyntheticEvent | Event>(
  theirHandler: ((event: EventType) => void) | undefined,
  ourHandler: (event: EventType) => void,
): (event: EventType) => void {
  return event => {
    theirHandler?.(event);
    if (!event.defaultPrevented) {
      ourHandler(event);
    }
  };
}

/**
 * Modified from https://github.com/remix-run/remix/blob/9a0601bd704d2f3ee622e0ddacab9b611eb0c5bc/packages/remix-react/components.tsx#L218
 *
 * MIT Licensed
 * Author Michael Jackson
 * Copyright 2021 Remix Software Inc.
 * https://github.com/remix-run/remix/blob/2b5e1a72fc628d0408e27cf4d72e537762f1dc5b/LICENSE.md
 */
/**
 * Defines the prefetching behavior of the link:
 *
 * - "intent": Fetched when the user focuses or hovers the link
 * - "render": Fetched when the link is rendered
 * - "viewport": Fetched when the link enters the viewport
 * - "none": Never fetched
 */
type PrefetchBehavior = NonNullable<RouterLinkProps['prefetch']>;
type PreloadBehavior = PrefetchBehavior | false;
const ABSOLUTE_URL_REGEX = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

export interface LinkProps extends RouterLinkProps {
  prefetch?: PrefetchBehavior;
  preload?: PreloadBehavior;
}
export interface NavLinkProps extends RouterNavLinkProps {
  prefetch?: PrefetchBehavior;
  preload?: PreloadBehavior;
}

/** Optional scheduling capability supplied by a runtime integration. */
export interface LinkPrefetchPolicy {
  observe(options: {
    element: HTMLAnchorElement | null;
    prefetch?: PrefetchBehavior;
    preload?: PreloadBehavior;
    notify: (state: { code: boolean; data: boolean }) => void;
  }): {
    onIntent: () => void;
    onCancel: () => void;
    onNavigate: () => void;
    dispose: () => void;
  };
  schedule(options: {
    runtimeContext: object;
    chunkLoader: object;
    publicPath: string;
    key: string;
    run: () => Promise<unknown>;
  }): () => void;
  canWarmup: () => boolean;
  allowData: (route: RouteObject) => boolean;
}

const setRef = <T,>(ref: Ref<T> | undefined, value: T | null) => {
  if (ref == null) {
    return;
  }

  if (typeof ref === 'function') {
    ref(value);
    return;
  }

  try {
    ref.current = value;
  } catch {
    // React will report invalid ref usage; warmup should not make it worse.
  }
};

/**
 * Modified from https://github.com/remix-run/remix/blob/9a0601bd704d2f3ee622e0ddacab9b611eb0c5bc/packages/remix-react/components.tsx#L236
 *
 * MIT Licensed
 * Author Michael Jackson
 * Copyright 2021 Remix Software Inc.
 * https://github.com/remix-run/remix/blob/2b5e1a72fc628d0408e27cf4d72e537762f1dc5b/LICENSE.md
 */
function usePrefetchBehavior(
  prefetch: PrefetchBehavior | undefined,
  preload: PreloadBehavior | undefined,
  theirElementProps: PrefetchHandlers,
  policy: LinkPrefetchPolicy | undefined,
): [
  boolean,
  boolean,
  Required<PrefetchHandlers>,
  (element: HTMLAnchorElement | null) => void,
] {
  const [maybePrefetch, setMaybePrefetch] = React.useState(false);
  const [state, setState] = React.useState({ code: false, data: false });
  const [element, setElement] = React.useState<HTMLAnchorElement | null>(null);
  const observerRef = React.useRef<
    ReturnType<LinkPrefetchPolicy['observe']> | undefined
  >(undefined);
  const { onFocus, onBlur, onMouseEnter, onMouseLeave, onTouchStart, onClick } =
    theirElementProps;

  React.useEffect(() => {
    if (policy === undefined) {
      setState({ code: prefetch === 'render', data: prefetch === 'render' });
      return;
    }
    const observer = policy.observe({
      element,
      ...(prefetch !== undefined && { prefetch }),
      ...(preload !== undefined && { preload }),
      notify: next =>
        setState(previous =>
          previous.code === next.code && previous.data === next.data
            ? previous
            : next,
        ),
    });
    observerRef.current = observer;
    return () => {
      observerRef.current = undefined;
      observer.dispose();
    };
  }, [policy, prefetch, preload, element]);

  React.useEffect(() => {
    if (policy !== undefined || !maybePrefetch) {
      return;
    }
    const timer = setTimeout(() => setState({ code: true, data: true }), 100);
    return () => clearTimeout(timer);
  }, [policy, maybePrefetch]);

  const setIntent = () => {
    if (policy !== undefined) {
      observerRef.current?.onIntent();
    } else if (prefetch === 'intent') {
      setMaybePrefetch(true);
    }
  };
  const cancelIntent = () => {
    if (policy !== undefined) {
      observerRef.current?.onCancel();
    } else if (prefetch === 'intent') {
      setMaybePrefetch(false);
      setState({ code: false, data: false });
    }
  };
  return [
    state.data,
    state.code,
    {
      onFocus: composeEventHandlers(onFocus, setIntent),
      onBlur: composeEventHandlers(onBlur, cancelIntent),
      onMouseEnter: composeEventHandlers(onMouseEnter, setIntent),
      onMouseLeave: composeEventHandlers(onMouseLeave, cancelIntent),
      onTouchStart: composeEventHandlers(onTouchStart, setIntent),
      onClick: composeEventHandlers(onClick, () =>
        observerRef.current?.onNavigate(),
      ),
    },
    setElement,
  ];
}

async function loadRouteModule(
  route: RouteObject,
  routeAssets: RouteAssets,
  chunkLoader: NonNullable<typeof WEBPACK_CHUNK_LOAD>,
): Promise<string[] | void> {
  const routeId = route.id;
  if (routeId === undefined || routeId === '') {
    return;
  }

  const chunkIds = routeAssets[routeId]?.chunkIds;
  if (chunkIds === undefined) {
    return;
  }

  try {
    await Promise.all(
      chunkIds.map(chunkId => {
        return process.env['MODERN_RESOURCE_STAGES'] === 'true'
          ? asRoutePrefetch(() => chunkLoader(chunkId))
          : chunkLoader(chunkId);
      }),
    );
  } catch (error) {
    console.error(error);
    throw error;
  }
}

const getRequestUrl = (pathname: string, routeId: string) => {
  const LOADER_ID_PARAM = '__loader';
  const DIRECT_PARAM = '__ssrDirect';
  const { protocol, host } = window.location;
  const url = new URL(pathname, `${protocol}//${host}`);
  url.searchParams.append(LOADER_ID_PARAM, routeId);
  url.searchParams.append(DIRECT_PARAM, 'true');
  return url;
};

const createDataHref = (href: string) => {
  return <link key={href} rel="prefetch" as="fetch" href={href} />;
};

const getDataHref = (
  route: RouteObject,
  pathname: string,
  search: string,
  basename: string,
) => {
  const { id } = route;

  const path = basename === '/' ? pathname : `${basename}${pathname}`;

  // The navigation requests exactly this URL.
  const url = getRequestUrl(`${path}${search}`, id!);
  return createDataHref(url.toString());
};

const PrefetchPageLinks: React.FC<{ path: Path; includeData: boolean }> = ({
  path,
  includeData,
}) => {
  const { pathname } = path;
  const context = useContext(InternalRuntimeContext);
  const { routeManifest, routes } = context;
  const { routeAssets } = routeManifest || {};
  const policy = context.linkPrefetchPolicy;
  const allowNetworkWarmup = policy?.canWarmup() ?? true;
  const matches = useMemo(
    () => (Array.isArray(routes) ? matchRoutes(routes, pathname) : []),
    [pathname, routes],
  );
  const chunkLoader = getWebpackChunkLoader();
  const routeAssetGeneration = JSON.stringify([
    getWebpackPublicPath(),
    matches?.map(({ route: { id } }) => [id, routeAssets?.[id!]?.chunkIds]),
  ]);

  React.useEffect(() => {
    if (
      !allowNetworkWarmup ||
      !Array.isArray(matches) ||
      routeAssets === undefined ||
      chunkLoader === undefined
    ) {
      return;
    }

    const cancellations = matches.map(match => {
      const routeId = match.route.id;
      if (routeId === undefined || routeId === '') return () => {};
      const chunkIds = routeAssets[routeId]?.chunkIds;

      if (!Array.isArray(chunkIds) || chunkIds.length === 0) {
        return () => {};
      }

      const run = () => loadRouteModule(match.route, routeAssets, chunkLoader);
      if (policy !== undefined) {
        return policy.schedule({
          runtimeContext: context,
          chunkLoader,
          publicPath: getWebpackPublicPath(),
          key: `route-module:${routeId}:${chunkIds.join(',')}`,
          run,
        });
      }
      void run().catch(() => {});
      return () => {};
    });

    return () => {
      cancellations.forEach(cancel => cancel());
    };
  }, [allowNetworkWarmup, chunkLoader, context, policy, routeAssetGeneration]);

  if (!allowNetworkWarmup || !includeData || window._SSR_DATA == null) {
    return null;
  }

  return (
    <PrefetchDataLinks
      matches={matches}
      path={path}
      routeManifest={routeManifest!}
    />
  );
};

const PrefetchDataLinks: React.FC<{
  matches: ReturnType<typeof matchRoutes>;
  path: Path;
  routeManifest: RouteManifest;
}> = ({ matches, path, routeManifest }) => {
  const { pathname, search, hash } = path;
  const policy = useContext(InternalRuntimeContext).linkPrefetchPolicy;
  const currentMatches = useMatches();
  const currentLocation = useLocation();
  const basename = useHref('/');
  const dataHrefs = useMemo(() => {
    return matches
      ?.filter((match, index) => {
        if (
          policy?.allowData(match.route) === false ||
          typeof match.route.loader !== 'function' ||
          match.route.loader.length === 0
        ) {
          return false;
        }

        if (match.route.shouldRevalidate !== undefined) {
          const currentUrl = new URL(
            currentLocation.pathname +
              currentLocation.search +
              currentLocation.hash,
            window.origin,
          );
          const nextUrl = new URL(pathname + search + hash, window.origin);
          const shouldLoad = match.route.shouldRevalidate({
            currentUrl,
            currentParams: currentMatches[0]?.params || {},
            nextUrl,
            nextParams: match.params,
            defaultShouldRevalidate: true,
          });

          if (typeof shouldLoad === 'boolean') {
            return shouldLoad;
          }
        }

        const currentMatch = currentMatches[index];
        if (currentMatch === undefined || currentMatch.id !== match.route.id) {
          return true;
        }
        if (currentMatch.pathname !== match.pathname) {
          return true;
        }
        if (
          currentMatch.pathname.endsWith('*') &&
          currentMatch.params['*'] !== match.params['*']
        ) {
          return true;
        }
        return false;
      })
      .map(match => getDataHref(match.route, pathname, search, basename));
  }, [matches, pathname, search, routeManifest]);

  return <>{dataHrefs}</>;
};

function useLinkPrefetch<T extends LinkProps | NavLinkProps>(
  { to, prefetch, preload, ...props }: T,
  forwardedRef: React.ForwardedRef<HTMLAnchorElement>,
) {
  const isAbsolute = typeof to === 'string' && ABSOLUTE_URL_REGEX.test(to);
  const policy = useContext(InternalRuntimeContext).linkPrefetchPolicy;
  const [shouldPrefetch, shouldPreload, prefetchHandlers, setViewportElement] =
    usePrefetchBehavior(prefetch, preload, props, policy);
  const setAnchorRef = React.useCallback(
    (element: HTMLAnchorElement | null) => {
      setViewportElement(element);
      setRef(forwardedRef, element);
    },
    [forwardedRef, setViewportElement],
  );

  const resolvedPath = useResolvedPath(to);
  return {
    linkProps: { ...props, to, ...prefetchHandlers, ref: setAnchorRef },
    links:
      (shouldPrefetch || shouldPreload) && !isAbsolute ? (
        <PrefetchPageLinks path={resolvedPath} includeData={shouldPrefetch} />
      ) : null,
  };
}

const Link = React.forwardRef<HTMLAnchorElement, LinkProps>((input, ref) => {
  const { linkProps, links } = useLinkPrefetch(input, ref);
  return (
    <>
      <RouterLink {...linkProps} />
      {links}
    </>
  );
});
Link.displayName = 'Link';

const NavLink = React.forwardRef<HTMLAnchorElement, NavLinkProps>(
  (input, ref) => {
    const { linkProps, links } = useLinkPrefetch(input, ref);
    return (
      <>
        <RouterNavLink {...linkProps} />
        {links}
      </>
    );
  },
);
NavLink.displayName = 'NavLink';

export { Link, NavLink };
