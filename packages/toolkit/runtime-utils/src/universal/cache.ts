import { LRUCache } from 'lru-cache';
import { getAsyncLocalStorage } from './async_storage';

export const CacheSize = {
  KB: 1024,
  MB: 1024 * 1024,
  GB: 1024 * 1024 * 1024,
} as const;

export const CacheTime = {
  SECOND: 1000,
  MINUTE: 60 * 1000,
  HOUR: 60 * 60 * 1000,
  DAY: 24 * 60 * 60 * 1000,
  WEEK: 7 * 24 * 60 * 60 * 1000,
  MONTH: 30 * 24 * 60 * 60 * 1000,
} as const;

export type CacheStatus = 'hit' | 'stale' | 'miss';

export interface CacheStatsInfo {
  status: CacheStatus;
  key: string;
  params: any[];
  result: any;
  /**
   * Cache miss reason:
   * 1: Caching is disabled for the current request
   * 2: Item not found in cache
   * 3: Item found in cache but has expired
   * 4: Failed to parse data from cache
   * 5: Execution error
   */
  reason?: number;
}

export interface Container {
  get: (key: string) => Promise<any | undefined | null>;
  set: (key: string, value: any, options?: { ttl?: number }) => Promise<any>;
  has: (key: string) => Promise<boolean>;
  delete: (key: string) => Promise<boolean>;
  clear: () => Promise<void>;
}

function estimateObjectSize(data: unknown): number {
  const type = typeof data;

  if (type === 'number') return 8;
  if (type === 'boolean') return 4;
  if (type === 'string') return Math.max((data as string).length * 2, 1);
  if (data === null || data === undefined) return 1;

  if (ArrayBuffer.isView(data)) {
    return Math.max(data.byteLength, 1);
  }

  if (Array.isArray(data)) {
    return Math.max(
      data.reduce((acc, item) => acc + estimateObjectSize(item), 0),
      1,
    );
  }

  if (data instanceof Map || data instanceof Set) {
    return 1024;
  }

  if (data instanceof Date) {
    return 8;
  }

  if (type === 'object') {
    return Math.max(
      Object.entries(data).reduce(
        (acc, [key, value]) => acc + key.length * 2 + estimateObjectSize(value),
        0,
      ),
      1,
    );
  }

  return 1;
}

class MemoryContainer implements Container {
  private lru: LRUCache<string, any>;

  constructor(options?: { maxSize?: number }) {
    this.lru = new LRUCache<string, any>({
      maxSize: options?.maxSize ?? CacheSize.GB,
      sizeCalculation: estimateObjectSize,
      updateAgeOnGet: true,
      updateAgeOnHas: true,
    });
  }

  async get(key: string): Promise<any | undefined> {
    return this.lru.get(key);
  }

  async set(
    key: string,
    value: any,
    options?: { ttl?: number },
  ): Promise<void> {
    const ttl = options?.ttl;
    if (ttl !== undefined && Boolean(ttl)) {
      this.lru.set(key, value, { ttl: ttl * 1000 });
    } else {
      this.lru.set(key, value);
    }
  }

  async has(key: string): Promise<boolean> {
    return this.lru.has(key);
  }

  async delete(key: string): Promise<boolean> {
    return this.lru.delete(key);
  }

  async clear(): Promise<void> {
    this.lru.clear();
  }
}

interface CacheOptions<T extends (...args: any[]) => any> {
  tag?: string | string[];
  maxAge?: number;
  revalidate?: number;
  getKey?: (...args: Parameters<T>) => string;
  customKey?: (options: {
    params: Parameters<T>;
    fn: T;
    generatedKey: string;
  }) => string;
  onCache?: (info: CacheStatsInfo) => void;
  unstable_shouldCache?: (info: {
    params: Parameters<T>;
    result: Awaited<ReturnType<T>>;
  }) => boolean | Promise<boolean>;
}

interface CacheConfig {
  maxSize?: number;
  container?: Container | undefined;
  unstable_shouldDisable?:
    | ((context: { request: Request }) => boolean | Promise<boolean>)
    | undefined;
}

interface CacheItem<T> {
  data: T;
  timestamp: number;
  /** The token of each tag when the data was requested. */
  tags: TagTokens | undefined;
}

