import type { InternalPlugins } from '@modern-js/types';

export {
  DEFAULT_ENTRY_NAME,
  MAIN_ENTRY_NAME,
  NESTED_ROUTE_SPEC_FILE,
  ROUTE_SPEC_FILE,
  SERVER_BUNDLE_DIRECTORY,
  SERVER_PLUGIN_BFF,
  SERVER_PLUGIN_POLYFILL,
  SERVER_RENDER_FUNCTION_NAME,
} from '../universal/constants';

export const JS_EXTENSIONS = ['.js', '.ts', '.jsx', '.tsx'];

/**
 * server side bundles directory, which relative to dist.
 */
export const SERVER_WORKER_BUNDLE_DIRECTORY = 'worker';

/**
 * entry name pattern used for ajv pattern properties.
 */
export const ENTRY_NAME_PATTERN = '^[a-zA-Z0-9_-]+$';

/**
 * loadbale manifest json file
 */
export const LOADABLE_STATS_FILE = 'loadable-stats.json';

/**
 * internal specified folder
 */
export const API_DIR = 'api';

/**
 * Default BFF API prefix
 */
export const DEFAULT_API_PREFIX = '/api';

export const SERVER_DIR = 'server';

/** Private script-free HTML templates, keyed by the original HTML asset path. */
export const SSG_TEMPLATE_DIRECTORY = `${SERVER_DIR}/ssg-templates`;

export const SHARED_DIR = 'shared';

/**
 * Project root tsconfig filename.
 */
export const TS_CONFIG_FILENAME = 'tsconfig.json';

/**
 * Convention filename of the server-side tsconfig. When it exists next to
 * `tsconfig.json`, it is used to compile `api/`, `server/` and `shared/` and
 * to run them at dev time, without any `server.tsconfigPath` configuration.
 */
export const SERVER_TSCONFIG_FILENAME = 'tsconfig.server.json';

/**
 * Modern.config.ts cached dir
 */
export const CONFIG_CACHE_DIR = './node_modules/.cache/bundle-require';

export const CONFIG_FILE_EXTENSIONS = ['.js', '.ts', '.mjs'];

/**
 * Serialized config path
 */
export const OUTPUT_CONFIG_FILE = 'modern.config.json';

/**
 * Default runtime config filename
 */
export const DEFAULT_RUNTIME_CONFIG = 'modern.runtime';

/**
 * Routes manifest filename
 */
export const ROUTE_MANIFEST_FILE = 'routes-manifest.json';

/**
 * directory name for loader routes
 */
export const LOADER_ROUTES_DIR = `loader-routes`;
/**
 * default host for dev
 */
export const DEFAULT_DEV_HOST = '0.0.0.0';

export const INTERNAL_RUNTIME_PLUGINS: InternalPlugins = {
  '@modern-js/runtime': '@modern-js/runtime/cli',
};
