import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getArgv } from '@modern-js/utils';
import { provider as detectedProvider } from 'std-env';

export const DEPLOY_TARGETS = [
  'node',
  'vercel',
  'netlify',
  'ghPages',
  'cloudflare',
] as const;

export type DeployTarget = (typeof DEPLOY_TARGETS)[number];

export const DEPLOY_TARGET_FLAG = '--deploy-target';

const providerDeployTargets: Partial<Record<string, DeployTarget>> = {
  vercel: 'vercel',
  netlify: 'netlify',
  cloudflare: 'cloudflare',
  cloudflare_pages: 'cloudflare',
  cloudflare_workers: 'cloudflare',
};

export interface ResolvedDeployTarget {
  target: DeployTarget;
  /** The flag, `deploy.target` or `MODERNJS_DEPLOY` chose the target. */
  explicit: boolean;
}

export interface ResolveDeployTargetOptions {
  argv?: readonly string[];
  configTarget?: string | undefined;
  env?: string;
  provider?: string;
}

const readDeployTargetFlag = (argv: readonly string[]) => {
  for (const [index, arg] of argv.entries()) {
    if (arg === DEPLOY_TARGET_FLAG) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('-')) {
        throw new Error(`${DEPLOY_TARGET_FLAG} needs a value.`);
      }
      return value;
    }
    if (arg.startsWith(`${DEPLOY_TARGET_FLAG}=`)) {
      return arg.slice(DEPLOY_TARGET_FLAG.length + 1);
    }
  }
  return undefined;
};

const assertDeployTarget = (target: string, source: string): DeployTarget => {
  if (!(DEPLOY_TARGETS as readonly string[]).includes(target)) {
    throw new Error(
      `Unknown deploy target '${target}' from ${source}. Use one of: ${DEPLOY_TARGETS.join(', ')}.`,
    );
  }
  return target as DeployTarget;
};

/**
 * The one deploy-target resolver: `--deploy-target` > `deploy.target` >
 * `MODERNJS_DEPLOY` > detected CI provider > `node`. app-tools stores the
 * result in the app context once; config files that branch on the target call
 * it without `configTarget`.
 */
export const resolveDeployTarget = ({
  argv = getArgv(),
  configTarget,
  env = process.env['MODERNJS_DEPLOY'],
  provider = detectedProvider,
}: ResolveDeployTargetOptions = {}): ResolvedDeployTarget => {
  const explicit = (
    [
      [readDeployTargetFlag(argv), DEPLOY_TARGET_FLAG],
      [configTarget, 'deploy.target'],
      [env, 'MODERNJS_DEPLOY'],
    ] as const
  ).find(([target]) => target);
  if (explicit?.[0] !== undefined) {
    return {
      target: assertDeployTarget(explicit[0], explicit[1]),
      explicit: true,
    };
  }
  return {
    target: (provider && providerDeployTargets[provider]) || 'node',
    explicit: false,
  };
};

/**
 * The target `modern deploy` stages. Apps under another CLI meta name deploy
 * only when a flag, config or env chose the target explicitly.
 */
export const getDeployingTarget = ({
  deployTarget,
  metaName,
}: {
  deployTarget?: ResolvedDeployTarget;
  metaName: string;
}): DeployTarget | undefined =>
  deployTarget !== undefined &&
  (metaName === 'modern-js' || deployTarget.explicit)
    ? deployTarget.target
    : undefined;

type StagedTarget = Extract<DeployTarget, 'node' | 'cloudflare' | 'ghPages'>;

export interface DeployOutput {
  readonly target: StagedTarget;
  readonly stagingDirectory: string;
}

export interface DeployOutputContext {
  deployOutput?: DeployOutput | undefined;
}

export const resolveDeployOutputDirectory = (
  appDirectory: string,
  target: StagedTarget,
) => path.join(appDirectory, '.output', target);

/** Writers must never fall back to mutating a published target. */
export function getDeployStagingDirectory(
  { deployOutput }: DeployOutputContext,
  target: StagedTarget,
) {
  if (deployOutput?.target !== target) {
    throw new Error(`Missing active ${target} deploy staging directory.`);
  }
  return deployOutput.stagingDirectory;
}

interface DeployOutputApi {
  getAppContext(): DeployOutputContext & {
    appDirectory: string;
    metaName: string;
    deployTarget?: ResolvedDeployTarget;
  };
  updateAppContext(update: { deployOutput: DeployOutput | undefined }): void;
}

async function runStagedHooks(
  api: DeployOutputApi,
  deployOutput: DeployOutput,
  runHooks: () => Promise<void>,
) {
  api.updateAppContext({ deployOutput });
  try {
    await runHooks();
  } finally {
    api.updateAppContext({ deployOutput: undefined });
  }
}

/**
 * The exclusive directory protects a single target across CLI processes.
 * The old tree stays live through the last verifier. Both renames are on
 * the same filesystem and the previous tree is never inside the new one.
 */
export async function withDeployOutput(
  api: DeployOutputApi,
  runHooks: () => Promise<void>,
) {
  const context = api.getAppContext();
  const target = getDeployingTarget(context);
  if (target !== 'node' && target !== 'cloudflare' && target !== 'ghPages') {
    await runHooks();
    return;
  }

  const output = resolveDeployOutputDirectory(context.appDirectory, target);
  const root = path.dirname(output);
  const lock = path.join(root, `.${target}.deploy`);
  const previous = path.join(lock, 'previous');
  const stagingDirectory = path.join(root, `.${target}-${randomUUID()}`);
  await fs.mkdir(root, { recursive: true });
  try {
    await fs.mkdir(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(
      `A ${target} deployment is already in progress or was interrupted. Check ${lock}.`,
      { cause: error },
    );
  }

  let needsRestore = false;
  try {
    await fs.mkdir(stagingDirectory);
    try {
      await runStagedHooks(api, { target, stagingDirectory }, runHooks);

      try {
        await fs.rename(output, previous);
        needsRestore = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      await fs.rename(stagingDirectory, output);
      needsRestore = false;
    } catch (error) {
      if (needsRestore) {
        try {
          await fs.rename(previous, output);
          needsRestore = false;
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            `Failed to restore ${target} deployment. Previous output preserved at ${previous}.`,
          );
        }
      }
      throw error;
    } finally {
      await fs.rm(stagingDirectory, { recursive: true, force: true });
    }
  } finally {
    if (!needsRestore) await fs.rm(lock, { recursive: true, force: true });
  }
  return target;
}
