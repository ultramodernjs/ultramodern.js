import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type BrowserManifestAddressOptions,
  resolveBrowserManifestAddress,
} from '@modern-js/surface-resolution';
import { resolveDeployTarget } from '../deploy-output/target';
import {
  DEVELOPMENT_OVERLAY_PATH,
  type DevelopmentOverlay,
  findWorkspaceRoot,
} from '../workspace-topology';
import { getBuildConfigEnvironment } from './build-environment';
import { resolveWorkspaceBuildIntent } from './workspace-build';

type WorkspaceRemote = {
  /** The consuming config, not the process cwd. */
  from: string;
  id: string;
  portEnv: string;
};

// Read the same current overlay and override as the workspace dev server. The
// scaffold's original port can be stale by the time the workspace is built.
function localRemote({ from, id, portEnv }: WorkspaceRemote) {
  const root = findWorkspaceRoot(path.dirname(fileURLToPath(from)));
  if (root === undefined)
    throw new Error(`No workspace topology for remote ${id}.`);
  const overlay: DevelopmentOverlay = JSON.parse(
    readFileSync(path.join(root, DEVELOPMENT_OVERLAY_PATH), 'utf8'),
  );
  const defaultPort = Number(overlay.ports?.[id]);
  const port = Number(getBuildConfigEnvironment(portEnv) ?? defaultPort);
  const manifest = overlay.manifests?.[id];
  // Rebase the generated loopback address only, not a custom overlay URL.
  const manifestUrl =
    typeof manifest === 'string' &&
    manifest !== `http://localhost:${defaultPort}/mf-manifest.json`
      ? manifest
      : undefined;
  return { port, manifestUrl };
}

/** Adapt build environment leases and MF's name@URL syntax to discovery policy. */
export function createRemoteManifestUrl(
  options: BrowserManifestAddressOptions & { workspace?: WorkspaceRemote },
): string {
  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(
      [
        options.manifestEnv,
        options.publicUrlEnv,
        'ULTRAMODERN_CLOUDFLARE_WORKERS_DEV_SUBDOMAIN',
      ].map(name => [name, getBuildConfigEnvironment(name)]),
    ),
    MODERNJS_DEPLOY: resolveDeployTarget().target,
  };
  const intent = resolveWorkspaceBuildIntent();
  const environment =
    intent ?? getBuildConfigEnvironment('NODE_ENV') ?? 'production';
  const explicitManifest = env[options.manifestEnv]?.trim();
  if (
    intent === 'local' &&
    (explicitManifest ?? '') === '' &&
    (env[options.publicUrlEnv]?.trim() ?? '') === ''
  ) {
    const { port, manifestUrl } =
      options.workspace === undefined
        ? { port: Number(options.port), manifestUrl: undefined }
        : localRemote(options.workspace);
    env[options.manifestEnv] = manifestUrl;
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`Remote ${options.mfName}: invalid local port ${port}.`);
    }
    options = { ...options, port };
  }
  const address = resolveBrowserManifestAddress(env, options, environment);
  if (!address.ok)
    throw new Error(`Remote ${options.mfName}: ${address.reason}`);
  return explicitManifest || `${options.mfName}@${address.manifestUrl}`;
}
