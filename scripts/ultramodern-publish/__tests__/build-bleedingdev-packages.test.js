// Consumer: publish-bleedingdev.yml prepare-release build.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const scriptPath = path.resolve(__dirname, '../build-bleedingdev-packages.mjs');

test('release build commands select the compiler wrapper and uncached package graph', async () => {
  const { createReleaseBuildCommand } = await import(
    '../build-bleedingdev-packages.mjs'
  );
  const command = createReleaseBuildCommand([
    '@modern-js/app-tools-extensions',
  ]);
  assert.equal(command.executable, process.execPath);
  assert.deepEqual(command.args, [
    path.resolve(__dirname, '../../with-effect-tsrs.mjs'),
    'pnpm',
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

test('release build rejects dirty source before inspecting Nx projects', t => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'modern-release-build-dirty-'),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, 'bin');
  const buildCallLog = path.join(root, 'build-calls.log');
  fs.mkdirSync(binDir);
  const fakeGit = path.join(binDir, 'git');
  fs.writeFileSync(
    fakeGit,
    [
      '#!/bin/sh',
      'if [ "$1" = "rev-parse" ]; then',
      "  printf '%s\\n' aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      '  exit 0',
      'fi',
      'if [ "$1" = "status" ]; then',
      "  printf '?? untracked.txt\\0'",
      '  exit 0',
      'fi',
      'exit 2',
      '',
    ].join('\n'),
  );
  fs.chmodSync(fakeGit, 0o755);
  const fakePnpm = path.join(binDir, 'pnpm');
  fs.writeFileSync(
    fakePnpm,
    [
      '#!/bin/sh',
      'printf \'invoked\\n\' >> "$BUILD_CALL_LOG"',
      'exit 0',
      '',
    ].join('\n'),
  );
  fs.chmodSync(fakePnpm, 0o755);

  const result = spawnSync(process.execPath, [scriptPath], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      BUILD_CALL_LOG: buildCallLog,
    },
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /release source worktree is not clean/i);
  assert.match(result.stderr, /untracked\.txt/);
  assert.equal(fs.existsSync(buildCallLog), false, 'pnpm must not be invoked');
});
