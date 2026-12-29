import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

test('root prepare installs an executable Git hook in an unbuilt checkout', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'root-prepare-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { scripts } = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
  );
  fs.writeFileSync(
    path.join(tmp, 'package.json'),
    JSON.stringify({ name: 'root-prepare-fixture', private: true, scripts }),
  );
  // Copy only the tracked hooks: the generated `.husky/_` must come from
  // `prepare`, not from the repo's own install.
  fs.cpSync(path.join(repoRoot, '.husky'), path.join(tmp, '.husky'), {
    recursive: true,
    filter: source => source !== path.join(repoRoot, '.husky/_'),
  });
  execFileSync('git', ['init', '-q'], { cwd: tmp });
  const env = { ...process.env };
  delete env['HUSKY'];
  env['PATH'] = [
    path.join(repoRoot, 'node_modules/.bin'),
    process.env['PATH'],
  ].join(path.delimiter);
  const result = spawnSync(scripts.prepare, {
    cwd: tmp,
    env,
    shell: true,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const hook = execFileSync(
    'git',
    ['rev-parse', '--git-path', 'hooks/pre-commit'],
    {
      cwd: tmp,
      encoding: 'utf8',
    },
  ).trim();
  fs.accessSync(path.resolve(tmp, hook), fs.constants.X_OK);
});
