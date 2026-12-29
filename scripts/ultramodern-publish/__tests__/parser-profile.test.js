const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const supplyRoot = path.resolve(__dirname, '../../ultramodern-supply');
/**
 * @typedef {{id: string, fork: {name: string, version: string}, upstream: {name: string},
 *   provenance: object, artifacts: string[], license: string,
 *   patch?: {path: string, sha256: string}}} Recipe
 */
/** @param {string} name @returns {Recipe[]} */
const readCatalog = name =>
  JSON.parse(fs.readFileSync(path.join(supplyRoot, name), 'utf8'));

test('parser selects candidate braces but validates the entire catalog', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parser-catalog-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const publish = path.join(root, 'ultramodern-publish');
  const supply = path.join(root, 'ultramodern-supply');
  fs.mkdirSync(publish);
  fs.mkdirSync(supply);
  const modulePath = path.join(publish, 'sidecar-profiles.mjs');
  fs.copyFileSync(path.join(__dirname, '../sidecar-profiles.mjs'), modulePath);
  const active = readCatalog('sidecars.json');
  const candidates = readCatalog('sidecar-candidates-20261116.json');
  /** @param {Recipe[]} value */
  const writeCandidates = value =>
    fs.writeFileSync(
      path.join(supply, 'sidecar-candidates-20261116.json'),
      JSON.stringify(value),
    );
  fs.writeFileSync(path.join(supply, 'sidecars.json'), JSON.stringify(active));
  const braces = candidates.find(recipe => recipe.id === 'braces');
  assert.ok(braces);
  braces.fork.version = '9.9.9';
  writeCandidates(candidates);
  const { sidecarProfileRecipes } = await import(
    pathToFileURL(modulePath).href
  );
  /** @type {Recipe[]} */
  const selected = sidecarProfileRecipes('parser');
  assert.deepEqual(
    selected.map(({ id, fork }) => [id, fork.version]),
    [['braces', '9.9.9']],
  );
  /** @param {Recipe[]} list */
  const redact = list => {
    const recipe = list.find(item => item.id === 'tanstack-redact');
    assert.ok(recipe);
    return recipe;
  };
  /** @type {Array<[string, (list: Recipe[]) => Recipe[], RegExp]>} */
  const cases = [
    ['missing identity', list => list.slice(1), /Candidate recipe set/u],
    [
      'duplicate identity',
      list => {
        assert.ok(list[0]);
        return [...list.slice(0, -1), list[0]];
      },
      /Candidate recipe set/u,
    ],
    [
      'unreviewed name',
      list => {
        redact(list).fork.name = '@bleedingdev/unreviewed-redact';
        return list;
      },
      /cannot add a name or relax provenance/u,
    ],
    [
      'upstream substitution',
      list => {
        redact(list).upstream.name = 'unreviewed-redact';
        return list;
      },
      /cannot add a name or relax provenance/u,
    ],
    [
      'relaxed provenance',
      list => {
        redact(list).provenance = {};
        return list;
      },
      /cannot add a name or relax provenance/u,
    ],
    [
      'partial artifact',
      list => {
        redact(list).artifacts = ['dist/**'];
        return list;
      },
      /Incomplete candidate artifact\/license/u,
    ],
    [
      'license substitution',
      list => {
        redact(list).license = 'UNLICENSED';
        return list;
      },
      /Incomplete candidate artifact\/license/u,
    ],
    [
      'unsafe patch',
      list => {
        const { patch } = redact(list);
        assert.ok(patch);
        patch.path = '../unreviewed.patch';
        return list;
      },
      /Invalid direct candidate patch descriptor/u,
    ],
    [
      'unauthenticated patch',
      list => {
        const { patch } = redact(list);
        assert.ok(patch);
        patch.sha256 = 'not-a-sha256';
        return list;
      },
      /Invalid direct candidate patch descriptor/u,
    ],
  ];
  for (const [label, mutate, expected] of cases) {
    writeCandidates(mutate(structuredClone(candidates)));
    assert.throws(() => sidecarProfileRecipes('parser'), expected, label);
  }
});
