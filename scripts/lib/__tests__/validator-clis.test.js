const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('boundary-guards CLI fails on an unsupported profile schemaVersion', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'validator-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = path.join(dir, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ schemaVersion: 2, importGuards: [] }));
  const result = spawnSync(
    process.execPath,
    ['scripts/boundary-guards/check-boundary-violations.js', '--profile', profile],
    { cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unsupported boundary guard profile schemaVersion: 2/);
});
