import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as yaml from 'js-yaml';

const workflow = yaml.load(
  readFileSync(
    new URL('../../.github/workflows/ut-macOS.yml', import.meta.url),
    'utf8',
  ),
);

test('macOS units run on pull requests without masking failures', () => {
  for (const branch of ['main', 'main-ultramodern']) {
    assert.ok(workflow.on.pull_request.branches.includes(branch));
  }
  const job = workflow.jobs['ut-mac'];
  const step = job.steps.find(item =>
    /\bpnpm run test:ut:prepared\b/u.test(item.run ?? ''),
  );
  assert.ok(step, 'The required macOS job must execute the unit suite');
  for (const scope of [job, step]) {
    assert.equal(scope['continue-on-error'] ?? false, false);
  }
});