type TagTokens = Record<string, string>;

const isServer = typeof window === 'undefined';
const requestCacheMap = new WeakMap<
  Request,
  Map<(...args: any[]) => Promise<any>, Map<string, Promise<any>>>
>();

const TAG_PREFIX = 'tag:';
const CACHE_PREFIX = 'modernjs_cache:';

const ongoingRevalidations = new Map<string, Promise<any>>();

interface PendingMiss {
  tags: string[];
  /** Settles once a result that may be cached is in the container. */
  result: Promise<{ data: any; shouldCache: boolean }>;
}

// One execution per key that is missing or expired, however many callers wait.
const pendingMisses = new Map<string, PendingMiss>();

let storage: Container | undefined;
let cacheConfig: CacheConfig = {
  maxSize: CacheSize.GB,
};

function getStorage(): Container {
  if (storage !== undefined) {
    return storage;
  }

  if (cacheConfig.container !== undefined) {
    storage = cacheConfig.container;
  } else {
    storage = new MemoryContainer(cacheConfig);
  }

  return storage;
}

export function configureCache(config: CacheConfig): void {
  cacheConfig = {
    ...cacheConfig,
    ...config,
  };
  storage = undefined;
}

export function generateKey(args: unknown[]): string {
  return JSON.stringify(args, (_, value) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return Object.keys(value)
        .sort()
        .reduce((result: Record<string, unknown>, key) => {
          result[key] = value[key];
          return result;
        }, {});
    }
    return value;
  });
}

function generateStableFunctionId(fn: (...args: any[]) => unknown): string {
  const fnString = fn.toString();
  let hash = 0;
  for (let i = 0; i < fnString.length; i++) {
    const char = fnString.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }

  return `fn_${fn.name || 'anonymous'}_${Math.abs(hash).toString(36)}`;
}

