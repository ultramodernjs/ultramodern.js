import type { AppTools, CliPlugin } from '@modern-js/app-tools';
import type {
  NestedRouteForCli,
  PageRoute,
  ServerRoute,
  SSGRouteKey,
} from '@modern-js/types';
import { filterRoutesForServer, logger } from '@modern-js/utils';
import normalize from 'normalize-path';
import { makeRoute } from './libs/make';
import { planDocuments, writeHtmlFile } from './libs/output';
import { createParamsResolver } from './libs/params';
import { exist, replaceRoute } from './libs/replace';
import {
  flattenRoutes,
  hasExplicitExpansion,
  isDynamicUrl,
  readJSONSpec,
  selectRoutesForSSG,
  standardOptions,
  writeJSONSpec,
} from './libs/util';
import { createServer } from './server';
import type { AgreedRouteMap, SSGConfig, SsgRoute } from './types';

export type { SSGParams } from '@modern-js/types';

const isPage = (
  route: ServerRoute,
): route is ServerRoute & { entryName: string } =>
  route.isSPA === true && !route.isApi && Boolean(route.entryName);

export const ssgPlugin = (): CliPlugin<AppTools> => ({
  name: '@modern-js/plugin-ssg',

  pre: ['@modern-js/plugin-bff'],

  setup: api => {
    const agreedRouteMap: AgreedRouteMap = {};

    api.modifyFileSystemRoutes(({ entrypoint, routes }) => {
      const { entryName } = entrypoint;
      const flattedRoutes = flattenRoutes(
        filterRoutesForServer(routes as (NestedRouteForCli | PageRoute)[]),
      );
      agreedRouteMap[entryName] = flattedRoutes;
      return { entrypoint, routes };
    });

    api.onAfterBuild(async () => {
      const resolvedConfig = api.getNormalizedConfig();
      const appContext = api.getAppContext();

      const { distDirectory: buildDir, entrypoints, serverRoutes } = appContext;
      const { output, server } = resolvedConfig;
      const { ssg, ssgByEntries } = output;

      const ssgOptions: SSGConfig =
        (Array.isArray(ssg) ? ssg.at(-1) : ssg) ?? true;

      const spec = readJSONSpec(buildDir);
      // Watch builds generate the original route spec only on first compile.
      // Never use a previous render's documents as new entry mounts.
      if (spec.ssg !== undefined || spec.routes.some(route => route.isSSG)) {
        delete spec.ssg;
        spec.routes = [...serverRoutes];
        writeJSONSpec(buildDir, spec);
      }
      const pageRoutes = spec.routes.filter(isPage);
      const apiRoutes = spec.routes.filter(route => !isPage(route));

      // if no web page route, skip ssg render
      if (pageRoutes.length === 0) {
        return;
      }

      const intermediateOptions = standardOptions(
        ssgOptions,
        entrypoints,
        pageRoutes,
        server,
        ssgByEntries,
      );

      if (intermediateOptions === false) {
        return;
      }

      const ssgRoutes: SsgRoute[] = [];
      const unresolved = new Map<string, SSGRouteKey>();
      const recordUnresolved = (entryName: string, url: string) => {
        const urlPath = normalize(url);
        unresolved.set(JSON.stringify([entryName, urlPath]), {
          entryName,
          urlPath,
        });
      };
      const resolveParams = createParamsResolver(buildDir);
      // each route will try to match the configuration
      for (const pageRoute of pageRoutes) {
        const { entryName, entryPath } = pageRoute;
        const agreedRoutes = agreedRouteMap[entryName];
        const entryOptions =
          intermediateOptions[entryName] ??
          intermediateOptions[pageRoute.urlPath];
        if (entryOptions === undefined || entryOptions === false) {
          continue;
        }

        if (isDynamicUrl(pageRoute.urlPath)) {
          recordUnresolved(entryName, pageRoute.urlPath);
          continue;
        }
        const { routes: explicitRoutes = [], headers } =
          entryOptions === true ? {} : entryOptions;
        const explicit = new Set<string>();
        for (const route of explicitRoutes) {
          const target = makeRoute(pageRoute, route, headers);
          if (isDynamicUrl(target.urlPath)) {
            recordUnresolved(entryName, target.urlPath);
            continue;
          }
          explicit.add(target.urlPath);
          ssgRoutes.push(target);
        }

        if (agreedRoutes === undefined) {
          if (entryOptions === true) {
            ssgRoutes.push({ ...pageRoute, output: entryPath });
          }
          continue;
        }

        const selected = selectRoutesForSSG(agreedRoutes);
        const seen = new Set(explicit);
        // A literal page takes precedence over a parameter or splat at the
        // same URL. It cannot prove the dynamic page was enumerated.
        if (explicit.size) {
          for (const route of selected) {
            if (!isDynamicUrl(route.path || '/')) {
              explicit.delete(makeRoute(pageRoute, route.path || '/').urlPath);
            }
          }
        }
        for (const route of selected) {
          const routePath = route.path || '/';
          if (!route.ssgParams && isDynamicUrl(routePath)) {
            const { urlPath } = makeRoute(pageRoute, routePath);
            if (!hasExplicitExpansion(urlPath, explicit)) {
              recordUnresolved(entryName, urlPath);
            }
            continue;
          }
          if (!route.ssgParams && explicitRoutes.length > 0) continue;

          const paths = route.ssgParams
            ? await resolveParams(entryName, route)
            : [routePath];
          for (const url of paths) {
            const target = makeRoute(pageRoute, url, headers);
            if (seen.has(target.urlPath)) continue;
            seen.add(target.urlPath);
            if (route.ssgParams) {
              // A slug such as "release.v1" is a directory, not a filename.
              target.output = `${target.output}/index.html`;
            }
            ssgRoutes.push(target);
          }
        }
      }

      const expected = planDocuments(ssgRoutes, spec.routes);

      for (const ssgRoute of ssgRoutes) {
        if (pageRoutes[exist(ssgRoute, pageRoutes)]?.isSSR) {
          throw new Error(
            `SSG and SSR cannot share ${ssgRoute.urlPath} in entry ${ssgRoute.entryName}`,
          );
        }
        if (ssgRoute.isSSR) {
          logger.warn(
            `SSG document ${ssgRoute.urlPath} overrides SSR inherited from ${ssgRoute.entryName}`,
          );
        }
        ssgRoute.isSSR = false;
      }

      const htmlAry =
        ssgRoutes.length === 0
          ? []
          : await createServer(
              appContext,
              ssgRoutes,
              pageRoutes,
              apiRoutes,
              resolvedConfig,
            );
      const skipped = writeHtmlFile(htmlAry, expected, buildDir);
      replaceRoute(
        ssgRoutes.filter((_, index) => htmlAry[index] !== undefined),
        spec.routes,
      );

      writeJSONSpec(buildDir, {
        ...spec,
        ssg: {
          version: 1,
          expected,
          skipped,
          unresolved: [...unresolved.values()],
        },
      });

      logger.info('ssg Compiled successfully');
    });
  },
});

export default ssgPlugin;
