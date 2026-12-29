import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as yaml from 'js-yaml';
import { validateWorkflowContent } from '../validate-github-workflows.mjs';

const workflowDirectory = new URL(
  '../../../.depot/workflows/',
  import.meta.url,
);

/** @typedef {Record<string, unknown>} Mapping */

/**
 * @param {unknown} value
 * @returns {asserts value is Mapping}
 */
function assertMapping(value) {
  assert.ok(
    typeof value === 'object' && value !== null && !Array.isArray(value),
  );
}

/**
 * @param {unknown} values
 * @returns {asserts values is Mapping[]}
 */
function assertMappings(values) {
  assert.ok(Array.isArray(values));
  for (const value of values) assertMapping(value);
}

/** @param {string} content */
function readJobs(content) {
  const workflow = yaml.load(content);
  assertMapping(workflow);
  assertMapping(workflow['jobs']);
  return workflow['jobs'];
}

/** @param {Mapping} job */
function matrixEntries(job) {
  const strategy = job['strategy'] ?? {};
  assertMapping(strategy);
  const matrix = strategy['matrix'] ?? {};
  assertMapping(matrix);
  const entries = matrix['include'];
  if (entries == null) return undefined;
  assertMappings(entries);
  return entries;
}

/** @param {URL} directory */
function integrationEntries(directory) {
  const jobs = readJobs(
    fs.readFileSync(new URL('integration-test.yml', directory), 'utf8'),
  );
  const job = jobs['integration'];
  assertMapping(job);
  const entries = matrixEntries(job);
  assert.ok(entries !== undefined);
  return entries;
}

test('Depot workflows keep pinned actions, read permissions, and Linux runners', () => {
  const files = fs
    .readdirSync(workflowDirectory)
    .filter(name => name.endsWith('.yml'));
  assert.deepEqual(files.sort(), [
    'check-dependencies.yml',
    'ci-cache.yml',
    'integration-test.yml',
    'lint-Linux.yml',
    'native-compatibility.yml',
    'test-builder-e2e.yml',
    'type-check.yml',
    'ut-Linux.yml',
    'workflow-security.yml',
  ]);
  for (const name of files) {
    const content = fs.readFileSync(new URL(name, workflowDirectory), 'utf8');
    assert.deepEqual(
      validateWorkflowContent(`.depot/workflows/${name}`, content),
      [],
      name,
    );
    for (const job of Object.values(readJobs(content))) {
      assertMapping(job);
      assert.ok(
        job['runs-on'] === 'depot-ubuntu-24.04-8' ||
          job['runs-on'] === ['${{', 'matrix.runner', '}}'].join(' '),
        name,
      );
      for (const entry of matrixEntries(job) ?? []) {
        assert.equal(entry['runner'], 'depot-ubuntu-24.04-8', name);
        assert.equal(entry['platform'], 'Linux', name);
      }
      const steps = job['steps'] ?? [];
      assertMappings(steps);
      for (const step of steps) {
        if (step['uses'] == null) continue;
        assert.ok(typeof step['uses'] === 'string', name);
        if (step['uses'].startsWith('./')) {
          assert.ok(step['uses'].startsWith('./.depot/actions/'), name);
          assert.ok(
            fs.existsSync(
              new URL(`../../../${step['uses']}/action.yml`, import.meta.url),
            ),
            name,
          );
        }
      }
    }
  }
});

test('Depot integration retains every Linux suite', () => {
  const depot = integrationEntries(workflowDirectory);
  const github = integrationEntries(
    new URL('../../../.github/workflows/', import.meta.url),
  );
  /** @param {Mapping[]} entries */
  const coverage = entries => entries.map(({ runner, ...entry }) => entry);
  const expected = github.filter(entry => entry['platform'] === 'Linux');
  assert.deepEqual(coverage(depot), coverage(expected));
});
