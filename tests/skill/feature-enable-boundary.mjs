import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(
  new URL('../../skills/modernjs-feature-enable/scripts/', import.meta.url),
);
const manifest = '{"devDependencies":{"@modern-js/app-tools":"3.8.2"}}\n';
const config = 'export default { plugins: [appTools()] };\n';
const catalogs = 'catalogs:\n  ultramodern:\n    react: 19.0.0\n';

/** @param {import('node:test').TestContext} t */
function workspace(t, yaml = catalogs) {
  const root = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), 'feature-enable-boundary-'),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'topology'));
  for (const file of ['reference-topology.json', 'ownership.json']) {
    fs.writeFileSync(path.join(root, 'topology', file), '{}\n');
  }
  fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), yaml);
  return root;
}

/** @param {string} dir */
function app(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), manifest);
  fs.writeFileSync(path.join(dir, 'modern.config.js'), config);
}

/**
 * @param {string} script
 * @param {string[]} args
 * @param {string} cwd
 */
function run(script, args, cwd) {
  const result = spawnSync(
    process.execPath,
    [path.join(scripts, script), ...args],
    { cwd, encoding: 'utf8' },
  );
  assert.ifError(result.error);
  return result;
}

test('scan and enable refuse an UltraModern root and nested app without writing', t => {
  const root = workspace(t);
  const nested = path.join(root, 'apps', 'shell');
  for (const dir of [root, nested]) {
    app(dir);
    for (const result of [
      run('scan.mjs', [dir], root),
      run('enable.mjs', ['bff'], dir),
    ]) {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /UltraModern/);
      assert.match(
        result.stderr,
        /pnpm exec ultramodern-create catalog --vertical/,
      );
      assert.match(result.stderr, /ultramodern-native-workflows\.md/);
      assert.ok(result.stderr.includes(root));
    }
    assert.equal(
      fs.readFileSync(path.join(dir, 'package.json'), 'utf8'),
      manifest,
    );
    assert.equal(
      fs.readFileSync(path.join(dir, 'modern.config.js'), 'utf8'),
      config,
    );
    assert.ok(!fs.existsSync(path.join(dir, '.agents')));
    assert.ok(!fs.existsSync(path.join(dir, 'api')));
  }
});

test('scan diagnoses UltraModern before requiring an app manifest', t => {
  const root = workspace(t);
  const result = run('scan.mjs', [], root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /UltraModern/);
});

test('workspace-linked UltraModern apps are refused without a catalog', t => {
  const root = workspace(t, 'packages:\n  - apps/*\n');
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ modernjs: { workspace: 'ultramodern-superapp' } }),
  );
  const nested = path.join(root, 'apps', 'shell');
  app(nested);
  const localManifest = manifest.replace('3.8.2', 'workspace:*');
  fs.writeFileSync(path.join(nested, 'package.json'), localManifest);
  const result = run('enable.mjs', ['bff'], nested);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /UltraModern/);
  assert.equal(
    fs.readFileSync(path.join(nested, 'package.json'), 'utf8'),
    localManifest,
  );
  assert.equal(
    fs.readFileSync(path.join(nested, 'modern.config.js'), 'utf8'),
    config,
  );
  assert.ok(!fs.existsSync(path.join(nested, 'api')));
});

test('topology files without the named catalog do not block ordinary Modern.js', t => {
  const root = workspace(t, 'catalogs:\n  ordinary:\n    ultramodern: 1.0.0\n');
  app(root);
  const scan = run('scan.mjs', [], root);
  assert.equal(scan.status, 0, scan.stderr);
  const enable = run('enable.mjs', ['ssg'], root);
  assert.equal(enable.status, 0, enable.stderr);
  assert.match(
    fs.readFileSync(path.join(root, 'modern.config.js'), 'utf8'),
    /ssg: true/,
  );
});