export function cache<T extends (...args: any[]) => Promise<any>>(
  fn: T,
  options?: CacheOptions<T>,
): T {
  return (async (...args: Parameters<T>) => {
    if (isServer && typeof options === 'undefined') {
      const storage = await getAsyncLocalStorage();
      const request = storage?.useContext()?.request;
      if (request !== undefined) {
        let shouldDisableCaching = false;
        if (cacheConfig.unstable_shouldDisable !== undefined) {
          shouldDisableCaching = await cacheConfig.unstable_shouldDisable({
            request,
          });
        }

        if (shouldDisableCaching) {
          return fn(...args);
        }

        let requestCache = requestCacheMap.get(request);
        if (requestCache === undefined) {
          requestCache = new Map();
          requestCacheMap.set(request, requestCache);
        }

        let fnCache = requestCache.get(fn);
        if (fnCache === undefined) {
          fnCache = new Map();
          requestCache.set(fn, fnCache);
        }

        const key = generateKey(args);
        if (fnCache.has(key)) {
          return fnCache.get(key);
        }

        const promise = fn(...args);
        fnCache.set(key, promise);

        try {
          const data = await promise;
          return data;
        } catch (error) {
          fnCache.delete(key);
          throw error;
        }
      }
    } else if (typeof options !== 'undefined') {
      try {
        const {
          tag,
          maxAge = CacheTime.MINUTE * 5,
          revalidate = 0,
          customKey,
          onCache,
          getKey,
          unstable_shouldCache,
        } = options;

        let missReason: number | undefined;

        const currentStorage = getStorage();
        const now = Date.now();
        const tags = Array.isArray(tag)
          ? tag
          : tag === undefined || tag === ''
            ? []
            : [tag];

        const genKey =
          getKey !== undefined ? getKey(...args) : generateKey(args);
        let finalKey: string;
        if (customKey !== undefined) {
          finalKey = customKey({
            params: args,
            fn,
            generatedKey: genKey,
          });
        } else {
          const functionId = generateStableFunctionId(fn);
          finalKey = `${functionId}:${genKey}`;
        }

        const storageKey = `${CACHE_PREFIX}${finalKey}`;

        let shouldDisableCaching = false;
        if (isServer && cacheConfig.unstable_shouldDisable !== undefined) {
          const asyncStorage = await getAsyncLocalStorage();
          const request = asyncStorage?.useContext()?.request;
          if (request !== undefined) {
            shouldDisableCaching = await cacheConfig.unstable_shouldDisable({
              request,
            });
          }
        }

        let tagTokens: TagTokens = {};
        if (!shouldDisableCaching) {
          // Tokens are read before the function runs, so that a tag which is
          // revalidated meanwhile also invalidates its result.
          const [stored, currentTokens] = await Promise.all([
            currentStorage.get(storageKey),
            getTagTokens(currentStorage, tags, maxAge + revalidate),
          ]);
          tagTokens = currentTokens;
          const cached =
            Boolean(stored) &&
            (await hasCurrentTags(currentStorage, stored, currentTokens))
              ? stored
              : undefined;
          if (Boolean(cached)) {
            try {
              const cacheItem = cached as CacheItem<any>;
              const age = now - cacheItem.timestamp;

              if (age < maxAge) {
                onCache?.({
                  status: 'hit',
                  key: finalKey,
                  params: args,
                  result: cacheItem.data,
                });
                return cacheItem.data;
              }

              if (revalidate > 0 && age < maxAge + revalidate) {
                onCache?.({
                  status: 'stale',
                  key: finalKey,
                  params: args,
                  result: cacheItem.data,
                });

                if (!ongoingRevalidations.has(storageKey)) {
                  const revalidationPromise = (async () => {
                    try {
                      const newData = await fn(...args);

                      let shouldCache = true;
                      if (unstable_shouldCache !== undefined) {
                        shouldCache = await unstable_shouldCache({
                          params: args,
                          result: newData,
                        });
                      }

                      if (shouldCache) {
                        await setCacheItem(
                          currentStorage,
                          storageKey,
                          newData,
                          tagTokens,
                          maxAge,
                          revalidate,
                        );
                      }
                    } catch (error) {
                      if (isServer) {
                        const asyncStorage = await getAsyncLocalStorage();
                        asyncStorage
                          ?.useContext()
                          ?.monitors?.error((error as Error).message);
                      } else {
                        console.error('Background revalidation failed:', error);
                      }
                    } finally {
                      ongoingRevalidations.delete(storageKey);
                    }
                  })();

                  ongoingRevalidations.set(storageKey, revalidationPromise);
                }

                return cacheItem.data;
              }
              missReason = 3; // cache-expired
            } catch (error) {
              console.warn('Failed to parse cached data:', error);
              missReason = 4; // cache-parse-error
            }
          } else {
            missReason = 2; // cache-not-found
          }
        } else {
          missReason = 1; // cache-disabled
        }

        const onMiss = (data: any) => {
          onCache?.({
            status: 'miss',
            key: finalKey,
            params: args,
            result: data,
            reason: missReason,
          });
          return data;
        };

        if (shouldDisableCaching) {
          return onMiss(await fn(...args));
        }

        const pending = pendingMisses.get(storageKey);
        if (pending !== undefined) {
          const { shouldCache } = await pending.result;
          // Read the entry like any later caller. A container that serializes
          // gives everyone their own copy, which one request cannot change for
          // another. A result that must not be cached belongs to its own caller.
          const stored = shouldCache && (await currentStorage.get(storageKey));
          if (Boolean(stored)) {
            return onMiss(stored.data);
          }
        }

        const miss: PendingMiss = {
          tags,
          result: (async () => {
            const data = await fn(...args);
            const shouldCache =
              unstable_shouldCache !== undefined
                ? await unstable_shouldCache({ params: args, result: data })
                : true;
            if (shouldCache) {
              await setCacheItem(
                currentStorage,
                storageKey,
                data,
                tagTokens,
                maxAge,
                revalidate,
              );
            }
            return { data, shouldCache };
          })(),
        };
        pendingMisses.set(storageKey, miss);
        try {
          return onMiss((await miss.result).data);
        } finally {
          if (pendingMisses.get(storageKey) === miss) {
            pendingMisses.delete(storageKey);
          }
        }
      } catch (error) {
        console.warn(
          'Cache operation failed, falling back to direct execution:',
          error,
        );
        const data = await fn(...args);

        const { onCache } = options;

        try {
          onCache?.({
            status: 'miss',
            key: 'cache_failed',
            params: args,
            result: data,
            reason: 5,
          });
        } catch (callbackError) {
          console.warn('Failed to call onCache callback:', callbackError);
        }

        return data;
      }
    } else {
      console.warn(
        'The cache function will not work because it runs on the browser and there are no options are provided.',
      );
      return fn(...args);
    }
  }) as T;
}

