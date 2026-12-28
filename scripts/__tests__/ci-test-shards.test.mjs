import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import * as yaml from 'js-yaml';
import {
  upstreamCommit,
  upstreamDependencies,
} from '../native-compatibility/consumer.mjs';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const { OWNED_TEMP_DIR: tempRoot = os.tmpdir() } = process.env;
const workflow = yaml.load(
  readFileSync(
    path.join(repoRoot, '.github/workflows/integration-test.yml'),
    'utf8',
  ),
);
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

const integration = field(workflow, 'jobs', 'integration');
const steps = sequence(field(integration, 'steps')).map(step => ({
  uses: text(field(step, 'uses') ?? ''),
  run: text(field(step, 'run') ?? ''),
  if: text(field(step, 'if') ?? ''),
  path: field(field(step, 'with') ?? {}, 'path'),
  continueOnError: field(step, 'continue-on-error'),
}));
const run = promisify(execFile);

// Generator suites run every `*.test.ts` in their fixture directory. Windows
// excludes runtime fixtures in tests/rstest.config.mts, so mirror that rule.
/** @param {string} generator */
function generatorTestFiles(generator) {
  const excludedOnWindows =
    process.platform === 'win32' ? ['runtime.test.ts'] : [];
  return readdirSync(
    path.join(repoRoot, 'tests/integration', generator, 'tests'),
  )
    .filter(
      name => name.endsWith('.test.ts') && !excludedOnWindows.includes(name),
    )
    .map(name => `${generator}/tests/${name}`)
    .sort();
}

test('core jobs make the pinned consumer manifests available before testing', t => {
  const checkout = steps.findIndex(step =>
    step.uses.startsWith('actions/checkout@'),
  );
  const fetch = steps.findIndex(step =>
    step.run
      .split('\n')
      .some(
        line =>
          line.includes('git fetch') &&
          line.includes('--depth=1') &&
          line.includes(`origin ${upstreamCommit}`),
      ),
  );
  const core = steps.findIndex(
    step =>
      step.if === "matrix.suite == 'framework'" &&
      step.run.includes('test:framework:prepared'),
  );
  assert.ok(checkout >= 0 && checkout < fetch && fetch < core);
  assert.ok(steps[fetch] !== undefined);
  assert.equal(
    steps[fetch].if,
    "matrix.suite == 'framework' && matrix.framework_suite == 'core'",
  );
  assert.equal(steps[fetch].continueOnError ?? false, false);

  // The consumer must work with just the pinned tree, without its ancestry.
  const cwd = mkdtempSync(path.join(tempRoot, 'modernjs-native-history-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  /** @param {string[]} args */
  const git = args =>
    execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000 });
  git(['init', '--quiet']);
  git([
    'fetch',
    '--no-tags',
    '--depth=1',
    pathToFileURL(repoRoot).href,
    upstreamCommit,
  ]);
  assert.deepEqual(upstreamDependencies(git), upstreamDependencies());
});

test('framework jobs run their selected suite and upload timings even on failure', () => {
  assert.match(
    text(field(integration, 'env', 'MODERN_TEST_FRAMEWORK_SUITE')),
    /matrix\.framework_suite/u,
  );
  const upload = steps.findIndex(
    step =>
      step.uses.startsWith('actions/upload-artifact@') &&
      step.path === 'tests/.rstest-reports/',
  );
  assert.ok(
    upload >= 0 &&
      steps[upload] !== undefined &&
      steps[upload].if.includes('always()'),
  );
  for (const suite of [
    'framework',
    'framework-generator-workspace',
    'framework-generator-bff',
  ]) {
    const condition = `matrix.suite == '${suite}'`;
    const index = steps.findIndex(
      step =>
        step.if === condition && step.run.includes('test:framework:prepared'),
    );
    assert.ok(index >= 0 && index < upload, suite);
    assert.ok(steps[upload].if.includes(condition), suite);
    assert.ok(steps[index] !== undefined);
    assert.match(steps[index].run, /--reporters blob/u);
    if (suite === 'framework') {
      assert.ok(
        steps
          .slice(0, index)
          .some(step => step.run.includes('browser-provisioning.js --install')),
      );
      assert.match(
        steps[index].run,
        /--shard\s+\$\{\{\s*matrix\.shard\s*\}\}/u,
      );
    } else assert.doesNotMatch(steps[index].run, /--shard/u);
  }
});

