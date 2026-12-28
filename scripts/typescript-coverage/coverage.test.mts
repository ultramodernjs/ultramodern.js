import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fingerprint, lostCoverage, regressions } from './compare.mts';
import { parseOutput, probe, proveSources, verifyProbe } from './compiler.mts';
import { inventory, plan } from './projects.mts';

const sample = {
  file: 'one.ts',
  line: 9,
  column: 12,
  severity: 'error',
  code: 2322,
  message: 'incompatible types',
};
test('regressions cannot trade a fix for a new defect, lose a project, or hide an Effect failure', () => {
  const key = fingerprint('strict/a', sample, 'const x = 1;');
  const debt = new Map([[key, 1]]);
  assert.notEqual(fingerprint('strict/b', sample, 'const x = 1;'), key);
  assert.notEqual(fingerprint('strict/a', sample, 'const y = 1;'), key);
  assert.equal(
    fingerprint('strict/a', { ...sample, line: 11 }, 'const x = 1;'),
    key,
  );
  assert.equal(regressions(debt, key, sample), false);
  assert.equal(regressions(debt, key, sample), true);
  assert.equal(
    regressions(new Map([[key, 1]]), key, { ...sample, code: 377001 }),
    true,
  );
  assert.deepEqual(
    lostCoverage(
      [{ name: 'project/a', files: ['one.ts', 'deleted.ts'], blocking: [] }],
      [],
      new Set(['one.ts']),
    ),
    [{ name: 'project/a', file: 'one.ts' }],
  );
});

test('compiler failures never turn into empty success and global diagnostics survive', () => {
  for (const [text, status] of [
    ['', 0],
    ['crashed', 2],
    ['a.ts(2,3): error TS2322: fail', null],
  ] as const) {
    assert.throws(() =>
      parseOutput(text, status, 'tsconfig.json', 'project/a'),
    );
  }
  const { diagnostics, files } = parseOutput(
    `error TS18003: No inputs were found.\nsource (test).ts(8,3): error TS2304: Name not found\n  detail\n${resolve('source (test).ts')}\n`,
    2,
    'tsconfig.json',
    'project/a',
  );
  assert.equal(diagnostics[0]?.code, 18003);
  assert.equal(diagnostics[1]?.message, 'Name not found\n  detail');
  assert.ok(files.has('source (test).ts'));
});

test('coverage requires a specific error on the inserted line, not a file listing', () => {
  const proof = probe('one.ts', 'export {};', 7, './helper.ts');
  const type = {
    ...sample,
    line: proof.line,
    code: 2304,
    message: `Cannot find name '${proof.marker}'.`,
  };
  const fx = { ...sample, line: proof.effectLine!, code: 377001 };
  assert.deepEqual(
    verifyProbe(proof, [
      { ...type, message: 'another name' },
      { ...fx, line: 3 },
    ]),
    { type: false, effect: false },
  );
  assert.deepEqual(verifyProbe(proof, [type, fx]), {
    type: true,
    effect: true,
  });
  assert.equal(
    verifyProbe(proof, [type, fx, { ...fx, line: fx.line + 1 }]).effect,
    false,
  );
});

test('the installed Effect compiler catches JS, declarations, TS and retains project references', async () => {
  const compiler = createRequire(import.meta.url)('../tsrs-dts/compiler.cjs');
  const files = inventory([
    'tests/integration/source-code-build/app/tsconfig.json',
    'scripts/with-effect-tsrs.mjs',
    'packages/toolkit/types/server/utils.d.ts',
    'packages/solutions/app-tools-extensions/tests/native-server-compiler.test.ts',
    'tests/ultramodern-renderers/octane-admission/src/Signals.tsrx',
  ]);
  const tasks = plan(files, compiler.executable);
  for (const project of [...tasks.projects, ...tasks.strict])
    assert.deepEqual(Reflect.get(project.config, 'references'), [
      { path: '../components/tsconfig.json' },
    ]);
  const dir = mkdtempSync(join(tmpdir(), 'coverage-test-'));
  try {
    const results = await proveSources(
      files.sources,
      tasks.sweeps[0]!,
      compiler.executable,
      dir,
    );
    assert.deepEqual(
      results.map(x => [x.type, x.effect]),
      [
        [true, true],
        [true, null],
        [true, true],
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
