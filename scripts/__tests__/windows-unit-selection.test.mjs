import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import {
  assertWindowsCoverage,
  excludeUnselected,
  selectWindowsUnitFiles,
  windowsGeneratorLanes,
  windowsLaneSeconds,
  windowsLanes,
  windowsOrdinaryLanes,
  windowsUnitConfig,
  windowsUnitTimings,
  windowsUnmeasuredFileSeconds,
} from '../ci/windows-unit-selection.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @param {string[]} keys */
function field(value, ...keys) {
  for (const key of keys) {
    assert.ok(isMapping(value), key);
    value = value[key];
  }
  return value;
}

/** @param {unknown} value */
function text(value) {
  assert.ok(typeof value === 'string');
  return value;
}

/** @param {unknown} value @returns {unknown[]} */
function sequence(value) {
  assert.ok(Array.isArray(value));
  return value;
}

const firstLane = windowsOrdinaryLanes[0];

const generatorLane = windowsGeneratorLanes[0];
assert.ok(firstLane !== undefined && generatorLane !== undefined);
const generatorFiles = [
  'packages/toolkit/ultramodern-create/tests/add-shell.test.ts',
  'packages/toolkit/ultramodern-create/tests/workspace-integration.test.ts',
];

/** @param {string} file */
const readWorkflow = file =>
  yaml.load(
    fs.readFileSync(path.join(repoRoot, '.github/workflows', file), 'utf8'),
  );

/** @param {import('node:test').TestContext} t */
function fixture(t) {
  const { OWNED_TEMP_DIR: tempRoot = os.tmpdir() } = process.env;
  const root = fs.mkdtempSync(path.join(tempRoot, 'windows-selection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'packages/example');
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'rstest.config.mts'), 'fixture');
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({ name: '@example/native' }),
  );
  const baseline = [
    ...generatorFiles.map(file => ({
      project: 'generator',
      testPath: path.join(root, file),
    })),
    { project: 'client', testPath: path.join(projectRoot, 'shared.test.ts') },
    { project: 'server', testPath: path.join(projectRoot, 'shared.test.ts') },
  ];
  return {
    root,
    projectRoot,
    baseline,
    base: { projects: ['packages/**/rstest.config.{ts,mts}'] },
  };
}

// A baseline of the committed measurement itself: one project per measured
// file, so the lanes this builds are the lanes CI builds.
/** @param {string} root */
function measuredBaseline(root) {
  return Object.keys(windowsUnitTimings).map(file => ({
    project: 'measured',
    testPath: path.join(root, file),
  }));
}

test('only exact generator paths get dedicated lanes; shared files stay together', t => {
  const { root, baseline } = fixture(t);
  const similar = {
    project: 'other',
    testPath: path.join(root, `copies/${generatorFiles[0]}`),
  };
  const all = [...baseline, similar];
  const [, , client, server] = baseline;
  assert.ok(client !== undefined && server !== undefined);
  /** @param {string} lane */
  const select = lane => selectWindowsUnitFiles(root, all, lane);
  assert.deepEqual(windowsGeneratorLanes.map(select), [
    [baseline[0]],
    [baseline[1]],
  ]);
  const ordinary = windowsOrdinaryLanes.map(select);
  assert.ok(
    ordinary.some(files => files.includes(client) && files.includes(server)),
  );
  assertWindowsCoverage(all, windowsLanes.map(select));
  // Count each unmeasured path once, even across projects.
  assert.ok(windowsUnmeasuredFileSeconds > 0);
  assert.equal(
    windowsOrdinaryLanes.reduce(
      (sum, lane) => sum + windowsLaneSeconds(root, all, lane),
      0,
    ),
    2 * windowsUnmeasuredFileSeconds,
  );
  assert.throws(
    () => selectWindowsUnitFiles(root, baseline.slice(1), firstLane),
    /missing/u,
  );
});

test('lanes balance measured cost instead of file count', t => {
  const { root } = fixture(t);
  const baseline = measuredBaseline(root);
  const ordinary = windowsOrdinaryLanes.map(lane =>
    windowsLaneSeconds(root, baseline, lane),
  );
  const total = ordinary.reduce((sum, seconds) => sum + seconds, 0);
  const ideal = total / windowsOrdinaryLanes.length;
  assert.ok(Math.max(...ordinary) <= ideal * 1.05, JSON.stringify(ordinary));
  // Each lane computes its own share with no runner talking to another, so
  // the assignment must not depend on the order rstest discovered the files.
  const reversed = [...baseline].reverse();
  for (const lane of windowsLanes) {
    const forward = selectWindowsUnitFiles(root, baseline, lane);
    const backward = selectWindowsUnitFiles(root, reversed, lane);
    assert.deepEqual(
      new Set(backward.map(entry => entry.testPath)),
      new Set(forward.map(entry => entry.testPath)),
    );
  }
});

test('coverage distinguishes projects for the same file and rejects missing, extra and duplicate work', t => {
  const { baseline } = fixture(t);
  const first = baseline[0];
  assert.ok(first !== undefined);
  assert.throws(
    () => assertWindowsCoverage(baseline, [baseline.slice(0, 3)]),
    /Missing/u,
  );
  assert.throws(
    () => assertWindowsCoverage(baseline, [baseline, [first]]),
    /more than once/u,
  );
  assert.throws(
    () =>
      assertWindowsCoverage(baseline, [
        [...baseline, { ...first, project: 'extra' }],
      ]),
    /Unexpected/u,
  );
  assert.throws(
    () => assertWindowsCoverage([...baseline, first], [baseline]),
    /Duplicate baseline/u,
  );
});

