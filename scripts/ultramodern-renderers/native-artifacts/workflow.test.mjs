import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixtures.test-support.mjs';
import { currentProducer } from './main.mjs';
import { repository, repositoryId, workflow } from './protocol.mjs';

test('runtime source identity is restricted to canonical main workflow dispatch', () => {
  const { producer } = fixture();
  const env = {
    GITHUB_REPOSITORY: repository,
    GITHUB_REPOSITORY_ID: String(repositoryId),
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_WORKFLOW_REF: `${repository}/${workflow}@refs/heads/main-ultramodern`,
    GITHUB_REF: 'refs/heads/main-ultramodern',
    GITHUB_ACTOR: 'BleedingDev',
    GITHUB_TRIGGERING_ACTOR: 'BleedingDev',
    GITHUB_SHA: producer.source,
    GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '2',
  };
  assert.deepEqual(currentProducer(env), producer);
  for (const key of [
    'GITHUB_REPOSITORY',
    'GITHUB_REPOSITORY_ID',
    'GITHUB_EVENT_NAME',
    'GITHUB_WORKFLOW_REF',
    'GITHUB_REF',
    'GITHUB_ACTOR',
    'GITHUB_TRIGGERING_ACTOR',
  ])
    assert.throws(() => currentProducer({ ...env, [key]: 'unit-other' }));
});
