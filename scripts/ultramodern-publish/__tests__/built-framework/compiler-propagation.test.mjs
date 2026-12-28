// Consumer: Linux unit CI after a frozen install.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import compiler from '../../../tsrs-dts/compiler.cjs';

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
      compiler: process.env.EFFECT_TSGO_BIN,
      fast: process.env.TSRS_FAST,
      version: require(process.env.ULTRAMODERN_DTS_COMPILER_MODULE).version
    }));\n`,
  );
  const command = createReleaseBuildCommand([
    '@modern-js/app-tools-extensions',
  ]);
  const result = spawnSync(command.executable, command.args, {
    encoding: 'utf8',
    env: {
      ...process.env,
      TSRS_FAST: '',
      npm_execpath: packageManager,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const selected = JSON.parse(result.stdout);
  assert.equal(selected.compiler, compiler.getExePath());
  assert.equal(selected.fast, '1');
  assert.ok(selected.version);
  assert.equal(selected.version, compiler.typescriptVersion);
});
