import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  fingerprint,
  lostCoverage,
  nodeGuidance,
  regressions,
} from './compare.mts';
import {
  compile,
  parseOutput,
  probe,
  proveSources,
  verifyProbe,
  withEffectProbe,
} from './compiler.mts';
import { inventory, plan, semanticOptions } from './projects.mts';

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

test('host recommendations never exempt Effect code, declarations or new environment keys', () => {
  const env = {
    ...sample,
    file: 'packages/service.ts',
    code: 377076,
    column: 1,
  };
  const id = (line: string) => fingerprint('sweep/pkg', env, line);
  assert.equal(id('process.env.KEY'), id("process.env['KEY']"));
  assert.notEqual(id('process.env.KEY'), id("process.env['OTHER']"));
  assert.equal(nodeGuidance(env), false);
  assert.equal(nodeGuidance({ ...env, file: 'scripts/run.mts' }), true);
  for (const code of [377001, 377029, 377030, 2322])
    assert.equal(
      nodeGuidance({ ...env, file: 'scripts/run.mts', code }),
      false,
    );
  assert.equal(regressions(undefined, 'id', { ...sample, code: 377030 }), true);
  assert.equal(regressions(new Map(), 'id', sample, true), true);
  assert.equal(
    regressions(new Map([['id', 1]]), 'id', { ...sample, code: 377030 }, true),
    false,
  );
});

test('removed TS options cannot hide source errors, or replace the original config failure', async () => {
  const compiler = createRequire(import.meta.url)('../tsrs-dts/compiler.cjs');
  const directory = mkdtempSync(resolve('.audit-test-'));
  try {
    writeFileSync(join(directory, 'one.ts'), 'const x: never = 1;');
    writeFileSync(
      join(directory, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { baseUrl: './', types: [] },
        files: ['one.ts'],
      }),
    );
    const result = await compile(
      {
        directory,
        name: 'project/obsolete',
        config: { extends: './tsconfig.json', compilerOptions: {} },
      },
      compiler.executable,
      directory,
      0,
    );
    assert.notEqual(result.status, 0);
    assert.ok(
      result.diagnostics.some(d => d.code === 5102 && d.supplemental !== true),
    );
    assert.ok(
      result.diagnostics.some(d => d.code === 2322 && d.supplemental === true),
    );
    assert.equal(semanticOptions({}, [sample]), undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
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
    const results = await withEffectProbe(async helper => {
      const all = [];
      for (const [index, task] of tasks.sweeps.entries()) {
        all.push(
          ...(await proveSources(
            task,
            compiler.executable,
            dir,
            index,
            helper,
          )),
        );
      }
      return all;
    });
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
