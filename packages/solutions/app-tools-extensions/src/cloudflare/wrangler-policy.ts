import {
  ASSETS_BINDING,
  PUBLIC_ASSETS_DIRECTORY,
  WORKER_ENTRY,
} from './constants';
import type { CloudflarePublicationMode } from './mode';
import { isRecord } from './utils';

// Only site identity, provider routing and static assets survive without a
// Worker. An allowlist also rejects new binding kinds unknown to this build.
const staticFields = new Set([
  '$schema',
  'account_id',
  'assets',
  'compatibility_date',
  'name',
  'preview_urls',
  'route',
  'routes',
  'workers_dev',
]);
const staticAssetFields = new Set([
  'directory',
  'html_handling',
  'not_found_handling',
]);

const invalid = (message: string) =>
  new Error(`Invalid wrangler.json: ${message}`);

function assertStaticFields(
  config: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
) {
  for (const field of Object.keys(config)) {
    if (!allowed.has(field)) {
      throw invalid(
        `${label}.${field} is not supported with deploy.worker.mode: 'assets-only'. Remove it for static delivery.`,
      );
    }
  }
}

function assertEnvironment(
  config: Record<string, unknown>,
  mode: CloudflarePublicationMode,
  label: string,
) {
  if (mode === 'assets-only') {
    assertStaticFields(config, staticFields, label);
  } else if (config['main'] !== WORKER_ENTRY) {
    throw invalid(`${label}.main must be ${WORKER_ENTRY} in Worker mode.`);
  }

  const assets = config['assets'];
  if (!isRecord(assets)) {
    throw invalid(`${label}.assets must be an object.`);
  }
  if (assets['directory'] !== `./${PUBLIC_ASSETS_DIRECTORY}`) {
    throw invalid(
      `${label}.assets.directory must be ./${PUBLIC_ASSETS_DIRECTORY}.`,
    );
  }
  if (mode === 'worker') {
    if (assets['binding'] !== ASSETS_BINDING) {
      throw invalid(
        `${label}.assets.binding must be ${ASSETS_BINDING} in Worker mode.`,
      );
    }
    if (assets['run_worker_first'] !== true) {
      throw invalid(
        `${label}.assets.run_worker_first must be true for Worker dispatch. For a fully prerendered site, remove this field and set deploy.worker.mode: 'assets-only'.`,
      );
    }
    return;
  }

  assertStaticFields(assets, staticAssetFields, `${label}.assets`);
  if (assets['html_handling'] !== 'auto-trailing-slash') {
    throw invalid(
      `${label}.assets.html_handling must be 'auto-trailing-slash' in assets-only mode.`,
    );
  }
  if (
    assets['not_found_handling'] !== 'none' &&
    assets['not_found_handling'] !== '404-page'
  ) {
    throw invalid(
      `${label}.assets.not_found_handling must be 'none' or '404-page' in assets-only mode, not a SPA fallback.`,
    );
  }
}

/** Validate an emitted configuration without filling in missing or damaged fields. */
export function assertWranglerMode(
  wrangler: unknown,
  mode: CloudflarePublicationMode,
): void {
  const label = 'deploy.worker.wrangler';
  if (!isRecord(wrangler)) {
    throw invalid(`${label} must be an object.`);
  }
  const { env, ...base } = wrangler;
  assertEnvironment(base, mode, label);
  if (env === undefined) return;
  if (!isRecord(env)) {
    throw invalid(`${label}.env must be an object.`);
  }
  for (const [name, environment] of Object.entries(env)) {
    const path = `${label}.env.${name}`;
    if (!isRecord(environment)) {
      throw invalid(`${path} must be an object.`);
    }
    // Wrangler inherits the assets block as a whole; a named block replaces it.
    assertEnvironment({ ...base, ...environment }, mode, path);
  }
}
