#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { constants as osConstants } from 'node:os';
import { join, resolve } from 'node:path';

const workspaceRoot = resolve(
  process.env.ULTRAMODERN_WORKSPACE_ROOT ?? process.cwd(),
);
const from = join(workspaceRoot, 'package.json');
const require = createRequire(from);
const { resolveOwnedEffectCompiler } = require(
  '@modern-js/app-tools-extensions/internal-effect-payload',
);
const compiler = resolveOwnedEffectCompiler({ from });
if (compiler.kind !== 'owned') {
  throw new Error(
    `Owned Effect compiler is unavailable for ${process.platform}-${process.arch}; install a release with a payload for this host.`,
  );
}
const result = spawnSync(compiler.executable, ['--version'], {
  cwd: workspaceRoot,
  stdio: 'inherit',
});
if (result.error) throw result.error;
process.exit(
  result.status ??
    (result.signal ? 128 + osConstants.signals[result.signal] : 1),
);
