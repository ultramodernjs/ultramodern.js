// Consumer: Linux unit CI after validated same-run native payload staging.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import compilerOwner from '../../../../packages/solutions/app-tools-extensions/compiler/resolve.cjs';

test('release builds propagate the actual Effect tsrs compiler and DTS adapter', async t => {
  const { createReleaseBuildCommand } = await import(
    '../../build-bleedingdev-packages.mjs'
  );
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'modern-release-build-compiler-'),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packageManager = path.join(root, 'pnpm.cjs');
  fs.writeFileSync(
    packageManager,
    `console.log(JSON.stringify({
      args: process.argv.slice(2),
      compiler: process.env.EFFECT_TSGO_BIN,
      assignment: process.env.TSRS_CHECKER_ASSIGNMENT,
      adapter: process.env.ULTRAMODERN_DTS_COMPILER_MODULE
    }));\n`,
  );
  const owned = compilerOwner.resolveOwnedEffectCompiler({
    from: fileURLToPath(import.meta.url),
  });
  assert.equal(
    owned.kind,
    'owned',
    'native CI must stage the owned compiler first',
  );
  const command = createReleaseBuildCommand([
    '@modern-js/app-tools-extensions',
  ]);
  const result = spawnSync(command.executable, command.args, {
    encoding: 'utf8',
    env: {
      ...process.env,
      TSRS_CHECKER_ASSIGNMENT: '',
      npm_execpath: packageManager,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const selected = JSON.parse(result.stdout);
  assert.equal(selected.compiler, owned.executable);
  assert.equal(selected.assignment, 'locality');
  assert.equal(
    path.basename(selected.compiler),
    process.platform === 'win32' ? 'tsrs.exe' : 'tsrs',
  );
  assert.match(selected.adapter, /scripts[/\\]tsrs-dts[/\\]version\.cjs$/);
  assert.deepEqual(selected.args, [
    'exec',
    'nx',
    'run-many',
    '-t',
    'build',
    '-p',
    '@modern-js/app-tools-extensions',
    '--maxParallel=8',
    '--skipNxCache',
    '--skipRemoteCache',
  ]);
});
