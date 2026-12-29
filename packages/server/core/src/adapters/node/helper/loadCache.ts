import type { CacheOption, Container } from '@modern-js/types';
import { requireExistModule, SERVER_DIR } from '@modern-js/utils';
import path from 'path';
import type { CacheConfig } from '../../../types';

const CACHE_FILENAME = 'cache';

interface CacheMod {
  customContainer?: Container;
  cacheOption?: CacheOption;
}

export async function loadCacheConfig(
  pwd: string,
): Promise<CacheConfig | undefined> {
  const serverCacheFilepath = path.resolve(pwd, SERVER_DIR, CACHE_FILENAME);
  const mod: CacheMod | undefined = await requireExistModule(
    serverCacheFilepath,
    {
      interop: false,
    },
  );

  const strategy = mod?.cacheOption;
  if (mod != null && strategy != null && strategy !== false) {
    return { strategy, container: mod.customContainer };
  }

  return undefined;
}
