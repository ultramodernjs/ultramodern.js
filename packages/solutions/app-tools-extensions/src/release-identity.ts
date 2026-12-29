import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolveWorkspaceBuildIntent } from './build-config/workspace-build';

export { WORKSPACE_LOCAL_BUILD_FLAG } from './build-config/workspace-build';

// The framework initializes this fixed reader before authored config observation.
// Its commands remain private; authored subprocess APIs keep their own guards.
const invokeGit = execFileSync;
const BUILD_MARKER_NAMESPACE =
  'ultramodern-delivery-unit-release-build-marker:v1';
const PROMOTABLE_SOURCE_REVISION_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

export type UltramodernReleaseIdentity = {
  buildMarker: string;
  sourceRevision: string;
};

// Inherited GIT_* variables (git hooks export GIT_DIR and GIT_INDEX_FILE)
// would make git describe some other repository than `workspaceRoot`.
const workspaceGitEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.toUpperCase().startsWith('GIT_')) {
      delete env[name];
    }
  }
  return env;
};

const gitOutput = (
  workspaceRoot: string,
  args: string[],
): string | undefined => {
  try {
    return invokeGit('git', args, {
      cwd: workspaceRoot,
      encoding: 'utf8',
      env: workspaceGitEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
};

export const createUltramodernReleaseBuildMarker = ({
  generationBuildMarker,
  sourceRevision,
  unitId,
}: {
  generationBuildMarker: string;
  sourceRevision: string;
  unitId: string;
}): string =>
  createHash('sha256')
    .update(
      `${BUILD_MARKER_NAMESPACE}:${unitId}:${generationBuildMarker}:${sourceRevision}`,
    )
    .digest('hex');

export const resolveUltramodernSourceRevision = (
  workspaceRoot = process.cwd(),
  configuredSourceRevision?: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string => {
  // A local compile may bake topology loopback addresses into any bundle.
  // Neither clean Git nor an authenticated override can promote those bytes.
  if (resolveWorkspaceBuildIntent() === 'local') return 'workspace';
  const configuredArgumentValue = configuredSourceRevision?.trim();
  const configuredEnvironmentValue =
    environment['ULTRAMODERN_SOURCE_REVISION']?.trim();
  const configuredArgument =
    configuredArgumentValue !== undefined &&
    configuredArgumentValue !== '' &&
    configuredArgumentValue !== 'workspace'
      ? configuredArgumentValue
      : undefined;
  const configuredEnvironment =
    configuredEnvironmentValue !== undefined &&
    configuredEnvironmentValue !== '' &&
    configuredEnvironmentValue !== 'workspace'
      ? configuredEnvironmentValue
      : undefined;
  if (
    configuredArgument !== undefined &&
    configuredEnvironment !== undefined &&
    configuredArgument !== configuredEnvironment
  ) {
    throw new Error(
      `Configured source revision ${configuredArgument} does not match environment source revision ${configuredEnvironment}.`,
    );
  }
  const configured = configuredArgument ?? configuredEnvironment;
  const gitRoot = gitOutput(workspaceRoot, ['rev-parse', '--show-toplevel']);
  if (gitRoot === undefined || gitRoot === '') {
    // Source archives and synthetic non-Git proofs can provide an externally
    // authenticated immutable revision. Git worktrees are handled below so
    // this override can never conceal dirty or mismatched checkout bytes.
    if (configured === undefined) {
      return 'workspace';
    }
    if (!PROMOTABLE_SOURCE_REVISION_PATTERN.test(configured)) {
      throw new Error(
        `Configured source revision ${configured} must be an exact lowercase 40- or 64-character Git object ID.`,
      );
    }
    return configured;
  }

  const revision = gitOutput(gitRoot, ['rev-parse', 'HEAD']);
  const status = gitOutput(gitRoot, [
    'status',
    '--porcelain',
    '--untracked-files=all',
  ]);
  if (
    revision === undefined ||
    revision === '' ||
    status === undefined ||
    status.length > 0
  ) {
    // Development remains usable, but the release-envelope gate rejects this
    // non-promotable identity. Never label dirty bytes with the clean HEAD.
    return 'workspace';
  }
  if (!PROMOTABLE_SOURCE_REVISION_PATTERN.test(revision)) {
    return 'workspace';
  }
  if (configured !== undefined && configured !== revision) {
    throw new Error(
      `Configured source revision ${configured} does not match clean Git HEAD ${revision}.`,
    );
  }

  return revision;
};

/**
 * The one release identity of a delivery unit, resolvable before its build.
 *
 * For a clean source revision the build marker is a 64-hex digest of the unit
 * id, its generation marker and the revision. API bundles carry it, and a UI
 * unit's renderer adopts it as its `buildId`, so contracts, release plans and
 * Worker names derived from it before the build match the built
 * `ultramodern-build.json`, `renderer-build.json`, chunk banners and envelope.
 * A dirty or non-Git checkout yields the non-promotable `workspace` identity.
 */
export const resolveUltramodernReleaseIdentity = ({
  generationBuildMarker,
  sourceRevision: configuredSourceRevision,
  unitId,
  workspaceRoot,
  environment,
}: {
  generationBuildMarker: string;
  sourceRevision?: string;
  unitId: string;
  workspaceRoot?: string;
  environment?: Readonly<Record<string, string | undefined>>;
}): UltramodernReleaseIdentity => {
  const explicitSourceRevision = configuredSourceRevision?.trim();
  const sourceRevision = resolveUltramodernSourceRevision(
    workspaceRoot,
    explicitSourceRevision,
    environment,
  );
  return {
    buildMarker:
      sourceRevision === 'workspace'
        ? generationBuildMarker
        : createUltramodernReleaseBuildMarker({
            generationBuildMarker,
            sourceRevision,
            unitId,
          }),
    sourceRevision,
  };
};