async function setCacheItem(
  storage: Container,
  storageKey: string,
  data: any,
  tags: TagTokens,
  maxAge: number,
  revalidate: number,
): Promise<void> {
  const newItem: CacheItem<any> = {
    data,
    timestamp: Date.now(),
    tags: Object.keys(tags).length > 0 ? tags : undefined,
  };

  const ttl = (maxAge + revalidate) / 1000;
  await storage.set(storageKey, newItem, ttl > 0 ? { ttl } : {});
}

// A tag is one small value, however many entries carry it. Keeping a list of
// keys per tag instead made every write rewrite the list, and concurrent writes
// to an asynchronous container lost keys, which then survived `revalidateTag`.
//
// Every tag in use has a token. If the container drops one, entries that carry
// it no longer match and are requested again. Treating a missing token as
// "never revalidated" would bring back entries from before a revalidation.
const MIN_TAG_LIFETIME = CacheTime.MONTH;

// Entries requested together must agree on the token of a new tag.
const pendingTags = new Map<string, Promise<string>>();

const readTagToken = (storage: Container, tag: string): Promise<unknown> =>
  storage.get(`${TAG_PREFIX}${tag}`);

async function writeTagToken(
  storage: Container,
  tag: string,
  entryLifetime = 0,
): Promise<string> {
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  await storage.set(`${TAG_PREFIX}${tag}`, token, {
    ttl: Math.max(entryLifetime, MIN_TAG_LIFETIME) / 1000,
  });
  return token;
}

async function getTagToken(
  storage: Container,
  tag: string,
  entryLifetime: number,
): Promise<string> {
  const token = await readTagToken(storage, tag);
  if (typeof token === 'string') {
    return token;
  }
  let pending = pendingTags.get(tag);
  if (pending === undefined) {
    pending = writeTagToken(storage, tag, entryLifetime).finally(() => {
      if (pendingTags.get(tag) === pending) {
        pendingTags.delete(tag);
      }
    });
    pendingTags.set(tag, pending);
  }
  return pending;
}

async function getTagTokens(
  storage: Container,
  tags: string[],
  entryLifetime: number,
): Promise<TagTokens> {
  return Object.fromEntries(
    await Promise.all(
      tags.map(
        async tag =>
          [tag, await getTagToken(storage, tag, entryLifetime)] as const,
      ),
    ),
  );
}

async function hasCurrentTags(
  storage: Container,
  item: CacheItem<any>,
  currentTokens: TagTokens,
): Promise<boolean> {
  for (const [tag, token] of Object.entries(item.tags ?? {})) {
    // Functions that share a custom key may have different tags.
    const current = Object.hasOwn(currentTokens, tag)
      ? currentTokens[tag]
      : await readTagToken(storage, tag);
    if (current !== token) {
      return false;
    }
  }
  return true;
}

export function withRequestCache<
  T extends (req: Request, ...args: any[]) => Promise<any>,
>(handler: T): T {
  if (!isServer) {
    return handler;
  }

  return (async (req: Request, ...args: Parameters<T>) => {
    const storage = await getAsyncLocalStorage();
    return storage!.run({ request: req }, () => handler(req, ...args));
  }) as T;
}

export async function revalidateTag(tag: string): Promise<void> {
  // Later callers must not get a result that was requested before this call.
  for (const [storageKey, { tags }] of pendingMisses) {
    if (tags.includes(tag)) {
      pendingMisses.delete(storageKey);
    }
  }

  pendingTags.delete(tag);
  await writeTagToken(getStorage(), tag);
}

export async function clearStore(): Promise<void> {
  const currentStorage = getStorage();
  await currentStorage.clear();
  storage = undefined;
  ongoingRevalidations.clear();
  pendingMisses.clear();
  pendingTags.clear();
}