test('lane exclusions preserve explicit overrides without changing the source config', () => {
  const project = { exclude: { patterns: ['dist/**'], override: true } };
  const selected = excludeUnselected(project, ['/absolute/slow.test.ts']);
  assert.deepEqual(selected.exclude, {
    patterns: ['dist/**', '/absolute/slow.test.ts'],
    override: true,
  });
  assert.deepEqual(project.exclude.patterns, ['dist/**']);
});

test('native nested project options and extension objects survive every lane', async t => {
  const { root, projectRoot, baseline, base } = fixture(t);
  const plugin = () => ({ name: 'native compiler' });
  /** @satisfies {import('@rstest/core').InlineProjectConfig} */
  const child = {
    name: 'client',
    root: projectRoot,
    include: ['shared.test.ts'],
    exclude: ['server-only.test.ts'],
    extends: { testEnvironment: 'happy-dom', testTimeout: 30000 },
    tools: { rspack: plugin },
  };
  const loadConfig = async () => ({
    content: {
      testTimeout: 1,
      extends: { testTimeout: 2 },
      projects: [child],
    },
  });
  const shared = windowsOrdinaryLanes.find(
    lane => selectWindowsUnitFiles(root, baseline, lane).length > 0,
  );
  assert.ok(shared !== undefined);
  for (const { lane, excluded } of [
    { lane: shared, excluded: baseline.slice(0, 2) },
    { lane: generatorLane, excluded: baseline.slice(1) },
  ]) {
    const config = await windowsUnitConfig(
      root,
      base,
      loadConfig,
      lane,
      baseline,
    );
    const actual = config.projects[0];
    assert.deepEqual(actual, {
      ...child,
      exclude: [
        'server-only.test.ts',
        ...new Set(
          excluded.map(file => file.testPath.split(path.sep).join('/')),
        ),
      ],
    });
  }
});

test('single-project configs retain their native name and source root', async t => {
  const { root, projectRoot, baseline, base } = fixture(t);
  const config = await windowsUnitConfig(
    root,
    base,
    async () => ({ content: { include: ['src/*.test.ts'], globals: true } }),
    generatorLane,
    baseline,
  );
  const project = config.projects[0];
  assert.ok(project !== undefined && Array.isArray(project.exclude));
  assert.ok(baseline[2] !== undefined);
  assert.ok(
    project.exclude.includes(baseline[2].testPath.split(path.sep).join('/')),
  );
  assert.equal(project.name, '@example/native');
  assert.equal(project.root, projectRoot);
  assert.equal(project.globals, true);
  assert.deepEqual(project.include, ['src/*.test.ts']);
});

test('unsupported future project shapes fail instead of silently losing coverage', async t => {
  const { root, baseline, base } = fixture(t);
  await assert.rejects(
    windowsUnitConfig(
      root,
      { projects: [{ name: 'inline' }] },
      async () => assert.fail('unexpected config load'),
      firstLane,
      baseline,
    ),
    /project config paths/u,
  );
  await assert.rejects(
    windowsUnitConfig(
      root,
      base,
      async () => ({ content: { projects: ['nested.config.mts'] } }),
      firstLane,
      baseline,
    ),
    /Unsupported nested/u,
  );
  await assert.rejects(
    windowsUnitConfig(
      root,
      base,
      async () => ({ content: {} }),
      'typo',
      baseline,
    ),
    /Unknown Windows/u,
  );
});

test('Windows CI dispatches every selector lane exactly once and requires each result', () => {
  const workflow = readWorkflow('ut-Windows.yml');
  const job = field(workflow, 'jobs', 'ut-windows-shards');
  const lanes = sequence(field(job, 'strategy', 'matrix', 'lane')).map(text);
  const steps = sequence(field(job, 'steps'));
  const coverage = steps.find(step =>
    text(field(step, 'run') ?? '').includes(
      'windows-unit-selection.mjs --verify',
    ),
  );
  assert.ok(
    coverage !== undefined &&
      lanes.some(lane => field(coverage, 'if') === `matrix.lane == '${lane}'`),
  );
  const runner = steps.find(step => {
    const run = text(field(step, 'run') ?? '');
    return (
      run.includes('test:ut:prepared') &&
      run.includes('rstest-windows.config.mts')
    );
  });
  assert.match(
    text(field(runner, 'env', 'WINDOWS_UNIT_LANE')),
    /^\$\{\{\s*matrix\.lane\s*\}\}$/u,
  );
  assert.deepEqual([...lanes].sort(), [...windowsLanes].sort());
  const rules = readWorkflow('branch-ruleset.yml');
  const required = sequence(
    field(rules, 'jobs', 'main-ultramodern-ruleset', 'steps'),
  )
    .map(step => field(field(step, 'env') ?? {}, 'REQUIRED_CHECKS'))
    .find(value => typeof value === 'string' && value.length > 0);
  const checks = text(required).trim().split('\n');
  for (const lane of lanes)
    assert.ok(checks.includes(`ut-windows-shards (${lane})`), lane);
});