const rstestPackage = createRequire(import.meta.url).resolve(
  '@rstest/core/package.json',
);
const rstestBin = path.join(
  path.dirname(rstestPackage),
  JSON.parse(readFileSync(rstestPackage, 'utf8')).bin.rstest,
);

/** @param {string} [shard] @param {string} [suite] */
async function listFiles(shard, suite) {
  const directory = mkdtempSync(path.join(tempRoot, 'modernjs-shard-list-'));
  const output = path.join(directory, 'files.json');
  const args = [rstestBin, 'list', '--filesOnly', '--json', output];
  if (shard !== undefined && shard !== '') args.push('--shard', shard);
  const env = { ...process.env };
  const selector = 'MODERN_TEST_FRAMEWORK_SUITE';
  // Default discovery must remain the complete suite even if this regression
  // runs inside a matrix job that selected a framework subset.
  delete env[selector];
  if (suite !== undefined) env[selector] = suite;
  try {
    await run(process.execPath, args, {
      cwd: path.join(repoRoot, 'tests'),
      env,
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    // Sharding prints a banner even in JSON mode. The file contains only JSON.
    return sequence(JSON.parse(readFileSync(output, 'utf8')))
      .map(entry => text(field(entry, 'file')))
      .sort();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('native core shards and generator runners run every discovered file exactly once', async () => {
  const jobs = sequence(field(integration, 'strategy', 'matrix', 'include'))
    .map(job => {
      const shard = field(job, 'shard');
      return {
        suite: text(field(job, 'suite')),
        platform: field(job, 'platform'),
        framework_suite: field(job, 'framework_suite'),
        shard: shard === undefined ? undefined : text(shard),
      };
    })
    .filter(job => job.suite.startsWith('framework'));
  const coreShards = [
    ...new Set(
      jobs.filter(job => job.suite === 'framework').map(job => text(job.shard)),
    ),
  ];
  for (const platform of ['Linux', 'Windows']) {
    assert.deepEqual(
      jobs
        .filter(job => job.platform === platform)
        .map(job => [job.suite, job.framework_suite, job.shard])
        .sort(),
      [
        ...coreShards.map(shard => ['framework', 'core', shard]),
        ['framework-generator-workspace', 'generator-workspace', undefined],
        ['framework-generator-bff', 'generator-bff', undefined],
      ].sort(),
      platform,
    );
  }
  const [all, core, workspace, bff, ...shards] = await Promise.all([
    listFiles(),
    listFiles(undefined, 'core'),
    listFiles(undefined, 'generator-workspace'),
    listFiles(undefined, 'generator-bff'),
    ...coreShards.map(shard => listFiles(shard, 'core')),
  ]);
  assert.ok(shards.every(files => files.length > 0));
  assert.deepEqual(
    workspace
      .map(file => file.replaceAll('\\', '/').split('/integration/')[1])
      .sort(),
    generatorTestFiles('create-ultramodern-workspace'),
  );
  assert.deepEqual(
    bff
      .map(file => file.replaceAll('\\', '/').split('/integration/')[1])
      .sort(),
    generatorTestFiles('create-bff-runtime'),
  );
  assert.deepEqual(
    core
      .map(file => file.replaceAll('\\', '/').split('/integration/')[1])
      .filter(file => file?.startsWith('native-compatibility/')),
    [
      'native-compatibility/fork.test.ts',
      'native-compatibility/upstream.test.ts',
    ],
    'Both native compatibility targets must run inside the core shards.',
  );
  assert.deepEqual(shards.flat().sort(), core, 'Core shards must cover core.');
  const combined = [...shards.flat(), ...workspace, ...bff];
  assert.equal(new Set(combined).size, combined.length, 'Shards overlap.');
  assert.deepEqual(
    combined.sort(),
    all,
    'The shard union must equal live discovery.',
  );
});

test('framework suite defaults to full and rejects unknown selectors', async () => {
  assert.deepEqual(await listFiles(), await listFiles(undefined, 'full'));
  for (const suite of ['', 'unknown', 'generator', 'Core']) {
    await assert.rejects(
      listFiles(undefined, suite),
      /Unknown MODERN_TEST_FRAMEWORK_SUITE/u,
    );
  }
});
