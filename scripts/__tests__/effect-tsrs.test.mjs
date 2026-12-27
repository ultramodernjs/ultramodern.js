import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import provider from '../tsrs-dts/compiler.cjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const launcher = 'scripts/with-effect-tsrs.mjs';

test('launcher supplies a working DTS adapter for the selected fast compiler', () => {
  const result = spawnSync(
    process.execPath,
    [
      launcher,
      process.execPath,
      '--input-type=module',
      '-e',
      `import { pathToFileURL } from 'node:url';
       import { execFileSync } from 'node:child_process';
       const adapter = pathToFileURL(process.env.ULTRAMODERN_DTS_COMPILER_MODULE);
       const { default: { version } } = await import(adapter);
       const { default: getExePath } = await import(new URL('./getExePath.js', adapter));
       const executable = getExePath();
       console.log(JSON.stringify({
         fast: process.env.TSRS_FAST,
         selected: executable === process.env.EFFECT_TSGO_BIN,
         version,
         stamp: execFileSync(executable, ['--version'], { encoding: 'utf8' }),
       }));`,
    ],
    { cwd: root, encoding: 'utf8', env: { ...process.env, TSRS_FAST: '' } },
  );
  assert.equal(result.status, 0, result.stderr);
  const { fast, selected, version, stamp } = JSON.parse(result.stdout);
  assert.equal(fast, '1');
  assert.equal(selected, true);
  assert.ok(
    stamp.includes(`Version ${version}+effect-tsgo.${provider.effectVersion}`),
  );
});

test('compiler launcher preserves explicit assignment and leaves fast scheduling to tsrs', () => {
  for (const assignment of ['go', '']) {
    const result = spawnSync(
      process.execPath,
      [
        launcher,
        process.execPath,
        '-e',
        'console.log(process.env.TSRS_CHECKER_ASSIGNMENT)',
      ],
      {
        cwd: root,
        env: { ...process.env, TSRS_CHECKER_ASSIGNMENT: assignment },
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), assignment);
  }
});

test('launcher propagates the calling package manager’s failure', () => {
  const result = spawnSync(
    process.execPath,
    [launcher, 'pnpm', '-e', 'process.exit(42)'],
    {
      cwd: root,
      env: { ...process.env, npm_execpath: process.execPath },
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 42, result.stderr);
});

test('compiler launcher rejects an unpatched binary before executing the requested command', () => {
  const executionMarker = 'UNPATCHED_COMMAND_EXECUTED';
  const result = spawnSync(
    process.execPath,
    [
      launcher,
      process.execPath,
      '-e',
      `console.log(${JSON.stringify(executionMarker)})`,
    ],
    {
      cwd: root,
      env: { ...process.env, EFFECT_TSGO_BIN: process.execPath },
      encoding: 'utf8',
    },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /must select the official Effect tsrs executable/,
  );
  assert.ok(!result.stdout.includes(executionMarker));
});
