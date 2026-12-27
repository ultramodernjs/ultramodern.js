import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePnpmLockfile } from '../lib/parse-pnpm-lockfile.mjs';

test('pnpm toolchain and workspace graphs are both inspected', () => {
  const lockfile = parsePnpmLockfile(`---
lockfileVersion: '9.0'
importers:
  .:
    packageManagerDependencies:
      pnpm: {specifier: 12.11.2, version: 12.11.2}
packages:
  pnpm@12.11.2: {resolution: {integrity: manager}}
snapshots:
  pnpm@12.11.2: {}
---
lockfileVersion: '9.0'
settings: {autoInstallPeers: false}
importers:
  .:
    dependencies:
      effect: {specifier: 4.0.0, version: 4.0.0}
packages:
  effect@4.0.0: {resolution: {integrity: runtime}}
snapshots:
  effect@4.0.0: {}
`);
  for (const graph of [lockfile.packages, lockfile.snapshots]) {
    assert.ok(Object.hasOwn(graph, 'pnpm@12.11.2'));
    assert.ok(Object.hasOwn(graph, 'effect@4.0.0'));
  }
  assert.equal(
    lockfile.importers['.'].packageManagerDependencies.pnpm.version,
    '12.11.2',
  );
  assert.equal(lockfile.importers['.'].dependencies.effect.version, '4.0.0');
  assert.equal(lockfile.settings.autoInstallPeers, false);
});

test('malformed or mismatched lockfile documents fail', () => {
  assert.throws(() => parsePnpmLockfile('a: [invalid'));
  assert.throws(() => parsePnpmLockfile('{}\n---\n{}'), /Expected pnpm/);
  assert.throws(
    () =>
      parsePnpmLockfile("lockfileVersion: '9.0'\n---\nlockfileVersion: '8.0'"),
    /Conflicting/,
  );
});
