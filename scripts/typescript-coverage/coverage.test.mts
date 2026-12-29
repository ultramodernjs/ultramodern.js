import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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
  mergeFindings,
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

for (const { title, code, message, options, files } of [
  {
    title:
      'removed TS options cannot hide source errors, or replace the original config failure',
    code: 5102,
    message: /baseUrl/u,
    options: { baseUrl: './' },
    files: ['example.ts'],
  },
  {
    title:
      'a missing explicit input cannot hide TypeScript or Effect errors in listed files',
    code: 6053,
    message: /missing\.ts.*not found/u,
    options: {},
    files: ['example.ts', 'missing.ts'],
  },
]) {
  test(title, async t => {
    const { executable } = createRequire(import.meta.url)(
      '../tsrs-dts/compiler.cjs',
    );
    const dir = mkdtempSync('packages/server/bff-effect/.audit-test-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const source = `${dir}/example.ts`;
    const config = `${dir}/tsconfig.json`;
    writeFileSync(
      source,
      [
        'import { log } from "effect/Effect";',
        'export const invalid: never = 1;',
        'log("unhandled");',
        'export const valid = log("returned");',
      ].join('\n'),
    );
    const compilerOptions = { module: 'Preserve', types: [] };
    writeFileSync(
      config,
      JSON.stringify({
        compilerOptions: { ...compilerOptions, ...options },
        files,
      }),
    );
    const { projects } = plan(
      inventory([config, source, 'demo.tsrx']),
      executable,
    );
    const project = projects[0]!;
    const failed = await compile(project, executable, dir, 0);
    assert.equal(failed.status, 2);
    assert.ok(failed.files.has(source));
    const primary = failed.diagnostics.filter(d => d.code === code);
    assert.equal(primary.length, 1);
    assert.match(primary[0]!.message, message);
    assert.notEqual(primary[0]!.supplemental, true);
    const errors = failed.diagnostics.filter(d => d.file === source);
    assert.deepEqual(
      errors.map(d => [d.line, d.code, d.severity, d.supplemental]),
      [
        [2, 2322, 'error', true],
        [3, 377001, 'error', true],
      ],
    );
    writeFileSync(join(dir, 'missing.ts'), 'export {};');
    writeFileSync(config, JSON.stringify({ compilerOptions, files }));
    const intact = await compile(project, executable, dir, 1);
    assert.deepEqual(
      intact.diagnostics.filter(d => d.file === source),
      errors.map(({ supplemental, ...d }) => d),
    );
    assert.equal(semanticOptions({}, [sample]), undefined);
  });
}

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

test('the installed Effect compiler checks JS, declarations and TS with inherited aliases and references', t => {
  const compiler = createRequire(import.meta.url)('../tsrs-dts/compiler.cjs');
  const dir = mkdtempSync('.audit-alias-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = `${dir}/app`;
  mkdirSync(app);
  writeFileSync(
    `${dir}/shared.json`,
    JSON.stringify({
      compilerOptions: {
        paths: { '@model/*': ['./missing/*', './*'] },
        strict: false,
        skipLibCheck: true,
      },
    }),
  );
  writeFileSync(
    `${app}/tsconfig.json`,
    JSON.stringify({ extends: '../shared.json', include: ['value.ts'] }),
  );
  writeFileSync(`${dir}/value.ts`, 'export const value = 42;');
  writeFileSync(`${app}/value.ts`, "export const value = 'wrong owner';");
  const root = `${app}/outside.ts`;
  writeFileSync(
    root,
    [
      "import { value } from '@model/value';",
      "import '@model/absent';",
      'export const wrong: string = value;',
      'export const strict: number = null;',
    ].join('\n'),
  );
  const files = inventory([
    'tests/integration/source-code-build/app/tsconfig.json',
    'scripts/with-effect-tsrs.mjs',
    'packages/toolkit/types/server/utils.d.ts',
    'packages/solutions/app-tools-extensions/tests/native-server-compiler.test.ts',
    `${app}/tsconfig.json`,
    `${app}/value.ts`,
    root,
    'tests/ultramodern-renderers/octane-admission/src/Signals.tsrx',
  ]);
  const tasks = plan(files, compiler.executable);
  for (const group of [tasks.projects, tasks.strict]) {
    const project = group.find(
      p => p.directory === 'tests/integration/source-code-build/app',
    );
    assert.ok(project);
    assert.deepEqual(project.config.references, [
      { path: '../components/tsconfig.json' },
    ]);
  }
  return withEffectProbe(async helper => {
    const task = tasks.sweeps.find(p => p.name === `sweep/${app}`);
    assert.ok(task);
    const result = await compile(
      task,
      compiler.executable,
      dir,
      tasks.sweeps.length,
    );
    assert.ok(result.files.has(`${dir}/value.ts`));
    assert.deepEqual(
      result.diagnostics
        .filter(d => d.file === root && d.code < 100000)
        .map(d => [d.line, d.code]),
      [
        [2, 2882],
        [3, 2322],
        [4, 2322],
      ],
    );
    const all = [];
    for (const [index, task] of tasks.sweeps.entries()) {
      all.push(
        ...(await proveSources(task, compiler.executable, dir, index, helper)),
      );
    }
    assert.deepEqual(
      all.map(x => [x.type, x.effect]),
      [
        [true, true],
        [true, null],
        [true, true],
        [true, true],
        [true, true],
      ],
    );
  });
});

test('shared imports keep every distinct diagnostic and the largest per-program multiplicity', () => {
  const extra = { ...sample, supplemental: true };
  const other = { ...sample, line: sample.line + 1 };
  const detail = { ...sample, message: 'another error' };
  const rows = [sample, sample, sample, sample];
  assert.deepEqual(mergeFindings([rows, [...rows, other, detail]]), [
    ...rows,
    other,
    detail,
  ]);
  assert.deepEqual(
    mergeFindings([
      [extra, sample],
      [sample, extra],
    ]),
    [sample, extra],
  );
  assert.deepEqual(
    mergeFindings([
      [extra, extra, extra],
      [sample, sample],
    ]),
    [sample, sample, extra],
  );
});

test('test projects isolate app registrations without losing shared errors, loose JS or strict checks', async () => {
  const { executable } = createRequire(import.meta.url)(
    '../tsrs-dts/compiler.cjs',
  );
  const dir = mkdtempSync('.audit-project-');
  try {
    const root = `${dir}/tests`;
    mkdirSync(root);
    const files = [`${root}/tsconfig.json`, 'example.tsrx'];
    writeFileSync(
      files[0]!,
      JSON.stringify({
        compilerOptions: {
          types: [],
          module: 'Preserve',
          allowJs: false,
          strictNullChecks: false,
        },
      }),
    );
    writeFileSync(
      `${dir}/runtime.ts`,
      'export interface Register {}\nexport const invalid: string = 1;\nexport const repeated: string = 1;',
    );
    writeFileSync(
      `${root}/loose.js`,
      '/** @type {string} */\nexport const loose = 1;',
    );
    for (const app of ['left', 'right']) {
      const folder = `${root}/${app}`;
      mkdirSync(folder);
      files.push(`${folder}/tsconfig.json`, `${folder}/use.ts`);
      writeFileSync(
        `${folder}/tsconfig.json`,
        JSON.stringify({
          compilerOptions: {
            paths: { '@model': ['./model.ts'] },
            strict: false,
            skipLibCheck: true,
          },
          include: ['use.ts', 'register.d.ts', 'model.ts'],
        }),
      );
      writeFileSync(
        `${folder}/register.d.ts`,
        `import '../../runtime';\ndeclare module '../../runtime' { interface Register { route: '${app}' } }`,
      );
      writeFileSync(`${folder}/model.ts`, `export const route = '${app}';`);
      writeFileSync(
        `${folder}/use.ts`,
        [
          "import type { Register } from '../../runtime';",
          `import { route } from '${app === 'left' ? '@model' : './model'}';`,
          'export const valid: Register = { route };',
          `export const foreign: Register = { route: '${app === 'left' ? 'right' : 'left'}' };`,
          'export const strict: number = null;',
        ].join('\n'),
      );
    }
    // Neither aliases nor global declarations are needed to select the
    // correct JSX runtime. The umbrella still checks the props strictly.
    const view = `${root}/view`;
    mkdirSync(view);
    files.push(`${view}/tsconfig.json`, `${view}/page.tsx`);
    writeFileSync(
      `${view}/tsconfig.json`,
      JSON.stringify({
        compilerOptions: { jsx: 'react-jsx', jsxImportSource: './local' },
        include: ['page.tsx'],
      }),
    );
    mkdirSync(`${view}/local`);
    writeFileSync(
      `${view}/local/jsx-runtime.d.ts`,
      "export namespace JSX { interface Element {} interface IntrinsicElements { toy: { mode: 'local' } } }",
    );
    writeFileSync(
      `${view}/page.tsx`,
      'export const valid = <toy mode="local" />;\nexport const invalid = <toy mode="wrong" />;',
    );
    const tasks = plan(inventory(files), executable);
    for (const group of [tasks.projects, tasks.strict]) {
      const task = group.find(p => p.directory === root);
      assert.ok(task);
      const result = await compile(task, executable, dir, 0);
      const strict = group === tasks.strict;
      assert.notEqual(result.status, 0);
      assert.equal(result.files.has(`${root}/loose.js`), strict);
      const errors = result.diagnostics
        .filter(d => d.code < 100000)
        .map(d => [d.file, d.line, d.code]);
      assert.deepEqual(
        errors.sort(),
        [
          [`${dir}/runtime.ts`, 2, 2322],
          [`${dir}/runtime.ts`, 3, 2322],
          [`${view}/page.tsx`, 2, 2322],
          ...(strict ? [[`${root}/loose.js`, 2, 2322]] : []),
          ...['left', 'right'].flatMap(app => [
            [`${root}/${app}/use.ts`, 4, 2322],
            ...(strict ? [[`${root}/${app}/use.ts`, 5, 2322]] : []),
          ]),
        ].sort(),
      );
      for (const app of ['left', 'right']) {
        for (const file of ['register.d.ts', 'model.ts', 'use.ts'])
          assert.ok(result.files.has(`${root}/${app}/${file}`));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loose JSX fixtures keep independent renderer bindings, but shared imports still collide', async t => {
  const { executable } = createRequire(import.meta.url)(
    '../tsrs-dts/compiler.cjs',
  );
  const dir = mkdtempSync('.audit-jsx-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = `${dir}/tests`;
  mkdirSync(root);
  const config = `${root}/tsconfig.json`;
  writeFileSync(
    config,
    JSON.stringify({
      compilerOptions: { types: [], module: 'Preserve', jsx: 'preserve' },
    }),
  );
  writeFileSync(`${dir}/core.ts`, 'export interface Route {}');
  const pages = ['primary', 'alternate'].map(renderer => {
    const app = `${root}/${renderer}`;
    mkdirSync(app);
    const page = `${app}/page.tsx`;
    writeFileSync(
      page,
      [
        renderer === 'alternate'
          ? '/** @jsxImportSource alternate */'
          : `export const text = '/** @jsxImportSource alternate */';`,
        "import type { Route } from '../../core';",
        `declare module '../../core' { interface Route { renderer: '${renderer}' } }`,
        `export const valid: Route = { renderer: '${renderer}' };`,
        `export const invalid: Route = { renderer: 'wrong' };`,
      ].join('\n'),
    );
    return page;
  });
  const tasks = plan(inventory([config, ...pages, 'demo.tsrx']), executable);
  for (const task of [...tasks.projects, ...tasks.strict, ...tasks.sweeps]) {
    const result = await compile(task, executable, dir, 0);
    assert.deepEqual(
      result.diagnostics
        .filter(d => d.code < 100000)
        .map(d => [d.file, d.line, d.code])
        .sort(),
      pages.map(file => [file, 5, 2322]).sort(),
    );
  }
  const sweep = tasks.sweeps[0]!;
  const proofs = await withEffectProbe(helper =>
    proveSources(sweep, executable, dir, 0, helper),
  );
  assert.deepEqual(
    proofs.map(p => [p.source, p.type, p.effect]).sort(),
    pages.map(file => [file, true, true]).sort(),
  );
  await assert.rejects(
    compile(
      { ...sweep, programs: sweep.programs?.slice(1) ?? [] },
      executable,
      dir,
      1,
    ),
    /omitted sweep root/,
  );
  writeFileSync(pages[0]!, "\nimport '../alternate/page';\n", { flag: 'a' });
  const mixed = await compile(sweep, executable, dir, 1);
  assert.ok(mixed.diagnostics.some(d => d.code === 2717));
});

test('test overlays keep app aliases and loose generated declarations local', t => {
  const { executable } = createRequire(import.meta.url)(
    '../tsrs-dts/compiler.cjs',
  );
  const dir = mkdtempSync('.audit-roots-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = `${dir}/tests`;
  const app = `${root}/app`;
  const generated = `${root}/loose/generated`;
  mkdirSync(app, { recursive: true });
  mkdirSync(generated, { recursive: true });
  writeFileSync(`${root}/tsconfig.json`, '{}');
  writeFileSync(
    `${app}/tsconfig.json`,
    JSON.stringify({
      compilerOptions: { paths: { '@/*': ['./*'] } },
      include: ['use.ts'],
    }),
  );
  writeFileSync(`${app}/use.ts`, "export { route } from '@/model';");
  writeFileSync(`${app}/model.ts`, 'export const route = 1;');
  writeFileSync(`${generated}/router.ts`, 'export const router = 1;');
  const registration = `${generated}/register.d.ts`;
  const register = (specifier: string) =>
    writeFileSync(
      registration,
      `import type { router } from '${specifier}'; declare module 'runtime' { interface Register { router: typeof router } }`,
    );
  const inputs = inventory([
    `${root}/tsconfig.json`,
    `${app}/tsconfig.json`,
    `${app}/use.ts`,
    'example.tsrx',
  ]);
  register('./router');
  const tasks = plan(inputs, executable);
  for (const group of [tasks.projects, tasks.strict]) {
    const programs = group.find(p => p.directory === root)?.programs;
    assert.ok(programs);
    assert.deepEqual(
      programs.map(p => p.files?.toSorted()).sort(),
      [
        [resolve(`${app}/model.ts`)],
        [resolve(`${app}/use.ts`)],
        [resolve(registration), resolve(`${generated}/router.ts`)],
      ].sort(),
    );
  }
  register('../../app/model');
  assert.throws(() => plan(inputs, executable), /Unowned import/);
});

for (const mode of ['projects', 'strict'] as const) {
  test(`nested test workspaces keep package aliases local in ${mode}`, t => {
    const { executable } = createRequire(import.meta.url)(
      '../tsrs-dts/compiler.cjs',
    );
    const dir = mkdtempSync('.audit-workspace-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const root = `${dir}/tests/integration/workspace`;
    mkdirSync(root, { recursive: true });
    const config = `${root}/tsconfig.json`;
    writeFileSync(
      config,
      JSON.stringify({
        compilerOptions: { types: [], module: 'Preserve', jsx: 'preserve' },
      }),
    );
    const loose = `${root}/unrelated.ts`;
    writeFileSync(
      loose,
      "export * from '@/card/index';\nexport * from '@common/index';",
    );
    const inputs = [config, loose, 'demo.tsrx'];
    const groups = [[resolve(loose)]];
    for (const owner of ['components', 'utils']) {
      const folder = `${root}/${owner}`;
      mkdirSync(`${folder}/card`, { recursive: true });
      const child = `${folder}/tsconfig.json`;
      const card = `${folder}/card/index.tsx`;
      const entry = `${folder}/index.ts`;
      const loading = `${folder}/load.ts`;
      const server = `${folder}/server.ts`;
      const paths =
        owner === 'components'
          ? { '@/*': ['./*'] }
          : { '@common/*': ['./card/*'] };
      const name = owner === 'components' ? '@/card/index' : '@common/index';
      writeFileSync(
        child,
        JSON.stringify({
          compilerOptions: { composite: true, paths, jsx: 'react-jsx' },
          include: ['index.ts', 'card'],
        }),
      );
      writeFileSync(
        card,
        `export const owner = '${owner}';\nexport const valid = <div id={owner} />;\nexport const invalid = <div id={42} />;`,
      );
      writeFileSync(
        entry,
        `import { owner } from '${name}';\nexport const actual: '${owner}' = owner;`,
      );
      // Server entry points outside the child include still execute under
      // its import map. The re-export also reaches the dynamic import.
      writeFileSync(loading, `export const load = () => import('${name}');`);
      writeFileSync(server, "export { load } from './load';");
      inputs.push(child, card, entry, loading, server);
      groups.push([card, entry, loading, server].map(file => resolve(file)));
    }
    const task = plan(inventory(inputs), executable)[mode].find(
      p => p.directory === root,
    );
    assert.ok(task);
    assert.deepEqual(
      task.programs?.map(p => p.files?.toSorted()).sort(),
      groups.sort(),
    );
    return compile(task, executable, dir, 0).then(result => {
      assert.deepEqual(
        result.diagnostics
          .filter(d => d.code < 100000)
          .map(d => [d.file, d.line, d.code])
          .sort(),
        [
          [loose, 1, 2307],
          [loose, 2, 2307],
          [`${root}/components/card/index.tsx`, 3, 2322],
          [`${root}/utils/card/index.tsx`, 3, 2322],
        ].sort(),
      );
    });
  });
}
