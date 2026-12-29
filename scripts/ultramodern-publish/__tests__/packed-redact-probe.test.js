// Consumer: clean installed Redact qualification; these tests cover what the probe rejects.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const marker = '// ultramodern-redact-patch: v1';

async function probeSource() {
  const { packedRedactProbeMain } = await import('../packed-redact-probe.mjs');
  return `await (${packedRedactProbeMain.toString()})();\n`;
}

/** @param {import('node:test').TestContext} t */
function fixture(t) {
  const { OWNED_TEMP_DIR } = process.env;
  const root = fs.realpathSync(
    fs.mkdtempSync(
      path.join(OWNED_TEMP_DIR ?? os.tmpdir(), 'packed-redact-probe-test-'),
    ),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'consumer');
  fs.mkdirSync(workspace);
  fs.writeFileSync(
    path.join(workspace, 'package.json'),
    '{"private":true,"type":"module"}\n',
  );
  return { root, workspace };
}

// The smallest package shape the probe reads, with a configurable id format.
/**
 * @param {string} directory
 * @param {{ firstLine?: string, ids?: string[] }} [options]
 */
function packageFixture(
  directory,
  { firstLine = marker, ids = ['_R_1_', '_R_2_'] } = {},
) {
  fs.mkdirSync(path.join(directory, 'dist/server'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({
      name: '@bleedingdev/tanstack-redact',
      version: '0.3.5',
      type: 'module',
      exports: {
        '.': './index.js',
        './jsx-runtime': './index.js',
        './server': './index.js',
      },
    }),
  );
  fs.writeFileSync(
    path.join(directory, 'dist/server/stream.js'),
    `${firstLine}\nexport {};\n`,
  );
  fs.writeFileSync(
    path.join(directory, 'index.js'),
    `export const Suspense = 'suspense';
export const useId = () => '';
export const jsx = () => null;
export const renderToString = () =>
  '<table><tbody><tr><td>${ids.map(id => `<label for="${id}" id="${id}">field</label>`).join('')}</td></tr></tbody></table>';
export const renderToReadableStream = async () => new Response('<p>streamed</p>').body;
`,
  );
}

/**
 * @param {string} workspace
 * @param {string} source
 */
function runProbe(workspace, source) {
  const { NODE_OPTIONS: _options, NODE_PATH: _path, ...env } = process.env;
  return spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', source],
    {
      cwd: workspace,
      env,
      encoding: 'utf8',
      timeout: 10_000,
    },
  );
}

/** @param {string} workspace */
const installed = workspace =>
  path.join(workspace, 'node_modules/@bleedingdev/tanstack-redact');

test('the Redact probe reports a missing installation', async t => {
  const { workspace } = fixture(t);
  const result = runProbe(workspace, await probeSource());
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /ENOENT.*tanstack-redact/u);
});

test('an install without the reviewed patch marker fails', async t => {
  const { workspace } = fixture(t);
  packageFixture(installed(workspace), {
    firstLine: 'import { isThenable } from "../core/functions.js";',
  });
  const result = runProbe(workspace, await probeSource());
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /ultramodern-redact-patch: v1/u);
});

test('upstream useId output fails even when the marker is present', async t => {
  const { workspace } = fixture(t);
  packageFixture(installed(workspace), { ids: [':R0', ':R1'] });
  const result = runProbe(workspace, await probeSource());
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /:R0/u);
});

test('an upstream @tanstack/redact install cannot sit beside the sidecar', async t => {
  const { workspace } = fixture(t);
  packageFixture(installed(workspace));
  packageFixture(path.join(workspace, 'node_modules/@tanstack/redact'));
  const result = runProbe(workspace, await probeSource());
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Upstream Redact must not satisfy/u);
});

test('a linked external Redact cannot satisfy clean installed qualification', async t => {
  const { root, workspace } = fixture(t);
  const external = path.join(root, 'external-redact');
  packageFixture(external);
  fs.mkdirSync(path.dirname(installed(workspace)), { recursive: true });
  fs.symlinkSync(external, installed(workspace));
  const result = runProbe(workspace, await probeSource());
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /escaped the clean installed workspace/u);
});

test('the reconstructed sidecar passes the probe', async t => {
  const { reconstructSidecarRecipe } = await import(
    '../../ultramodern-supply/verify-sidecars.mjs'
  );
  const { workspace } = fixture(t);
  const { sidecarProfileRecipes } = await import('../sidecar-profiles.mjs');
  const [recipe] = sidecarProfileRecipes('tanstack-redact');
  assert.ok(recipe);
  await reconstructSidecarRecipe(recipe, {
    materializeTo: installed(workspace),
  });
  const result = runProbe(workspace, await probeSource());
  assert.equal(result.status, 0, result.stderr);
  const lastLine = result.stdout.trim().split('\n').at(-1);
  assert.ok(
    lastLine !== undefined && lastLine.length > 0,
    'Missing probe receipt',
  );
  const receipt = JSON.parse(lastLine);
  assert.equal(receipt.probe, 'redact-sidecar');
  assert.equal(receipt.marker, marker);
  assert.equal(receipt.ids.length, 2);
  assert.notEqual(receipt.ids[0], receipt.ids[1]);
  for (const id of receipt.ids) assert.match(id, /^_R_[0-9a-z]+_$/u);
});
