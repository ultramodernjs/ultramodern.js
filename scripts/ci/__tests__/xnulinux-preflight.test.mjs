import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessHost } from '../xnulinux-preflight.mjs';

const host = {
  platform: 'linux',
  arch: 'arm64',
  kernel: 'test',
  cpuCount: 4,
  memoryBytes: 32_000_000_000,
  cpuInfo: 'Features : fp asimd paca pacg',
  pageBytes: 4096,
  modulesDisabled: '0',
  privilegedStatus: 'CapEff:\t0000000000010000',
  kernelHeaders: true,
  commandLine: 'mem=16G',
  diskSupplied: true,
  sourceSha: 'test',
  runnerName: 'test',
};

test('preflight never treats passed probes as a boot or speedup', () => {
  const result = assessHost(host);
  assert.equal(result.verdict, 'requires-manual-boot-validation');
  assert.equal(result.bootAttempted, false);
  assert.equal(result.darwinWorkloadExecuted, false);
  assert.equal(result.speedup, null);
});

test('a generic ARM runner is blocked without reservation and a macOS disk', () => {
  const result = assessHost({
    ...host,
    commandLine: 'root=/dev/vda1',
    diskSupplied: false,
  });
  assert.equal(result.verdict, 'blocked');
  assert.deepEqual(
    result.checks.filter(item => item.status === 'fail').map(item => item.id),
    ['boot-memory-carve-out-requested', 'user-supplied-macos-disk'],
  );
});

test('x86 hardware, missing PAC and restricted root cannot pass', () => {
  const result = assessHost({
    ...host,
    arch: 'x64',
    cpuInfo: 'Features : fp asimd',
    privilegedStatus: 'CapEff:\t00000000',
  });
  for (const id of [
    'linux-arm64',
    'pointer-authentication',
    'privileged-CAP_SYS_MODULE',
  ]) {
    assert.equal(result.checks.find(item => item.id === id).status, 'fail');
  }
});

test('missing evidence stays unknown, including RAM hidden by mem=', () => {
  const result = assessHost({
    ...host,
    cpuInfo: null,
    pageBytes: null,
    privilegedStatus: null,
    memoryBytes: 8_000_000_000,
  });
  for (const id of [
    'pointer-authentication',
    '4096-byte-pages',
    'privileged-CAP_SYS_MODULE',
    '16GB-unreserved-host-memory',
  ]) {
    assert.equal(result.checks.find(item => item.id === id).status, 'unknown');
  }
});
