import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rewrite } from './edits.mts';
import { indexAccess } from './index-access.mts';

const rules = new Map([[4111, indexAccess]]);

function check(text: string, keys: string[], expected = text) {
  const findings = keys.map(key => ({
    line: 1,
    column: text.indexOf(key) + 1,
    code: 4111,
    message: `Property '${key}' comes from an index signature, so it must be accessed with ['${key}'].`,
  }));
  const apply = (input: string) =>
    rewrite('example.tsx', input, findings, rules);
  assert.equal(apply(text), expected);
  assert.equal(apply(expected), expected);
}

test('preserves receiver, optional calls, writes, trivia and UTF-16 offsets', () => {
  check(
    `'🚀'; bag?.child.run?.()`,
    ['child', 'run'],
    `'🚀'; bag?.['child']['run']?.()`,
  );
  check('bag /*a*/. /*b*/count++', ['count'], `bag /*a*/ /*b*/['count']++`);
  check('bag?./*note*/value', ['value'], `bag?./*note*/['value']`);
});

test('rejects stale keys and non-property contexts', () => {
  check('bag.valueOf', ['value']);
  check('bag[key]', ['key']);
  check('this.#key', ['key']);
  check('<ui.icons.Key />', ['icons', 'Key']);
  check('/* biome-ignore lint: deliberate */ bag.key', ['key']);
});

test('leaves compile-time substitutions alone', () => {
  for (const root of [
    'process.env',
    'import.meta.env',
    '__CONFIG__',
    'globalThis.process.env',
  ]) {
    check(`${root}.key`, ['key']);
  }
});
