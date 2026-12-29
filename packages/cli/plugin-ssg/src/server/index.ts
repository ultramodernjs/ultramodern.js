import { readFile } from 'node:fs/promises';
import { IncomingMessage, ServerResponse } from 'node:http';
import type {
  AppNormalizedConfig,
  AppToolsContext,
} from '@modern-js/app-tools';
import {
  createProdServer,
  loadServerPlugins,
  type ProdServerOptions,
} from '@modern-js/prod-server';
import type {
  ServerRoute as ModernRoute,
  ServerPlugin,
} from '@modern-js/types';
import {
  createLogger,
  getMeta,
  logger,
  SERVER_DIR,
  SSG_TEMPLATE_DIRECTORY,
} from '@modern-js/utils';
import { cutNameByHyphen } from '@modern-js/utils/universal';
import path from 'path';
import { chunkArray, openRouteSSR } from '../libs/util';
import type { SsgRoute } from '../types';

// SSG only interrupt when stderror, so we need to override the rslog's error to console.error
function getLogger() {
  const l = createLogger({
    level: 'verbose',
  });
  return {
    ...l,
    error: (...args: any[]) => {
      console.error(...args);
    },
  };
}

const MAX_CONCURRENT_REQUESTS = 10;

function createMockIncomingMessage(
  url: string,
  headers: Headers,
): IncomingMessage {
  const urlObj = new URL(url);
  const mockReq = new IncomingMessage({} as any);

  // Set basic properties that createWebRequest uses
  mockReq.url = urlObj.pathname + urlObj.search;
  mockReq.method = 'GET';
  mockReq.headers = {
    host: urlObj.host,
    'user-agent': 'SSG-Renderer/1.0',
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.5',
    'accept-encoding': 'gzip, deflate',
    connection: 'keep-alive',
  };
  headers.forEach((value, name) => {
    mockReq.headers[name] = value;
  });

  // Set other required properties for IncomingMessage
  mockReq.httpVersion = '1.1';
  mockReq.httpVersionMajor = 1;
  mockReq.httpVersionMinor = 1;
  mockReq.complete = true;
  mockReq.rawHeaders = [];
  mockReq.socket = {} as any;
  mockReq.connection = mockReq.socket;

  return mockReq;
}

function createMockServerResponse(): ServerResponse {
  const mockRes = new ServerResponse({} as any);
  return mockRes;
}

export const createServer = async (
  appContext: AppToolsContext,
  ssgRoutes: SsgRoute[],
  pageRoutes: ModernRoute[],
  apiRoutes: ModernRoute[],
  options: AppNormalizedConfig,
): Promise<(string | undefined)[]> => {
  const entries = ssgRoutes.map(route => route.entryName!);
  const { distDirectory, metaName = 'modern-js' } = appContext;
  const fallbackHeader = `x-${cutNameByHyphen(metaName)}-ssr-fallback`;
  const plugins: ServerPlugin[] = appContext.serverPlugins;
  const serverOptions: ProdServerOptions = {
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
    plugins: await loadServerPlugins(
      plugins,
      appContext.appDirectory || distDirectory,
    ),
    staticGenerate: true,
    logger: getLogger(),
  };

  const nodeServer = await createProdServer(serverOptions);
  const requestHandler = nodeServer.getRequestHandler();
  const staticTemplates = new Map<string, Promise<string>>();
  const results: (string | undefined)[] = [];
  for (const routes of chunkArray(ssgRoutes, MAX_CONCURRENT_REQUESTS)) {
    const promises = routes.map(async route => {
      try {
        const url = `http://localhost${route.urlPath}`;
        const headers = new Headers(route.headers);
        if (!headers.has('host')) headers.set('host', 'localhost');
        headers.set('x-modern-ssg-render', 'true');
        const request = new Request(url, { method: 'GET', headers });
        const { entryName, entryPath, hydrate = true } = route;
        // The builder emits one private twin per entry asset, not per output URL.
        if (!hydrate && !staticTemplates.has(entryPath)) {
          staticTemplates.set(
            entryPath,
            readFile(
              path.join(distDirectory, SSG_TEMPLATE_DIRECTORY, entryPath),
              'utf8',
            ),
          );
        }
        const response = await requestHandler(request, {
          node: {
            req: createMockIncomingMessage(url, headers),
            res: createMockServerResponse(),
            prerender: {
              entryName,
              entryPath,
              hydrate,
              htmlTemplate: hydrate
                ? undefined
                : await staticTemplates.get(entryPath),
            },
          },
        });

        if (!response.ok) {
          logger.warn(
            `Skipping SSG route ${route.urlPath}: received HTTP ${response.status}.`,
          );
          await response.body?.cancel();
          return undefined;
        }

        const render = response.headers.get('x-modernjs-render');
        const fallback = response.headers.get(fallbackHeader);
        const type = response.headers
          .get('content-type')
          ?.split(';')[0]
          ?.trim()
          .toLowerCase();
        if (
          render !== 'server' ||
          fallback !== null ||
          type !== 'text/html' ||
          response.body === null
        ) {
          await response.body?.cancel();
          throw new Error(
            `Expected server-rendered HTML, received ${render ?? 'no render result'} (${type ?? 'no content type'})${fallback === null ? '' : `; SSR fallback: ${fallback}`}`,
          );
        }
        return await response.text();
      } catch (cause) {
        throw new Error(
          `SSG render failed for ${route.urlPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        );
      }
    });
    results.push(...(await Promise.all(promises)));
  }
  return results;
};
