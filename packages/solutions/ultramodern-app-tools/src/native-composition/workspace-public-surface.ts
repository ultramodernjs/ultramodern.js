import path from 'node:path';
import type { AppTools, CliPlugin } from '@modern-js/app-tools/cli-config';
import { getArgv } from '@modern-js/utils';
import { execa } from '@modern-js/utils/execa';

export const REQUIRE_PUBLIC_ORIGIN = '--require-public-origin';

/** Crawler files belong to the immutable build, not a post-build deploy step. */
export const workspacePublicSurfacePlugin = (
  workspaceRoot: string,
  appId: string,
): CliPlugin<AppTools> => ({
  name: '@modern-js/ultramodern-public-surface',
  pre: ['@modern-js/headless-cloudflare-worker', '@modern-js/plugin-ssg'],
  post: ['@modern-js/ultramodern-release-envelope'],
  setup(api) {
    api.onAfterBuild(async () => {
      const { target } = api.getAppContext().deployTarget;
      if (target !== 'node' && target !== 'cloudflare') return;
      // This is the generated workspace's pinned CLI, not a dependency of
      // app-tools. Resolve it only at build time, never during scaffolding.
      await execa(
        process.execPath,
        [
          path.join(
            workspaceRoot,
            'node_modules/@modern-js/ultramodern-create/bin/run.js',
          ),
          'ultramodern',
          'public-surface',
          '--app',
          appId,
          '--target',
          target === 'cloudflare' ? 'cloudflare-dist' : 'dist',
          ...(getArgv().includes(REQUIRE_PUBLIC_ORIGIN)
            ? [REQUIRE_PUBLIC_ORIGIN]
            : []),
        ],
        {
          cwd: workspaceRoot,
          env: { ULTRAMODERN_WORKSPACE_ROOT: workspaceRoot },
        },
      );
    });
  },
});
