import type { AppToolsNormalizedConfig } from '@modern-js/app-tools';

export type SSRMode = 'string' | 'stream' | false;

/**
 * Unified SSR mode resolution function.
 * Priority:
 * 1. If SSG is enabled, use SSG configuration (SSG takes precedence over SSR when both are configured)
 * 2. User's explicit server.ssr/server.ssrByEntries config
 * 3. Otherwise return false (no SSR)
 */
export function resolveSSRMode(params: {
  entry?: string | undefined;
  config: AppToolsNormalizedConfig;
  appDirectory?: string | undefined;
  nestedRoutesEntry?: string | undefined;
}): SSRMode {
  const { entry, config, nestedRoutesEntry } = params;

  // 1. Check if SSG is enabled first (SSG takes precedence over SSR when both are configured)
  const byEntry = config.output?.ssgByEntries;
  const hasEntry = entry !== undefined && entry !== '';
  const globalSsg = Boolean(config.output?.ssg);
  if (
    globalSsg ||
    (byEntry !== undefined &&
      (hasEntry ? Boolean(byEntry[entry]) : Object.keys(byEntry).length > 0))
  ) {
    return nestedRoutesEntry !== undefined && nestedRoutesEntry !== ''
      ? 'stream'
      : 'string';
  }

  const override = hasEntry ? config.server?.ssrByEntries?.[entry] : undefined;
  const ssr =
    override === undefined || override === false
      ? config.server?.ssr
      : override;
  if (ssr === undefined || ssr === false) return false;
  return ssr !== true && ssr.mode === 'string' ? 'string' : 'stream';
}
