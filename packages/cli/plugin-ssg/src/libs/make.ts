import type { ServerRoute as ModernRoute } from '@modern-js/types';
import normalize from 'normalize-path';
import path from 'path';
import type { compile } from '../server/prerender';
import type { SSGRouteOptions, SsgRoute } from '../types';

export function makeRender(
  ssgRoutes: SsgRoute[],
  render: ReturnType<typeof compile>,
  port: number,
): Promise<string>[] {
  return ssgRoutes.map((ssgRoute: SsgRoute) =>
    render({
      url: ssgRoute.urlPath,
      headers: { host: `localhost:${port}`, ...ssgRoute.headers },
      connection: {},
    }),
  );
}

export function makeRoute(
  baseRoute: ModernRoute,
  route: SSGRouteOptions,
  headers: Record<string, string> = {},
  hydrate = true,
): SsgRoute {
  const { urlPath, entryPath } = baseRoute;
  const options = typeof route === 'string' ? { url: route } : route;
  const { url, output } = options;
  return {
    ...baseRoute,
    urlPath: normalize(`${urlPath}${url}`) || '/',
    headers: { ...headers, ...options.headers },
    hydrate: options.hydrate ?? hydrate,
    output:
      output !== undefined && output.length > 0
        ? path.normalize(output)
        : path.join(entryPath, `..${url === '/' ? '' : url}`),
  };
}
