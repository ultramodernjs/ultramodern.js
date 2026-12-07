import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import yaml from '../../packages/toolkit/utils/compiled/js-yaml/index.js';

const workflow = yaml.load(
  readFileSync(
    new URL('../../.github/workflows/ut-macOS.yml', import.meta.url),
    'utf8',
  ),
);

test('macOS units stay in the PR-associated check suite', () => {
  assert.deepEqual(workflow.on.pull_request.branches, [
    'main',
    'main-ultramodern',
  ]);
  assert.equal(
    workflow.concurrency.group,
    `\${{ github.workflow }}-\${{ github.event_name }}-\${{ github.event.pull_request.number || github.ref }}`,
  );
});

test('macOS units run the prepared suite and do not mask failures', () => {
  const job = workflow.jobs['ut-mac'];
  const step = job.steps.find(item =>
    /\bpnpm run test:ut:prepared\b/u.test(item.run ?? ''),
  );
  assert.ok(step, 'The required macOS job must execute the unit suite');
  assert.notEqual(job['continue-on-error'], true);
  assert.notEqual(step['continue-on-error'], true);
});
