import type { AppContext, CLIPluginExtends } from '@modern-js/plugin/cli';
import type { Entrypoint } from '@modern-js/types/cli/base';
import {
  ensureAbsolutePath,
  findExists,
  fs,
  JS_EXTENSIONS,
  MAIN_ENTRY_NAME,
} from '@modern-js/utils';
import path from 'path';
import type { AppToolsNormalizedConfig } from '../../types/config/base';
import type { AppToolsExtendHooksBase } from '../../types/plugin-base';
import {
  getFileSystemEntry,
  hasEntry,
  hasServerEntry,
} from './getFileSystemEntry';
import { isSubDirOrEqual } from './utils';

const ensureExtensions = (file: string) => {
  if (!Boolean(path.extname(file))) {
    return findExists(JS_EXTENSIONS.map(ext => `${file}${ext}`)) || file;
  }
  return file;
};

/**
 *
 * Lightweight method for whether it is a directory.
 */
const isDirectory = (file: string) => !Boolean(path.extname(file));

const ifAlreadyExists = (
  entrypoints: Entrypoint[],
  checked: Entrypoint,
): boolean =>
  entrypoints.some(entrypoint => {
    if (
      ensureExtensions(entrypoint.entry) === ensureExtensions(checked.entry)
    ) {
      // reset entryName
      checked.entryName = entrypoint.entryName;
      return true;
    }
    // filesystem routes entrypoint conflict with normal entrypoint.
    if (
      isSubDirOrEqual(entrypoint.entry, checked.entry) ||
      isSubDirOrEqual(checked.entry, entrypoint.entry)
    ) {
      throw new Error(
        `Entry configuration conflicts\n Your configuration: ${checked.entry}.\n Default entrypoint: ${entrypoint.entry}\n Please reset source.entries or set source.disableDefaultEntries to disable the default entry rules.`,
      );
    }

    return false;
  });

export const getBundleEntry = async (
  hooks: Pick<AppToolsExtendHooksBase<never>, 'checkEntryPoint'>,
  appContext: Pick<
    AppContext<CLIPluginExtends>,
    'appDirectory' | 'packageName'
  >,
  config: Pick<AppToolsNormalizedConfig, 'source'>,
) => {
  const { appDirectory, packageName } = appContext;
  const { disableDefaultEntries, entries, entriesDir, mainEntryName } =
    config.source;

  const defaults =
    disableDefaultEntries === true
      ? []
      : await getFileSystemEntry(hooks, appContext, config);

  // merge entrypoints from user config with directory convention.
  if (entries != null) {
    Object.entries(entries).forEach(([name, value]) => {
      const entryName = typeof value === 'string' ? value : value.entry;
      const entryFile = ensureAbsolutePath(appDirectory, entryName);
      const entryDir = path.dirname(entryFile);
      const customEntryFile = hasEntry(entryDir);
      const serverEntryFile = hasServerEntry(entryDir);
      const customEntry = typeof value === 'string' ? false : value.customEntry;
      const isAutoMount =
        typeof value === 'string' || value.disableMount !== true;
      const entrypoint: Entrypoint = {
        entryName: name,
        isMainEntry: false,
        entry:
          customEntry === true &&
          customEntryFile !== false &&
          customEntryFile !== ''
            ? customEntryFile
            : entryFile,
        absoluteEntryDir: isDirectory(entryFile)
          ? entryFile
          : path.dirname(entryFile),
        isAutoMount,
        fileSystemRoutes: fs.statSync(entryFile).isDirectory() ? {} : undefined,
        isCustomSourceEntry: true,
        customEntry,
        customServerEntry: customEntry === true ? serverEntryFile : false,
      };

      if (!ifAlreadyExists(defaults, entrypoint)) {
        defaults.push(entrypoint);
      }
    });
  }

  if (disableDefaultEntries !== true) {
    // find main entry point which server route is '/'.
    const entriesDirAbs = ensureAbsolutePath(appDirectory, entriesDir || '');
    const found = defaults.find(
      ({ entryName, entry, nestedRoutesEntry = '' }) =>
        entryName === packageName ||
        path.dirname(entry) === entriesDirAbs ||
        path.dirname(nestedRoutesEntry) === entriesDirAbs,
    );
    if (found !== undefined) {
      found.entryName = mainEntryName || MAIN_ENTRY_NAME;
      found.isMainEntry = true;
    }
  }
  return defaults;
};
