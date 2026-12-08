import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = JSON.parse(
  fs.readFileSync(new URL('source.json', import.meta.url), 'utf8'),
);
const patch = fs.readFileSync(new URL('effect-tsrs.patch', import.meta.url));

export function prepareSource(effectRoot) {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: effectRoot,
    encoding: 'utf8',
  }).trim();
  assert.equal(head, source.effect.baseCommit, 'Effect source checkout');
  assert.equal(
    createHash('sha256').update(patch).digest('hex'),
    source.patchSha256,
    'Effect overlay digest',
  );

  const manifestPath = path.join(effectRoot, '_packages/tsgo/upstream.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  // The published Effect source predates the TS RC manifest entry. The existing
  // microsoft/TypeScript provider's patches and shims apply without overrides.
  const typescript = {
    gitHead: source.typescript.sourceCommit,
    provider: 'typescript',
  };
  const existingTypeScript =
    manifest.components.typescript[source.typescript.version];
  if (existingTypeScript !== undefined) {
    assert.deepEqual(
      existingTypeScript,
      typescript,
      'Conflicting TypeScript component',
    );
  }
  const component = {
    gitHead: source.tsrs.sourceCommit,
    typescript: {
      version: source.typescript.version,
      gitHead: source.typescript.sourceCommit,
    },
  };
  const existing = manifest.components.tsrs[source.tsrs.version];
  if (existing !== undefined)
    assert.deepEqual(existing, component, 'Conflicting tsrs component');

  const toolchainPath = path.join(effectRoot, 'rust-toolchain.toml');
  const toolchain = fs.readFileSync(toolchainPath, 'utf8');
  assert.match(toolchain, /^channel = "[\d.]+"\r?$/m);
  const updatedToolchain = toolchain.replace(
    /^channel = "[\d.]+"/m,
    `channel = "${source.rustToolchain}"`,
  );

  // repoctl selects this whole inventory instead of Effect's beta-targeted patches.
  const override = path.join(
    effectRoot,
    '_patches',
    `tsrs-${source.tsrs.sourceCommit}`,
  );
  const overlay = path.join(override, '001-effect-tsrs.patch');
  fs.mkdirSync(override, { recursive: true });
  const files = fs.readdirSync(override);
  if (files.length === 0) fs.writeFileSync(overlay, patch, { flag: 'wx' });
  else {
    assert.deepEqual(
      files,
      [path.basename(overlay)],
      'Unexpected RC patch inventory',
    );
    assert.deepEqual(fs.readFileSync(overlay), patch, 'Conflicting RC patch');
  }
  manifest.components.typescript[source.typescript.version] = typescript;
  manifest.components.tsrs[source.tsrs.version] = component;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(toolchainPath, updatedToolchain);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  assert.equal(
    process.argv.length,
    3,
    'Usage: node prepare-source.mjs <effect-checkout>',
  );
  prepareSource(path.resolve(process.argv[2]));
}
