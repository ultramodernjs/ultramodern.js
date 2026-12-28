import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MODULE_FEDERATION_NODE_VERSION,
  MODULE_FEDERATION_VERSION,
  ULTRAMODERN_PACKAGE_PINS,
} from '../../packages/toolkit/ultramodern-create/src/ultramodern-workspace/versions.ts';
import { parsePnpmLockfile as parse } from '../lib/parse-pnpm-lockfile.mjs';
import {
  assertModuleFederationRelease,
  isUnpublishedForkEdge,
} from '../ultramodern-supply/verify-sidecars.mjs';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
/** @typedef {{importers:Record<string, Record<string, Record<string,{version:string}>>>}} Lockfile */
/** @type {import('../ultramodern-supply/verify-sidecars.mjs').Recipe[]} */
const recipes = JSON.parse(
  readFileSync(
    path.join(repoRoot, 'scripts/ultramodern-supply/sidecars.json'),
    'utf8',
  ),
);

test('Module Federation source releases stay aligned while fork versions remain independent', () => {
  assertModuleFederationRelease(recipes);
  const sdk = recipes.find(recipe => recipe.id === 'mf-sdk');
  assert.ok(sdk);
  const changedFork = { ...sdk, fork: { ...sdk.fork, version: '99.0.0' } };
  assertModuleFederationRelease([changedFork]);
  for (const id of ['mf-sdk', 'mf-node']) {
    const recipe = recipes.find(item => item.id === id);
    assert.ok(recipe);
    assert.throws(
      () =>
        assertModuleFederationRelease([
          { ...recipe, upstream: { ...recipe.upstream, version: '99.0.0' } },
        ]),
      /source must use the generator release/u,
    );
  }
});

test('repository MF source pins, installed identities and patch selectors use the generator release', () => {
  /** @param {string} name @param {string} version @param {string} owner */
  const assertPin = (name, version, owner) => {
    if (!name.startsWith('@module-federation/')) return;
    const expected =
      name === '@module-federation/node'
        ? MODULE_FEDERATION_NODE_VERSION
        : MODULE_FEDERATION_VERSION;
    assert.equal(version, expected, `${owner} ${name} must use ${expected}`);
  };
  const files = execFileSync(
    'git',
    ['ls-files', '-z', 'packages/**/package.json'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
    },
  )
    .split('\0')
    .filter(Boolean);
  for (const file of files) {
    /** @type {Record<string, Record<string,string>>} */
    const manifest = JSON.parse(
      readFileSync(path.join(repoRoot, file), 'utf8'),
    );
    for (const block of [
      'dependencies',
      'optionalDependencies',
      'peerDependencies',
      'devDependencies',
    ]) {
      for (const [name, version] of Object.entries(manifest[block] ?? {})) {
        if (!version.startsWith('npm:')) assertPin(name, version, file);
      }
    }
  }
  /** @type {Lockfile} */
  const lock = parse(
    readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'), 'utf8'),
  );
  // Check owned importers, not private transitive pins of third-party tools.
  // Independent packages such as error-codes can legitimately retain an older
  // exact dependency without selecting that release for framework consumers.
  for (const [importer, blocks] of Object.entries(lock.importers ?? {})) {
    for (const block of [
      'dependencies',
      'optionalDependencies',
      'devDependencies',
    ]) {
      for (const [name, { version }] of Object.entries(blocks[block] ?? {})) {
        if (!version.startsWith('@bleedingdev/')) {
          const [resolved] = version.split('(');
          assert.ok(resolved);
          assertPin(name, resolved, importer);
        }
      }
    }
  }
  const workspace = parse(
    readFileSync(path.join(repoRoot, 'pnpm-workspace.yaml'), 'utf8'),
  );
  for (const selector of Object.keys(workspace.patchedDependencies ?? {})) {
    const match = /^(@module-federation\/[^@]+)@(.+)$/u.exec(selector);
    if (match !== null) {
      assert.ok(match[1]);
      assert.ok(match[2]);
      assertPin(match[1], match[2], 'patch selector');
    }
  }
});

test('the generator pins the corrected federation integration directly', () => {
  const alias =
    ULTRAMODERN_PACKAGE_PINS.appDependencies['@module-federation/modern-js-v3'];
  const integration = recipes.find(recipe => recipe.id === 'mf-modern-js-v3');
  assert.ok(integration);
  const { fork } = integration;
  assert.equal(alias, `npm:${fork.name}@${fork.version}`);
});

test('framework runtime dependencies resolve to reviewed sidecars', () => {
  const byUpstream = Map.groupBy(recipes, recipe => recipe.upstream.name);
  /** @type {Lockfile} */
  const lock = parse(
    readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'), 'utf8'),
  );
  for (const [importer, blocks] of Object.entries(lock.importers)) {
    if (!importer.startsWith('packages/')) continue;
    for (const block of ['dependencies', 'optionalDependencies']) {
      for (const [name, { version }] of Object.entries(blocks[block] ?? {})) {
        const candidates = byUpstream.get(name);
        if (candidates === undefined) continue;
        assert.ok(
          candidates.some(
            recipe =>
              version.split('(')[0] ===
                `${recipe.fork.name}@${recipe.fork.version}` ||
              isUnpublishedForkEdge(importer, name, version, recipe),
          ),
          `${importer} ${block}.${name} -> ${version}`,
        );
      }
    }
  }
});
