import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const provisioner = new URL('./provision-agent-browser.mjs', import.meta.url);

test('agent browser provisioning rejects substituted bytes without exposing or running them', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-browser-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runnerPath = path.join(root, 'github-path');
  const output = path.join(root, 'github-output');
  const marker = path.join(root, 'executed');
  fs.writeFileSync(runnerPath, 'existing path\n');
  fs.writeFileSync(output, 'existing=value\n');

  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `Object.defineProperty(process, 'platform', { value: 'linux' });
       Object.defineProperty(process, 'arch', { value: 'x64' });
       globalThis.fetch = async () => new Response(
         ${JSON.stringify('#!/bin/sh\ntouch "$BROWSER_TEST_MARKER"\n')},
       );
       await import(${JSON.stringify(provisioner.href)});`,
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_TEMP: root,
        GITHUB_PATH: runnerPath,
        GITHUB_OUTPUT: output,
        BROWSER_TEST_MARKER: marker,
      },
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /must match its pinned official release asset/u);
  assert.equal(fs.readFileSync(runnerPath, 'utf8'), 'existing path\n');
  assert.equal(fs.readFileSync(output, 'utf8'), 'existing=value\n');
  assert.deepEqual(fs.readdirSync(root).sort(), [
    'github-output',
    'github-path',
  ]);
});
