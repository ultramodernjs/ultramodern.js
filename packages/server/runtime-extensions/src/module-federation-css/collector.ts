import type { Monitors } from '@modern-js/types';

import type { CollectDirectRemoteModuleFederationCssOptions } from './remote';

import { collectDirectRemoteModuleFederationCssWithMeta } from './remote';

export type ModuleFederationCssCollectorOptions =
  CollectDirectRemoteModuleFederationCssOptions & {
    /**
     * How long a successful remote CSS collection may be served from cache.
     * `0` disables caching (beyond in-flight request coalescing).
     */
    ttlMs?: number;
    /** Clock override for tests. */
    now?: () => number;
  };

/**
 * TTL cache around remote MF CSS collection. Remote manifests mutate
 * independently of the host (that is the point of module federation), so the
 * collection must expire: a boot-time-forever cache serves stale or broken
 * CSS links after any remote redeploy.
 *
 * Error handling: after a collection where any remote fetch failed, the last
 * known-good asset list is served (stale-on-error), or what the other remotes
 * answered. A few seconds later a request retries in the background: a hung
 * remote takes the whole timeout to fail, and no request may wait for it again.
 */
const ERROR_RETRY_MS = 5_000;

export const createModuleFederationCssCollector = (
  pwd: string,
  options: ModuleFederationCssCollectorOptions = {},
) => {
  const { ttlMs = 0, now = Date.now, ...collectOptions } = options;
  const normalizedTtlMs = Math.max(0, ttlMs);

  // Without a cache every request collects anew, also after an error.
  const errorRetryMs = Math.min(normalizedTtlMs, ERROR_RETRY_MS);

  let cached:
    | { assets: string[]; expiresAt: number; errored: boolean }
    | undefined;
  let lastGoodAssets: string[] | undefined;
  let inflight: Promise<string[]> | undefined;

  const refresh = (monitors?: Monitors) => {
    const promise = collectDirectRemoteModuleFederationCssWithMeta(pwd, {
      ...collectOptions,
      ...(monitors == null ? {} : { monitors }),
    })
      .then(result => {
        if (!result.errored) {
          lastGoodAssets = result.assets;
          cached = {
            assets: result.assets,
            expiresAt: now() + normalizedTtlMs,
            errored: false,
          };
          return result.assets;
        }

        const assets = lastGoodAssets ?? result.assets;
        cached = Boolean(errorRetryMs)
          ? { assets, expiresAt: now() + errorRetryMs, errored: true }
          : undefined;
        return assets;
      })
      .finally(() => {
        if (inflight === promise) {
          inflight = undefined;
        }
      });

    inflight = promise;
    return promise;
  };

  return {
    collect(monitors?: Monitors): Promise<string[]> {
      if (cached !== undefined && now() < cached.expiresAt) {
        return Promise.resolve(cached.assets);
      }
      const pending = inflight ?? refresh(monitors);
      if (cached?.errored === true) {
        pending.catch(() => {});
        return Promise.resolve(cached.assets);
      }
      return pending;
    },
  };
};

export const DEFAULT_REMOTE_CSS_CACHE_TTL_MS = 30_000;
