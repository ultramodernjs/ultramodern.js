import type {
  SSGConfig,
  SSGMultiEntryOptions,
  SSRMode,
} from '@modern-js/types';
import { MAIN_ENTRY_NAME } from '../constants';
import { isEmpty } from './type';

interface EntryPoint {
  entryName: string;
}

/**
 * Is SSR project
 *
 * @param config - User config.
 * @returns Whether to use server side render.
 */
export const isSSR = (config: any): boolean => {
  const { server } = config;

  if (Boolean(server?.ssr)) {
    return true;
  }

  if (Boolean(server?.ssrByEntries) && !isEmpty(server.ssrByEntries)) {
    for (const name of Object.keys(server.ssrByEntries)) {
      if (Boolean(server.ssrByEntries[name])) {
        return true;
      }
    }
  }

  return false;
};

export const isUseSSRBundle = (config: any): boolean => {
  const { output } = config;
  if (
    Boolean(output?.ssg) ||
    (Boolean(output?.ssgByEntries) &&
      Object.keys(output?.ssgByEntries).length > 0)
  ) {
    return true;
  }

  return isSSR(config);
};

/**
 * Whether an SSR option uses streaming SSR. The option is the value of
 * `server.ssr`, or of one entry in `server.ssrByEntries`.
 *
 * `true` uses the default mode, which is streaming. An object uses streaming
 * unless it sets `mode: 'string'`.
 */
export const isStreamSSRConfig = (
  ssr?: boolean | { mode?: SSRMode },
): boolean => {
  if (ssr == null) {
    return false;
  }
  if (typeof ssr === 'boolean') {
    return ssr;
  }
  return ssr.mode !== 'string';
};

export const isUseRsc = (config: any): boolean => Boolean(config?.server?.rsc);

/**
 * Is Worker project
 *
 * @param config - User config.
 * @returns Whether to use worker deploy.
 */
export const isServiceWorker = (config: any): boolean => {
  const { output, deploy } = config;
  return (
    Boolean(deploy?.worker?.ssr) &&
    (Boolean(output?.ssg) ||
      Object.values(output?.ssgByEntries ?? {}).some(Boolean) ||
      isSSR(config))
  );
};

export const getSSGEntryOptions = (
  entryName: string,
  ssg: SSGConfig | SSGConfig[] | undefined,
  ssgByEntries?: SSGMultiEntryOptions,
): SSGConfig | undefined => {
  if (ssgByEntries != null && !isEmpty(ssgByEntries)) {
    return ssgByEntries[entryName];
  }
  return Array.isArray(ssg) ? ssg.at(-1) : ssg;
};

/** Server routes omit trailing slashes. Match the most specific whole mount. */
export const getSSGBaseUrl = (urlPath: string, bases: string[]) => {
  let selected: string | undefined;
  let length = -1;
  for (const base of bases) {
    const mount = base.replace(/\/+$/u, '');
    if (
      mount.length > length &&
      (urlPath === mount || urlPath.startsWith(`${mount}/`))
    ) {
      selected = base;
      length = mount.length;
    }
  }
  return selected;
};

export const isSSGEntry = (
  config: any,
  entryName: string,
  _entrypoints?: EntryPoint[],
): boolean => {
  const { ssg, ssgByEntries } = config?.output ?? {};
  return Boolean(getSSGEntryOptions(entryName, ssg, ssgByEntries));
};

export const isSingleEntry = (
  entrypoints: EntryPoint[],
  mainEntryName = MAIN_ENTRY_NAME,
) => {
  const firstEntry = entrypoints[0];
  return entrypoints.length === 1 && firstEntry?.entryName === mainEntryName;
};
