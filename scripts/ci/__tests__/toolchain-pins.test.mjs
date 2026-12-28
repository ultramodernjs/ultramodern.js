import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as yaml from 'js-yaml';
import { MINIMUM_NODE_VERSION } from '../../ultramodern-node-policy/check-node-version.mjs';

const root = new URL('../../../', import.meta.url);
const miseVersion = '2026.11.8';
const mise = fs.readFileSync(new URL('.mise.toml', root), 'utf8');
const node = /^node\s*=\s*"(\d+\.\d+\.\d+)"$/mu.exec(mise)?.[1];
const pnpm = /^pnpm\s*=\s*"(\d+\.\d+\.\d+)"$/mu.exec(mise)?.[1];
assert(pnpm, 'Root mise configuration must pin an exact stable pnpm version');
assert(node, 'Root mise configuration must pin an exact stable Node version');

test('local tool selectors, package manager and engine floors agree', () => {
  const manifest = JSON.parse(
    fs.readFileSync(new URL('package.json', root), 'utf8'),
  );
  assert.equal(manifest.packageManager, `pnpm@${pnpm}`);
  assert.equal(manifest.engines.pnpm, `>=${pnpm}`);
  assert.equal(manifest.engines.node, `>=${node}`);
  assert.equal(fs.readFileSync(new URL('.nvmrc', root), 'utf8').trim(), node);
  assert.equal(MINIMUM_NODE_VERSION, node);
  const cli = JSON.parse(
    fs.readFileSync(
      new URL('packages/solutions/app-tools/package.json', root),
      'utf8',
    ),
  );
  assert.equal(cli.engines.node, manifest.engines.node);
});

/**
 * @param {string} directory
 * @param {string} filename
 * @returns {Generator<{name?: string, uses?: string, with?: {version?: unknown, 'node-version'?: unknown, 'node-version-file'?: unknown}}>}
 */
function* workflowSteps(directory, filename) {
  const workflow = yaml.load(
    fs.readFileSync(new URL(`${directory}/${filename}`, root), 'utf8'),
  );
  assert.ok(typeof workflow === 'object' && workflow !== null);
  if (!('jobs' in workflow) || workflow.jobs == null) return;
  assert.ok(typeof workflow.jobs === 'object');
  for (const job of Object.values(workflow.jobs)) {
    if (job.steps == null) continue;
    assert.ok(Array.isArray(job.steps));
    yield* job.steps;
  }
}

for (const directory of ['.github/workflows', '.depot/workflows'])
  test(`${directory} uses the exact qualified Node pin`, () => {
    let setupCount = 0;
    for (const filename of fs.readdirSync(new URL(`${directory}/`, root))) {
      if (!/\.ya?ml$/u.test(filename)) continue;
      for (const step of workflowSteps(directory, filename))
        if (step.uses?.startsWith('actions/setup-node@') === true) {
          setupCount++;
          if (step.with?.['node-version-file'] !== undefined) {
            assert.equal(step.with['node-version-file'], '.nvmrc');
            assert.equal(step.with['node-version'], undefined);
            continue;
          }
          assert.equal(
            step.with?.['node-version'],
            node,
            `${path.join(directory, filename)}: ${step.name}`,
          );
        }
    }
    assert(setupCount > 0, 'The workflow inventory cannot be empty');
  });

for (const directory of ['.github/workflows', '.depot/workflows'])
  test(`${directory} pins the reviewed mise release`, () => {
    let count = 0;
    for (const filename of fs.readdirSync(new URL(`${directory}/`, root))) {
      if (!/\.ya?ml$/u.test(filename)) continue;
      for (const step of workflowSteps(directory, filename))
        if (step.uses?.startsWith('jdx/mise-action@') === true) {
          count++;
          assert.equal(
            step.with?.version,
            miseVersion,
            `${path.join(directory, filename)}: ${step.name}`,
          );
        }
    }
    assert(count > 0, 'The mise workflow inventory cannot be empty');
  });
