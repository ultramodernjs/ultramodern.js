const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('serialized MF cohort probe rejects missing, linked and stale physical identities before API execution', async t => {
  const { packedMfCohortProbeMain } = await import(
    '../packed-mf-cohort-probe.mjs'
  );
  const root = fs.mkdtempSync(
    path.join(
      process.env['OWNED_TEMP_DIR'] ?? os.tmpdir(),
      'packed-mf-cohort-negative-',
    ),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(
    root,
    'node_modules/@bleedingdev/mf-bridge-react',
  );
  /** @param {RegExp} pattern */
  const rejects = pattern => {
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-vm-modules',
        '--input-type=module',
        '--eval',
        `await (${packedMfCohortProbeMain.toString()})();`,
      ],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
      },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, pattern);
  };
  const { sidecarProfile } = await import('../sidecar-profiles.mjs');
  for (const [name, version] of Object.entries(
    sidecarProfile('mf-cohort').dependencies,
  )) {
    const installed = path.join(root, 'node_modules', name);
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(
      path.join(installed, 'package.json'),
      JSON.stringify({
        name,
        version,
        ...(name === '@bleedingdev/mf-enhanced'
          ? { peerDependencies: { webpack: '^5.112.2' } }
          : {}),
      }),
    );
  }
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ dependencies: { webpack: '5.113.0' } }),
  );
  const webpack = path.join(root, 'node_modules/webpack');
  fs.mkdirSync(webpack);
  const webpackEntry = path.join(webpack, 'index.js');
  fs.writeFileSync(webpackEntry, 'exports.version = "5.112.2";');
  rejects(/Webpack qualification/u);
  fs.writeFileSync(webpackEntry, 'exports.version = "5.113.0";');
  rejects(/MODULE_NOT_FOUND/u);

  const modern = path.join(
    root,
    'node_modules/@bleedingdev/mf-modern-js-v3/package.json',
  );
  const manifest = fs.readFileSync(modern, 'utf8');
  fs.writeFileSync(
    modern,
    JSON.stringify({ ...JSON.parse(manifest), version: '2.9.5' }),
  );
  rejects(/mf-modern-js-v3 cohort drift/u);
  fs.writeFileSync(modern, manifest);

  const linked = path.join(root, 'linked');
  fs.renameSync(directory, linked);
  rejects(/ENOENT.*mf-bridge-react/u);
  fs.symlinkSync(linked, directory, 'dir');
  rejects(/mf-bridge-react must be physically installed/u);
  fs.unlinkSync(directory);
  fs.renameSync(linked, directory);
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({ name: '@bleedingdev/mf-bridge-react', version: '2.9.3' }),
  );
  rejects(/mf-bridge-react cohort drift/u);
});
