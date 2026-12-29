import type { AppTools, CliPlugin } from '@modern-js/app-tools/cli-config';
import { SERVICE_WORKER_ENVIRONMENT_NAME } from '@modern-js/builder';
import type {
  ServerRoute,
  SSGMultiEntryOptions,
  SSGSingleEntryOptions,
} from '@modern-js/types';
import {
  getEntryOptions,
  getSSGBaseUrl,
  getSSGEntryOptions,
  isSSR,
  MAIN_ENTRY_NAME,
} from '@modern-js/utils';
import type { AppUserConfig } from './types';

type Defaults = {
  requestSSR: boolean;
  workerSSR: boolean;
  assetPrefix: string;
};

function staticAssetPrefix(prefix: string) {
  if (
    !/^(?:\/|https?:\/\/)/iu.test(prefix) ||
    /[\\?#]/u.test(prefix) ||
    !URL.canParse(prefix, 'https://example.org')
  ) {
    throw new Error(
      `SSG requires output.assetPrefix to be a root-relative path or an HTTP(S) URL, received ${JSON.stringify(prefix)}.`,
    );
  }
  return prefix;
}

type Page = ServerRoute & { entryName: string };
const isPage = (route: ServerRoute): route is Page =>
  route.isSPA === true && route.isApi !== true && Boolean(route.entryName);

/** Resolve the user's factory once per actual (entry, mount), before codegen. */
function resolveEntry(
  name: string,
  pages: Page[],
  configured: SSGMultiEntryOptions[string],
  baseUrl: string | string[] | undefined,
) {
  if (typeof configured !== 'function') return configured;
  if (!Array.isArray(baseUrl)) {
    return configured(name, baseUrl === undefined ? {} : { baseUrl });
  }
  const mounts = new Map<string, SSGSingleEntryOptions>();
  for (const page of pages) {
    const base = getSSGBaseUrl(page.urlPath, baseUrl);
    if (base !== undefined && !mounts.has(base)) {
      mounts.set(base, configured(name, { baseUrl: base }));
    }
  }
  if (![...mounts.values()].some(Boolean)) return false;
  // Keep the entry visible to the Node compiler. plugin-ssg uses the same
  // mount key when expanding its documents after the build.
  const select: SSGMultiEntryOptions[string] = (_, { baseUrl }) =>
    typeof baseUrl === 'string' && (mounts.get(baseUrl) ?? false);
  return select;
}

const ssgPresetPlugin = (defaults: Defaults): CliPlugin<AppTools> => ({
  name: '@modern-js/ultramodern-ssg-preset',
  post: ['@modern-js/cloudflare-builder'],
  setup(api) {
    const staticEntries = new Set<string>();
    api.modifyServerRoutes(({ routes }) => {
      const { server, output, deploy, source, performance } =
        api.getNormalizedConfig();
      const pages = routes.filter(isPage);
      if (pages.length === 0) return { routes };
      const entries = Map.groupBy(pages, page => page.entryName);
      // Only a multi-entry object needs expanding for the Node entry filter.
      if (typeof output.ssg === 'object' && entries.size === 1)
        return { routes };
      const options: SSGMultiEntryOptions = {};
      const byEntry = { ...server.ssrByEntries };
      const { baseUrl } = server;
      const { packageName } = api.getAppContext();
      staticEntries.clear();
      for (const [name, mounts] of entries) {
        const configured = getSSGEntryOptions(
          name,
          output.ssg,
          output.ssgByEntries,
        );
        if (configured === undefined || configured === false) continue;
        const selected = resolveEntry(name, mounts, configured, baseUrl);
        if (selected === false) continue;
        options[name] = selected;
        const authored = getEntryOptions<typeof server.ssr>(
          name,
          name === (source.mainEntryName || MAIN_ENTRY_NAME),
          undefined,
          byEntry,
          packageName,
        );
        if (defaults.requestSSR && authored === undefined) {
          for (const page of mounts) {
            if (typeof selected === 'function' && Array.isArray(baseUrl)) {
              const base = getSSGBaseUrl(page.urlPath, baseUrl);
              if (
                base === undefined ||
                selected(name, { baseUrl: base }) === false
              )
                continue;
            }
            page.isSSR = false;
            page.isStream = false;
            delete page.bundle;
          }
          if (mounts.every(page => page.isSSR !== true)) byEntry[name] = false;
        }
        if (!mounts.some(page => page.isSSR)) staticEntries.add(name);
      }

      output.ssg = false;
      if (Object.keys(options).length === 0) {
        delete output.ssgByEntries;
        return { routes };
      }
      // The separate server compiler reloads raw config and skips route
      // analysis. A route-dependent plan must be shared by both compilers.
      if (performance?.parallelBuild === true)
        performance.parallelBuild = false;
      output.ssgByEntries = options;
      output.assetPrefix = staticAssetPrefix(defaults.assetPrefix);
      const requestSSR = pages.some(page => page.isSSR);
      if (defaults.requestSSR) {
        if (requestSSR) server.ssrByEntries = byEntry;
        else delete server.ssr;
      }
      if (defaults.workerSSR && deploy.worker !== undefined) {
        deploy.worker.ssr = requestSSR;
        for (const page of pages) if (page.isSSR !== true) delete page.worker;
      }
      return { routes };
    });

    if (defaults.workerSSR) {
      api.modifyBuilderEnvironments(({ environments }) => {
        const source = environments[SERVICE_WORKER_ENVIRONMENT_NAME]?.source;
        if (source?.entry !== undefined && staticEntries.size > 0) {
          // Both environments start with the same entry map. Only Node needs
          // build-time rendering for entries with no live request mount.
          const entries = { ...source.entry };
          for (const name of staticEntries) delete entries[name];
          source.entry = entries;
        }
        return { environments };
      });
    }
  },
});

export function applyReactSsgPreset(config: AppUserConfig, defaults: Defaults) {
  const { output, server, deploy } = config;
  if (output === undefined || server === undefined) return;
  if (Array.isArray(output.ssg)) output.ssg = output.ssg.at(-1) ?? false;
  const byEntry = Object.values(output.ssgByEntries ?? {});
  if (byEntry.length > 0) output.ssg = false;
  if (
    (output.ssg === undefined || output.ssg === false) &&
    !byEntry.some(Boolean)
  ) {
    if (byEntry.length > 0) delete output.ssgByEntries;
    return;
  }

  if (byEntry.length === 0 && typeof output.ssg !== 'function') {
    if (defaults.requestSSR) delete server.ssr;
    if (defaults.workerSSR && deploy?.worker !== undefined)
      deploy.worker.ssr = isSSR(config);
    output.assetPrefix = staticAssetPrefix(defaults.assetPrefix);
    if (output.ssg === true) return;
  }
  config.plugins = [...(config.plugins ?? []), ssgPresetPlugin(defaults)];
}
