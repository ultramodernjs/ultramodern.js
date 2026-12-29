const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('candidate profiles cover the active graph exactly once without rewriting it', async () => {
  const { sidecarProfileRecipes } = await import('../sidecar-profiles.mjs');
  const { assertRecipeGraph } = await import(
    '../../ultramodern-supply/verify-sidecars.mjs'
  );
  const file = path.resolve(
    __dirname,
    '../../ultramodern-supply/sidecars.json',
  );
  const before = fs.readFileSync(file, 'utf8');
  /** @type {{id: string}[]} */
  const active = JSON.parse(before);
  const candidates = ['mf-cohort', 'tanstack-redact', 'parser'].flatMap(
    sidecarProfileRecipes,
  );
  assert.deepEqual(
    candidates.map(recipe => recipe.id).sort(),
    active.map(recipe => recipe.id).sort(),
  );
  assertRecipeGraph(candidates);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});
