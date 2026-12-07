import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ultramodernSandpackFiles } from '../src/index.ts';

const profileManifest = JSON.parse(ultramodernSandpackFiles['/package.json']);
test('the exported app keeps the build checker enabled', () => {
  assert.equal(profileManifest.scripts.build, 'modern build');
  assert.match(
    ultramodernSandpackFiles['/modern.config.ts'],
    /output:\s*\{\s*disableTsChecker:\s*false,/u,
  );
  assert.doesNotMatch(
    ultramodernSandpackFiles['/modern.config.ts'],
    /disableTsChecker:\s*true/u,
  );
});
