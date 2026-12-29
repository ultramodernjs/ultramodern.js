import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import provider from '../tsrs-dts/compiler.cjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
for (const [directory, checkScript = 'build'] of [
  ['scripts/prebundle'],
  ['scripts/check-doc-bundle'],
  ['scripts/check-changeset'],
  ['scripts/check-dependencies'],
  ['scripts/release-note'],
  ['scripts/release-version'],
  ['packages/toolkit/ultramodern-create', 'type-check'],
  ['packages/toolkit/mcp-apps', 'typecheck'],
]) {
  assert.ok(directory);
  const cwd = join(root, directory);
  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));

  /**
   * @param {string} script
   * @param {string[]} extraArgs
   * @param {number} timeout
   */
  function runScript(script, extraArgs, timeout) {
    const [command, ...args] = manifest.scripts[script].split(/\s+/u);
    const result = spawnSync(
      command === 'node' ? process.execPath : command,
      [...args, ...extraArgs],
      {
        cwd,
        encoding: 'utf8',
        timeout,
        env: {
          ...process.env,
          PATH: [
            join(cwd, 'node_modules', '.bin'),
            join(root, 'node_modules', '.bin'),
            process.env['PATH'],
          ].join(delimiter),
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  }

  const scripts = checkScript === 'build' ? ['build', 'dev'] : [checkScript];
  for (const script of scripts) {
    test(`${directory} ${script} executes the Effect compiler`, () => {
      const output = runScript(script, ['--version'], 5000);
      assert.ok(output.includes(`+effect-tsgo.${provider.effectVersion}`));
      assert.ok(output.includes(`tsrs ${provider.tsrsVersion}`));
    });
  }

  test(`${directory} ${checkScript} checks its real project without emitting`, () => {
    runScript(checkScript, ['--noEmit'], 120000);
  });
}
