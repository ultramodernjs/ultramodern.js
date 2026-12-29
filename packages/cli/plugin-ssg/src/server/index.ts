import type {
  AppNormalizedConfig,
  AppToolsContext,
} from '@modern-js/app-tools';
import {
  createProdServer,
  loadServerPlugins,
  type ProdServerInstance,
} from '@modern-js/prod-server';
import type { ServerRoute as ModernRoute } from '@modern-js/types';
import {
  createLogger,
  fs,
  getMeta,
  logger,
  upath as path,
  SERVER_DIR,
  SSG_TEMPLATE_DIRECTORY,
} from '@modern-js/utils';
import { cutNameByHyphen } from '@modern-js/utils/universal';
import { chunkArray, openRouteSSR } from '../libs/util';
import type { SsgRoute } from '../types';
import { createPrerenderBindings } from './prerender';

const MAX_CONCURRENT_REQUESTS = 10;

function readDocument(
  response: Response,
  urlPath: string,
  fallbackHeader: string,
) {
  if (!response.ok) {
    logger.warn(
      `Skipping SSG route ${urlPath}: received HTTP ${response.status}.`,
    );
    return Promise.resolve(response.body?.cancel()).then(() => undefined);
  }
  const render = response.headers.get('x-modernjs-render');
  const fallback = response.headers.get(fallbackHeader);
  const type = response.headers
    .get('content-type')
    ?.split(';')[0]
    ?.trim()
    .toLowerCase();
  if (
    render === 'server' &&
    fallback === null &&
    type === 'text/html' &&
    response.body !== null
  ) {
    return response.text();
  }
  return Promise.resolve(response.body?.cancel()).then(() => {
    throw new Error(
      `Expected server-rendered HTML, received ${render ?? 'no render result'} (${type ?? 'no content type'})${fallback === null ? '' : `; SSR fallback: ${fallback}`}`,
    );
  });
}

function renderDocuments(
  server: ProdServerInstance,
  routes: SsgRoute[],
  distDirectory: string,
  fallbackHeader: string,
) {
  const requestHandler = server.getRequestHandler();
  const staticTemplates = new Map<string, Promise<string>>();
  // The builder emits one private twin per entry asset, not per output URL.
  const template = (entryPath: string) => {
    let html = staticTemplates.get(entryPath);
    if (html === undefined) {
      html = fs.promises.readFile(
        path.join(distDirectory, SSG_TEMPLATE_DIRECTORY, entryPath),
        'utf8',
      );
      staticTemplates.set(entryPath, html);
    }
    return html;
  };

  const render = (route: SsgRoute) => {
    const { entryName, entryPath, hydrate = true } = route;
    const headers = new Headers(route.headers);
    if (!headers.has('host')) headers.set('host', 'localhost');
    headers.set('x-modern-ssg-render', 'true');
    const request = new Request(`http://localhost${route.urlPath}`, {
      headers,
    });
    return Promise.resolve(hydrate ? undefined : template(entryPath))
      .then(htmlTemplate =>
        requestHandler(request, {
          node: {
            ...createPrerenderBindings(request),
            prerender: { entryName, entryPath, hydrate, htmlTemplate },
          },
        }),
      )
      .then(response => readDocument(response, route.urlPath, fallbackHeader));
  };

  // Do not dispose the server while a sibling is still consuming its stream.
  return Array.fromAsync(chunkArray(routes, MAX_CONCURRENT_REQUESTS), batch =>
    Promise.allSettled(batch.map(route => Promise.try(render, route))).then(
      results =>
        results.map((result, index) => {
          if (result.status === 'fulfilled') return result.value;
          const cause: unknown = result.reason;
          throw new Error(
            `SSG render failed for ${batch[index]!.urlPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
            { cause },
          );
        }),
    ),
  ).then(batches => batches.flat());
}

export const createServer = (
  appContext: AppToolsContext,
  ssgRoutes: SsgRoute[],
  pageRoutes: ModernRoute[],
  apiRoutes: ModernRoute[],
  options: AppNormalizedConfig,
): Promise<(string | undefined)[]> => {
  const entries = ssgRoutes.map(route => route.entryName!);
  const { distDirectory, metaName = 'modern-js' } = appContext;
  const fallbackHeader = `x-${cutNameByHyphen(metaName)}-ssr-fallback`;
  return loadServerPlugins(
    appContext.serverPlugins,
    appContext.appDirectory || distDirectory,
  )
    .then(plugins =>
      createProdServer({
        pwd: distDirectory,
        metaName,
        config: options as any,
        appContext,
        serverConfigPath: path.resolve(
          distDirectory,
          SERVER_DIR,
          `${getMeta(metaName)}.server`,
        ),
        routes: [...openRouteSSR(pageRoutes, entries), ...apiRoutes],
        plugins,
        staticGenerate: true,
        logger: createLogger({ level: 'verbose' }),
      }),
    )
    .then(server =>
      renderDocuments(server, ssgRoutes, distDirectory, fallbackHeader).finally(
        () => {
          server.close();
        },
      ),
    );
};
