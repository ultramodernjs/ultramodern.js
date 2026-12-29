import assert from 'node:assert/strict';
import test from 'node:test';
import { requiredRendererFeatureRows } from './feature-gates.mjs';
import {
  createReleaseSteps,
  oneAtATime,
  rendererFeatureRowLanes,
  runLanes,
  settled,
} from './release-steps.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));

test('Octane rows run after installation; generated Solid waits for specs', async () => {
  const octane = settled();
  const solid = settled();
  /** @type {string[]} */
  const started = [];
  const done = runLanes(
    rendererFeatureRowLanes,
    { 'octane installed': octane.promise, 'solid specs': solid.promise },
    row => started.push(row),
  );
  await tick();
  assert.deepEqual(started, []);
  octane.settle();
  await tick();
  assert.deepEqual(
    started.toSorted(),
    Object.keys(requiredRendererFeatureRows)
      .filter(row => row !== 'generated-solid')
      .toSorted(),
  );
  solid.settle();
  await done;
  assert.deepEqual(
    started.toSorted(),
    Object.keys(requiredRendererFeatureRows).toSorted(),
  );
});

test('independent lanes overlap and a failed row releases the next in its lane', async () => {
  const { step, results } = createReleaseSteps({
    describeFailure: error => {
      assert(error instanceof Error);
      return { summary: error.message, detail: '' };
    },
    write: () => {},
  });
  const first = settled();
  /** @type {string[]} */
  const started = [];
  const done = runLanes(
    [
      { after: 'ready', rows: ['first', 'next'] },
      { after: 'ready', rows: ['independent'] },
    ],
    { ready: Promise.resolve() },
    row =>
      step(row, async () => {
        started.push(row);
        if (row === 'first') {
          await first.promise;
          throw new Error('version check');
        }
      }),
  );
  await tick();
  assert.deepEqual(started.toSorted(), ['first', 'independent']);
  first.settle();
  await done;
  assert.deepEqual(
    Object.fromEntries(results.map(({ name, status }) => [name, status])),
    { first: 'FAIL', independent: 'PASS', next: 'PASS' },
  );
});

test('the schedule refuses a row twice or an unknown gate', async () => {
  await assert.rejects(
    runLanes(
      [
        { after: 'g', rows: ['x'] },
        { after: 'g', rows: ['x'] },
      ],
      { g: Promise.resolve() },
      () => {},
    ),
    /scheduled more than once/u,
  );
  await assert.rejects(
    runLanes([{ after: 'missing', rows: ['x'] }], {}, () => {}),
    /No schedule gate named missing/u,
  );
});

test('steps that overlap book their own time and status', async () => {
  let clock = 0;
  const { step, table } = createReleaseSteps({
    describeFailure: error => {
      assert(error instanceof Error);
      return { summary: error.message, detail: '' };
    },
    write: () => {},
    now: () => clock,
  });
  const gates = { long: settled(), short: settled() };
  const long = step('long', () => gates.long.promise);
  clock = 2000;
  const short = step('short', async () => {
    await gates.short.promise;
    throw new Error('short failed');
  });
  clock = 3000;
  gates.short.settle();
  assert.equal(await short, false);
  clock = 9000;
  gates.long.settle();
  assert.equal(await long, true);
  let ran = false;
  assert.equal(
    await step(
      'skipped',
      () => {
        ran = true;
      },
      false,
    ),
    false,
  );
  assert.equal(ran, false);
  assert.match(table(), /^skipped +SKIP +@9 +0$/mu);
  assert.match(table(), /^long +PASS +@0 +9$/mu);
  assert.match(table(), /^short +FAIL +@2 +1 +short failed$/mu);
});

test('one at a time runs bodies in call order, past a failure', async () => {
  const take = oneAtATime();
  /** @type {string[]} */
  const events = [];
  const gate = settled();
  const first = take(async () => {
    events.push('first');
    await gate.promise;
    throw new Error('first failed');
  });
  const second = take(async () => {
    events.push('second');
  });
  await tick();
  assert.deepEqual(events, ['first']);
  gate.settle();
  await assert.rejects(first, /first failed/u);
  await second;
  assert.deepEqual(events, ['first', 'second']);
});
