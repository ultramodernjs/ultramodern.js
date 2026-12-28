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
const firstLane = windowsOrdinaryLanes[0];

const generatorFiles = [
  'packages/toolkit/ultramodern-create/tests/add-shell.test.ts',
  'packages/toolkit/ultramodern-create/tests/workspace-integration.test.ts',
];

const readWorkflow = file =>
  yaml.load(
    fs.readFileSync(path.join(repoRoot, '.github/workflows', file), 'utf8'),
  );

function fixture(t) {
  const root = fs.mkdtempSync(
    path.join(process.env.OWNED_TEMP_DIR ?? os.tmpdir(), 'windows-selection-'),
  );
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
  const select = lane => selectWindowsUnitFiles(root, all, lane);
  assert.deepEqual(windowsGeneratorLanes.map(select), [
    [baseline[0]],
    [baseline[1]],
  ]);
  const ordinary = windowsOrdinaryLanes.map(select);
  assert.ok(
    ordinary.some(
      files => files.includes(baseline[2]) && files.includes(baseline[3]),
    ),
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
  assert.throws(
    () => assertWindowsCoverage(baseline, [baseline.slice(0, 3)]),
    /Missing/u,
  );
  assert.throws(
    () => assertWindowsCoverage(baseline, [baseline, [baseline[0]]]),
    /more than once/u,
  );
  assert.throws(
    () =>
      assertWindowsCoverage(baseline, [
        [...baseline, { ...baseline[0], project: 'extra' }],
      ]),
    /Unexpected/u,
  );
  assert.throws(
    () => assertWindowsCoverage([...baseline, baseline[0]], [baseline]),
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
  const plugin = () => 'native compiler';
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
  for (const [lane, excluded] of [
    [shared, baseline.slice(0, 2)],
    [windowsGeneratorLanes[0], baseline.slice(1)],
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
    windowsGeneratorLanes[0],
    baseline,
  );
  assert.ok(
    config.projects[0].exclude.includes(
      baseline[2].testPath.split(path.sep).join('/'),
    ),
  );
  assert.equal(config.projects[0].name, '@example/native');
  assert.equal(config.projects[0].root, projectRoot);
  assert.equal(config.projects[0].globals, true);
  assert.deepEqual(config.projects[0].include, ['src/*.test.ts']);
});

test('unsupported future project shapes fail instead of silently losing coverage', async t => {
  const { root, baseline, base } = fixture(t);
  await assert.rejects(
    windowsUnitConfig(
      root,
      { projects: [{}] },
      async () => ({}),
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
  const job = workflow.jobs['ut-windows-shards'];
  const lanes = job.strategy.matrix.lane;
  const coverage = job.steps.find(step =>
    step.run?.includes('windows-unit-selection.mjs --verify'),
  );
  assert.ok(
    coverage && lanes.some(lane => coverage.if === `matrix.lane == '${lane}'`),
  );
  const runner = job.steps.find(
    step =>
      step.run?.includes('test:ut:prepared') &&
      step.run.includes('rstest-windows.config.mts'),
  );
  assert.match(
    runner?.env?.WINDOWS_UNIT_LANE,
    /^\$\{\{\s*matrix\.lane\s*\}\}$/u,
  );
  assert.deepEqual([...lanes].sort(), [...windowsLanes].sort());
  const rules = readWorkflow('branch-ruleset.yml');
  const required = rules.jobs['main-ultramodern-ruleset'].steps
    .find(step => step.env?.REQUIRED_CHECKS)
    .env.REQUIRED_CHECKS.trim()
    .split('\n');
  for (const lane of lanes)
    assert.ok(required.includes(`ut-windows-shards (${lane})`), lane);
});
