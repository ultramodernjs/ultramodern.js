import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { arrowBody } from './arrow-body.mts';
import { condition } from './condition.mts';
import { type Finding, type Rule, rewrite } from './edits.mts';
import { indexAccess } from './index-access.mts';

const rules = new Map<number, Rule>([
  [4111, indexAccess],
  [377029, condition],
  [377084, arrowBody],
]);
const primitive =
  'Unexpected `number` type in condition, expected strictly a boolean instead. effect(strictBooleanExpressions)';
const arrow =
  'This arrow function block only returns an expression and can use a concise body. effect(unnecessaryArrowBlock)';
const key =
  "Property 'count' comes from an index signature, so it must be accessed with ['count'].";
const apply = (text: string, findings: Finding[]) =>
  rewrite('test.ts', text, findings, rules);

test('one plan per source site, including overlapping project and sweep reports', () => {
  const text = 'const f = () => { return bag.count ? 1 : 0; };';
  const findings = [
    { code: 377084, line: 1, column: text.indexOf('{') + 1, message: arrow },
    {
      code: 377029,
      line: 1,
      column: text.indexOf('bag') + 1,
      message: primitive,
    },
    { code: 4111, line: 1, column: text.indexOf('count') + 1, message: key },
  ];
  const output = "const f = () => Boolean(bag['count']) ? 1 : 0;";
  assert.equal(apply(text, findings.concat(findings)), output);
  assert.equal(apply(text, findings.toReversed()), output);
  assert.equal(apply(output, findings), output);
});

test('conflicting types and blocked edits preserve all connected anchors, not unrelated lines', () => {
  const text =
    'const f = () => {\r\n  return bag.count;\r\n};\r\nif (cost) go();';
  const cost = { code: 377029, line: 4, column: 5, message: primitive };
  const findings = [
    { code: 377084, line: 1, column: 17, message: arrow },
    { code: 4111, line: 2, column: 14, message: key },
    { code: 7006, line: 3, column: 1, message: 'unrelated' },
    cost,
  ];
  assert.equal(apply(text, findings), text.replace('cost', 'Boolean(cost)'));
  const union = [
    ...findings,
    { ...cost, message: primitive.replace('number', 'undefined') },
  ];
  assert.equal(apply(text, union), text);
  assert.equal(apply(text, union.toReversed()), text);
  const guard = 'if (bag.count && process.env.MODE) go();';
  assert.equal(
    apply(guard, [
      { code: 4111, line: 1, column: guard.indexOf('count') + 1, message: key },
      {
        code: 4111,
        line: 1,
        column: guard.indexOf('MODE') + 1,
        message: key.replaceAll('count', 'MODE'),
      },
    ]),
    guard,
  );
});

test('refuses shadowed Boolean, broken input, impossible positions and overlapping replacements', () => {
  const line = 'if (value) go();';
  const finding = { code: 377029, line: 1, column: 5, message: primitive };
  for (const text of [
    `${line}\nfunction run(Boolean) { return Boolean(value); }`,
    `${line}\nconst broken = ;`,
  ])
    assert.equal(apply(text, [finding]), text);
  assert.equal(apply(line, [{ ...finding, column: 1000 }]), line);
  assert.equal(apply(line, [finding, { ...finding, column: 1000 }]), line);
  assert.equal(rewrite('input.d.ts', line, [finding], rules), line);
  assert.throws(
    () =>
      rewrite(
        'input.ts',
        line,
        [finding],
        new Map([
          [
            377029,
            () => [
              { start: 1, end: 3, text: '' },
              { start: 2, end: 4, text: '' },
            ],
          ],
        ]),
      ),
    /Overlapping/,
  );
});

test('preserves truthiness, one read per operand, short circuit and getter failures', () => {
  const text = 'if (!bag.count || read()) hit();';
  const next = apply(text, [
    { code: 377029, line: 1, column: 6, message: primitive },
    { code: 4111, line: 1, column: 10, message: key },
    { code: 377029, line: 1, column: 19, message: primitive },
  ]);
  assert.equal(next, "if (!Boolean(bag['count']) || Boolean(read())) hit();");
  function run(program: string, value: unknown) {
    const calls: string[] = [];
    const context = {
      bag: {
        get count() {
          calls.push('count');
          if (value instanceof Error) throw value;
          return value;
        },
      },
      read: () => calls.push('read'),
      hit: () => calls.push('hit'),
    };
    runInNewContext(program, context);
    return calls;
  }
  for (const value of [false, 0, '', Number.NaN, undefined, {}, true, 1])
    assert.deepEqual(run(next, value), run(text, value));
  const error = new Error('read failed');
  for (const input of [text, next])
    assert.throws(
      () => run(input, error),
      cause => cause === error,
    );
});
