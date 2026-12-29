import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {{name:string, message?:string, assertionResults:{fullName:string, status:string, meta?:{octaneTaskId?:string}, failureMessages?:string[]}[]}} VitestSuite
 * @typedef {{testResults:VitestSuite[], runEndReason:string, unhandledErrors?:unknown[]}} BatchReport
 * @typedef {{id:string,status:string,failures?:string[]}} Assertion
 * @typedef {{suite:string,loadError:string|null,assertions:Assertion[]}} Suite
 * @typedef {{suites:Suite[],commandFailures:{batch:number,message:string}[],unhandledErrors?:unknown[],runEndReasons?:string[]}} Evidence
 * @typedef {(file:string,args:string[],cwd:string)=>void} Execute
 * @typedef {(root:string,modules:string,packed:string|undefined,execute:Execute,options:{suites:string[],jsonReport:string,authoritativeIds:true})=>void} Qualify
 * @typedef {{modules:string,work:string,qualifyTree:Qualify,execute:Execute,batchSize?:number,record?:(event:InventoryEvent|BatchEvent)=>void}} Runner
 * @typedef {{phase:'inventory',baseline:number,composed:number,additional:string[],baselineDigest:string,composedDigest:string}} InventoryEvent
 * @typedef {{lane:string,batch:number,batches:number,suites:{suite:string,assertions:number,idsDigest:string,loadError:string|null}[],passed:number,failures:(Assertion & {suite:string})[],commandFailed:boolean}} BatchEvent
 */

/** @param {string[]} value */
export const hashInventory = value =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** @param {string} root */
export function hydrationSuites(root) {
  const directory = path.join(root, 'packages/octane/tests/hydration');
  return fs
    .readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.test.ts'))
    .map(name => `packages/octane/tests/hydration/${name}`)
    .sort();
}

/** @param {string[]} suites */
export function partitionSuites(suites, size = 8) {
  assert(
    Number.isInteger(size) && size >= 1 && size <= 12,
    'Bounded whole-suite batch size',
  );
  assert.deepEqual(
    suites,
    [...new Set(suites)].sort(),
    'Sorted unique suite inventory required',
  );
  return Array.from({ length: Math.ceil(suites.length / size) }, (_, index) =>
    suites.slice(index * size, (index + 1) * size),
  );
}

/**
 * @param {{testResults:VitestSuite[]}} report
 * @param {string} root
 * @param {string[]} expected
 */
export function readBatch(report, root, expected, requireTaskIds = false) {
  if (requireTaskIds) {
    for (const suite of report.testResults)
      for (const test of suite.assertionResults)
        assert(
          typeof test.meta?.octaneTaskId === 'string' &&
            test.meta.octaneTaskId.length > 0,
          `Missing authoritative Vitest task identity: ${suite.name}: ${test.fullName}`,
        );
  }
  const suites = report.testResults
    .map(suite => ({
      suite: path.relative(root, suite.name),
      loadError:
        suite.assertionResults.length > 0
          ? null
          : suite.message !== undefined && suite.message !== ''
            ? suite.message
            : 'No assertions loaded',
      assertions: suite.assertionResults.map(test => ({
        id:
          (test.meta?.octaneTaskId ?? '').length > 0
            ? `${test.meta?.octaneTaskId}: ${test.fullName}`
            : test.fullName,
        status: test.status,
        failures: test.failureMessages ?? [],
      })),
    }))
    .sort((a, b) => a.suite.localeCompare(b.suite));
  assert.deepEqual(
    suites.map(suite => suite.suite).sort(),
    [...expected].sort(),
    'Missing/duplicate/unexpected suites',
  );
  for (const suite of suites)
    assert.equal(
      new Set(suite.assertions.map(test => test.id)).size,
      suite.assertions.length,
      `Duplicate assertion IDs: ${suite.suite}`,
    );
  return suites;
}

/**
 * @param {Evidence} evidence
 * @param {string[]} expectedSuites
 */
