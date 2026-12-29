import assert from 'node:assert/strict';
import { test } from 'node:test';
import { condition } from './condition.mts';
import { rewrite } from './edits.mts';

const fix = (text: string, ...targets: string[]) =>
  rewrite(
    'example.tsx',
    text,
    targets.map(target => ({
      line: 1,
      column: text.indexOf(target) + 1,
      code: 377029,
      message:
        'Unexpected `string` type in condition, expected strictly a boolean instead. effect(strictBooleanExpressions)',
    })),
    new Map([[377029, condition]]),
  );

test('converts only the tested leaves and evaluates each getter or call once', () => {
  const input = 'if (!obj.value && (!read() || !other)) run();';
  const output =
    'if (!Boolean(obj.value) && (!Boolean(read()) || !Boolean(other))) run();';
  assert.equal(fix(input, 'obj', 'read', 'other'), output);
  assert.equal(fix(output, 'Boolean', 'obj', 'read', 'other'), output);
});

test('keeps ternary branches and value-bearing short circuits intact', () => {
  const input = 'const v = flag ? count && render() : name || fallback;';
  assert.equal(fix(input, 'flag'), input.replace('flag', 'Boolean(flag)'));
  assert.equal(fix(input, 'count', 'render', 'name', 'fallback'), input);
});

test('does not coerce JSX values, nullish operands or loop updates', () => {
  const input =
    'for (; ready; step()) show(<p>{zero && child}{value ?? alt}</p>);';
  assert.equal(fix(input, 'ready'), input.replace('ready', 'Boolean(ready)'));
  assert.equal(fix(input, 'step', 'zero', 'child', 'value', 'alt'), input);
});

test('an aggregate report never coerces a narrowing call or a negated boolean', () => {
  const input = 'if (Array.isArray(xs) && xs.length) go();';
  assert.equal(fix(input, 'Array.isArray', 'xs.length'), input);
  const negated = 'if (!ok() || path) go();';
  assert.equal(fix(negated, '!ok', 'path'), negated);
});

test('a primitive diagnostic can omit false from a union that the guard narrows', () => {
  for (const [input, checked] of [
    ['if (href) use(href);', 'href'],
    ['if (!href) return; use(href);', 'href'],
    ['const path = props.url ? props.url.trim() : "";', 'props.url'],
    ["if (item['link']) use(item.link);", 'item'],
    ['if (ok && path) use(path);', 'path'],
    ['if (name) use(n\\u0061me);', 'name'],
  ] as const) {
    assert.equal(fix(input, checked), input);
  }
});
