import { fs, getArgv, upath } from '@modern-js/utils';
import { provider as detectedProvider } from 'std-env';
import { getBuildConfigEnvironment } from '../build-config/build-environment';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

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
  env = getBuildConfigEnvironment('MODERNJS_DEPLOY'),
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

/**
 * Hold a per-target lock until publication or restoration is complete. A failed
 * restoration deliberately leaves the lock containing the only good copy.
 */
export function withDeployOutput(
  api: DeployOutputApi,
  runHooks: () => Promise<void>,
): Promise<StagedTarget | undefined> {
  const context = api.getAppContext();
  const target = getDeployingTarget(context);
  if (target !== 'node' && target !== 'cloudflare' && target !== 'ghPages') {
    return Promise.try(runHooks).then(() => undefined);
  }

  const output = resolveDeployOutputDirectory(context.appDirectory, target);
  const root = path.dirname(output);
  const lock = path.join(root, `.${target}.deploy`);
  const previous = path.join(lock, 'previous');
  const stagingDirectory = path.join(root, `.${target}-${crypto.randomUUID()}`);
  const remove = { recursive: true, force: true };
  let needsRestore = false;

  const acquire = () =>
    fs.promises.mkdir(lock).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
      throw new Error(
        `A ${target} deployment is already in progress or was interrupted. Check ${lock}.`,
        { cause: error },
      );
    });

  const backup = () =>
    fs.promises.rename(output, previous).then(
      () => {
        needsRestore = true;
      },
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      },
    );
  const rollback = (error: unknown): Promise<never> => {
    if (!needsRestore) throw error;
    return fs.promises.rename(previous, output).then(
      () => {
        needsRestore = false;
        throw error;
      },
      rollbackError => {
        throw new AggregateError(
          [error, rollbackError],
          `Failed to restore ${target} deployment. Previous output preserved at ${previous}.`,
        );
      },
    );
  };

  const stage = () =>
    Promise.try(() => {
      api.updateAppContext({ deployOutput: { target, stagingDirectory } });
      return runHooks();
    })
      .finally(() => {
        api.updateAppContext({ deployOutput: undefined });
      })
      .then(backup)
      .then(() => fs.promises.rename(stagingDirectory, output))
      .then(() => {
        needsRestore = false;
      }, rollback)
      .finally(() => fs.promises.rm(stagingDirectory, remove));

  return fs.promises
    .mkdir(root, { recursive: true })
    .then(acquire)
    .then(() =>
      fs.promises
        .mkdir(stagingDirectory)
        .then(stage)
        .finally(() =>
          needsRestore ? undefined : fs.promises.rm(lock, remove),
        ),
    )
    .then(() => target);
}