export function assertHydrationEvidence(evidence, expectedSuites) {
  assert.deepEqual(
    evidence.suites.map(suite => suite.suite).sort(),
    expectedSuites,
    'Inventory coverage must be exact',
  );
  assert.equal(
    evidence.commandFailures.length,
    0,
    JSON.stringify(evidence.commandFailures),
  );
  assert.equal(
    evidence.unhandledErrors?.length ?? 0,
    0,
    'No unhandled worker errors',
  );
  assert(
    (evidence.runEndReasons ?? []).every(reason => reason === 'passed'),
    'Every shard must finish normally, never interrupted',
  );
  for (const suite of evidence.suites) {
    assert(
      suite.assertions.length > 0,
      `Suite must load assertions: ${suite.suite}`,
    );
    assert.equal(
      new Set(suite.assertions.map(test => test.id)).size,
      suite.assertions.length,
      `Duplicate assertion IDs: ${suite.suite}`,
    );
  }
  const failures = evidence.suites.flatMap(suite => [
    ...(suite.loadError !== null && suite.loadError !== ''
      ? [{ suite: suite.suite, loadError: suite.loadError }]
      : []),
    ...suite.assertions
      .filter(test => test.status !== 'passed')
      .map(test => ({ suite: suite.suite, ...test })),
  ]);
  assert.deepEqual(
    failures,
    [],
    'Full hydration gate: no load errors, failures, skips or pending assertions',
  );
}

/**
 * @param {{suites:Pick<Suite,'suite'|'assertions'>[]}} baseline
 * @param {{suites:Pick<Suite,'suite'|'assertions'>[]}} composed
 */
export function assertCommonAssertions(baseline, composed) {
  const bySuite = new Map(composed.suites.map(suite => [suite.suite, suite]));
  for (const suite of baseline.suites) {
    const match = bySuite.get(suite.suite);
    assert(
      match !== undefined,
      `Composed dropped baseline suite: ${suite.suite}`,
    );
    assert.deepEqual(
      match.assertions.map(test => test.id).sort(),
      suite.assertions.map(test => test.id).sort(),
      `Common assertion parity: ${suite.suite}`,
    );
  }
}

/** Collection only; not acceptance or a producer receipt.
 * @param {Runner & {lane:string,root:string,packed?:string,suites:string[]}} options
 */
export function collectHydrationLane({
  lane,
  root,
  modules,
  packed,
  suites,
  work,
  qualifyTree,
  execute,
  batchSize = 8,
  record = event => console.log('HYDRATION_BATCH', JSON.stringify(event)),
}) {
  assert(
    ['baseline', 'composed', 'packed'].includes(lane),
    'Known diagnostic lane',
  );
  assert.deepEqual(
    suites,
    hydrationSuites(root),
    'Lane must collect its whole current inventory',
  );
  fs.mkdirSync(work, { recursive: true });
  /** @type {Required<Evidence>} */
  const result = {
    suites: [],
    commandFailures: [],
    unhandledErrors: [],
    runEndReasons: [],
  };
  const batches = partitionSuites(suites, batchSize);
  for (const [index, selection] of batches.entries()) {
    const reportFile = path.join(
      work,
      `${lane}-${String(index).padStart(2, '0')}.json`,
    );
    assert(!fs.existsSync(reportFile), 'Do not overwrite evidence');
    let error;
    try {
      qualifyTree(root, modules, packed, execute, {
        suites: selection,
        jsonReport: reportFile,
        authoritativeIds: true,
      });
    } catch (failure) {
      error = failure instanceof Error ? failure : new Error(String(failure));
    }
    assert(
      fs.existsSync(reportFile),
      error?.message ?? `Missing batch report: ${lane}/${index}`,
    );
    /** @type {BatchReport} */
    const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    result.runEndReasons.push(report.runEndReason);
    result.unhandledErrors.push(...(report.unhandledErrors ?? []));
    const actual = readBatch(report, root, selection, true);
    result.suites.push(...actual);
    if (error !== undefined)
      result.commandFailures.push({ batch: index, message: error.message });
    fs.writeFileSync(
      path.join(work, `${lane}-statuses.json`),
      JSON.stringify(result, null, 2),
    );
    record({
      lane,
      batch: index + 1,
      batches: batches.length,
      suites: actual.map(suite => ({
        suite: suite.suite,
        assertions: suite.assertions.length,
        idsDigest: hashInventory(suite.assertions.map(test => test.id).sort()),
        loadError: suite.loadError,
      })),
      passed: actual
        .flatMap(suite => suite.assertions)
        .filter(test => test.status === 'passed').length,
      failures: actual.flatMap(suite =>
        suite.assertions
          .filter(test => test.status !== 'passed')
          .map(test => ({ suite: suite.suite, ...test })),
      ),
      commandFailed: error !== undefined,
    });
  }
  result.suites.sort((a, b) => a.suite.localeCompare(b.suite));
  const inventoryDigest = hashInventory(suites);
  const assertionIdsDigest = hashInventory(
    result.suites
      .flatMap(suite =>
        suite.assertions.map(test => `${suite.suite}: ${test.id}`),
      )
      .sort(),
  );
  const complete = { ...result, inventoryDigest, assertionIdsDigest };
  fs.writeFileSync(
    path.join(work, `${lane}-statuses.json`),
    JSON.stringify(complete, null, 2),
  );
  return complete;
}

