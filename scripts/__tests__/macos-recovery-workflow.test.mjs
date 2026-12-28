import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as yaml from 'js-yaml';

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function mapping(value) {
  assert.ok(isMapping(value), 'Expected a YAML mapping');
  return value;
}

const workflow = yaml.load(
  readFileSync(
    new URL('../../.github/workflows/ut-macOS.yml', import.meta.url),
    'utf8',
  ),
);

test('macOS units run on pull requests without masking failures', () => {
  const document = mapping(workflow);
  const branches = mapping(mapping(document['on'])['pull_request'])['branches'];
  assert.ok(Array.isArray(branches));
  for (const branch of ['main', 'main-ultramodern']) {
    assert.ok(branches.includes(branch));
  }
  const job = mapping(mapping(document['jobs'])['ut-mac']);
  assert.ok(Array.isArray(job['steps']));
  const step = job['steps']
    .map(mapping)
    .find(
      item =>
        typeof item['run'] === 'string' &&
        /\bpnpm run test:ut:prepared\b/u.test(item['run']),
    );
  assert.ok(step, 'The required macOS job must execute the unit suite');
  for (const scope of [job, step]) {
    assert.equal(scope['continue-on-error'] ?? false, false);
  }
});
