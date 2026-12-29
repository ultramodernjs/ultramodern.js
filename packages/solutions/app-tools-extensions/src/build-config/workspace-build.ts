import { getArgv } from '@modern-js/utils';
import { resolveDeployTarget } from '../deploy-output/target';

export const WORKSPACE_LOCAL_BUILD_FLAG = '--workspace-local';

// Config evaluation precedes Commander parsing. The parallel server compiler
// receives this same argv, so discovery and every identity owner agree.
export function resolveWorkspaceBuildIntent(
  argv: readonly string[] = getArgv(),
): 'local' | 'release' | undefined {
  const command = argv[0];
  if (command !== 'build' && command !== 'deploy') return undefined;
  if (!argv.includes(WORKSPACE_LOCAL_BUILD_FLAG)) return 'release';
  const target = resolveDeployTarget({ argv, env: '', provider: '' });
  if (command !== 'build' || !target.explicit || target.target !== 'node') {
    throw new Error(
      `${WORKSPACE_LOCAL_BUILD_FLAG} requires build --deploy-target node, not a deployment.`,
    );
  }
  return 'local';
}
