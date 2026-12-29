import type { CLIPluginAPI } from '@modern-js/plugin';
import type { Entrypoint } from '@modern-js/types';
import { getEntryOptions, isApiOnly } from '@modern-js/utils';
import type { AppNormalizedConfig, AppTools } from '../types';
import { isMainEntry } from '../utils/routes';
import type { InfoOptions } from '../utils/types';

export interface EntryInfo {
  entryName: string;
  isMainEntry: boolean;
  entry: string;
  isAutoMount: boolean;
  isCustomSourceEntry: boolean;
  customEntry: boolean;
  ssr: boolean | 'stream' | 'string';
  ssg: boolean;
}

export interface ProjectInfo {
  entries: EntryInfo[];
  apiOnly: boolean;
}

export const info = async (
  api: CLIPluginAPI<AppTools>,
  options: InfoOptions = {},
): Promise<void> => {
  const normalizedConfig = api.getNormalizedConfig() as AppNormalizedConfig;
  const appContext = api.getAppContext();
  const hooks = api.getHooks();

  const apiOnly = await isApiOnly(
    appContext.appDirectory,
    normalizedConfig.source?.entriesDir,
    appContext.apiDirectory,
  );

  if (apiOnly) {
    const projectInfo: ProjectInfo = {
      entries: [],
      apiOnly: true,
    };
    printProjectInfo(projectInfo, options.json);
    return;
  }

  const [{ getBundleEntry }] = await Promise.all([
    import('../plugins/analyze/getBundleEntry.js'),
  ]);

  // get runtime entry points
  const { entrypoints } = await hooks.modifyEntrypoints.call({
    entrypoints: await getBundleEntry(
      hooks,
      appContext as any,
      normalizedConfig,
    ),
  });

  const {
    source: { mainEntryName },
    server: { ssr, ssrByEntries },
    output: { ssg, ssgByEntries },
  } = normalizedConfig;
  const { packageName } = appContext;

  const entries: EntryInfo[] = entrypoints.map((entrypoint: Entrypoint) => {
    const { entryName, entry, isAutoMount, isCustomSourceEntry, customEntry } =
      entrypoint;
    const isMain = isMainEntry(entryName, mainEntryName);

    // Get SSR options for this entry
    const ssrOptions = getEntryOptions(
      entryName,
      isMain,
      ssr,
      ssrByEntries,
      packageName,
    );

    // Get SSG options for this entry
    const ssgOptions = getEntryOptions(
      entryName,
      isMain,
      ssg,
      ssgByEntries,
      packageName,
    );

    // Determine SSR mode
    let ssrMode: boolean | 'stream' | 'string' = false;
    if (Boolean(ssrOptions)) {
      if (typeof ssrOptions === 'boolean') {
        // When ssr is boolean true, default mode is 'stream'
        ssrMode = 'stream';
      } else if (typeof ssrOptions === 'object') {
        // When ssr is object, default mode is 'stream' unless explicitly set to 'string'
        ssrMode = ssrOptions.mode === 'string' ? 'string' : 'stream';
      }
    }

    return {
      entryName,
      isMainEntry: isMain,
      entry,
      isAutoMount: isAutoMount ?? true,
      isCustomSourceEntry: isCustomSourceEntry ?? false,
      customEntry: customEntry ?? false,
      ssr: ssrMode,
      ssg: Boolean(ssgOptions),
    };
  });

  const projectInfo: ProjectInfo = {
    entries,
    apiOnly: false,
  };

  printProjectInfo(projectInfo, options.json);
};

function printProjectInfo(projectInfo: ProjectInfo, jsonOnly?: boolean): void {
  const json = JSON.stringify(projectInfo, null, 2);
  if (Boolean(jsonOnly)) {
    process.stdout.write(`${json}\n`);
    return;
  }

  const lines = [
    '',
    '===== Modern.js Project Info =====',
    '',
    json,
    '',
    '===== Entry Details =====',
    '',
  ];

  if (projectInfo.apiOnly) {
    lines.push('This is an API-only project (no page entries).');
  } else if (projectInfo.entries.length === 0) {
    lines.push('No entries found.');
  } else {
    for (const entry of projectInfo.entries) {
      lines.push(
        `Entry: ${entry.entryName}`,
        `  - Path: ${entry.entry}`,
        `  - Main Entry: ${entry.isMainEntry}`,
        `  - Auto Mount: ${entry.isAutoMount}`,
        `  - Custom Entry: ${entry.customEntry}`,
        `  - Custom Source Entry: ${entry.isCustomSourceEntry}`,
        '  - Rendering Mode:',
      );
      if (entry.ssg) {
        lines.push('    - SSG: enabled');
      } else if (Boolean(entry.ssr)) {
        lines.push(`    - SSR: ${entry.ssr} mode`);
      } else {
        lines.push('    - CSR: enabled (default)');
      }
      lines.push('');
    }
  }

  process.stdout.write(`${lines.join('\n')}\n`);
}