/** Full sorted inventory, bounded whole-suite shards, with durable caller-owned evidence.
 * @param {Runner & {baselineRoot:string,composedRoot:string,packed?:string,sourceEvidence?:{baseline:Evidence,composed:Evidence}}} options
 */
export function qualifyAllHydration({
  baselineRoot,
  composedRoot,
  modules,
  packed,
  work,
  qualifyTree,
  execute,
  batchSize = 8,
  sourceEvidence,
  record = event => console.log('HYDRATION_BATCH', JSON.stringify(event)),
}) {
  assert(
    path.isAbsolute(work),
    'Absolute operation-owned evidence directory required',
  );
  fs.mkdirSync(work, { recursive: true });
  const baselineSuites = hydrationSuites(baselineRoot);
  const composedSuites = hydrationSuites(composedRoot);
  assert.equal(
    baselineSuites.length,
    180,
    'Exact authenticated latest inventory',
  );
  assert.equal(composedSuites.length, 198, 'Exact composed inventory');
  assert(
    baselineSuites.every(suite => composedSuites.includes(suite)),
    'No baseline suite may disappear',
  );
  const additional = composedSuites.filter(
    suite => !baselineSuites.includes(suite),
  );
  assert.equal(
    additional.length,
    18,
    'All additional port suites are included',
  );
  const inventory = { baselineSuites, composedSuites, additional };
  fs.writeFileSync(
    path.join(work, 'inventory.json'),
    JSON.stringify(inventory, null, 2),
  );
  record({
    phase: 'inventory',
    baseline: baselineSuites.length,
    composed: composedSuites.length,
    additional,
    baselineDigest: hashInventory(baselineSuites),
    composedDigest: hashInventory(composedSuites),
  });
  const runner = { work, modules, qualifyTree, execute, batchSize, record };
  /** @param {object} combined */
  function save(combined) {
    fs.writeFileSync(
      path.join(work, 'complete-statuses.json'),
      JSON.stringify(combined, null, 2),
    );
  }
  // Validate only after collecting every shard, including failed lanes.
  if (packed !== undefined && packed !== '') {
    const target = collectHydrationLane({
      ...runner,
      lane: 'packed',
      root: composedRoot,
      suites: composedSuites,
      packed,
    });
    save({ inventory, ...sourceEvidence, packed: target });
    assertHydrationEvidence(target, composedSuites);
    assert(
      sourceEvidence?.baseline !== undefined &&
        sourceEvidence.composed !== undefined,
      'Source full inventory evidence required',
    );
    assertHydrationEvidence(sourceEvidence.baseline, baselineSuites);
    assertHydrationEvidence(sourceEvidence.composed, composedSuites);
    assertCommonAssertions(sourceEvidence.composed, target);
    return { inventory, ...sourceEvidence, packed: target };
  }
  const baseline = collectHydrationLane({
    ...runner,
    lane: 'baseline',
    root: baselineRoot,
    suites: baselineSuites,
  });
  const composed = collectHydrationLane({
    ...runner,
    lane: 'composed',
    root: composedRoot,
    suites: composedSuites,
  });
  const combined = { inventory, ...sourceEvidence, baseline, composed };
  save(combined);
  assertHydrationEvidence(baseline, baselineSuites);
  assertHydrationEvidence(composed, composedSuites);
  assertCommonAssertions(baseline, composed);
  return combined;
}
