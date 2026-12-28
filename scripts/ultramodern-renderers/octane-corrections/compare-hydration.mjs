import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {import('./qualify-all-hydration.mjs').Execute} Execute
 * @typedef {{testResults:import('./qualify-all-hydration.mjs').VitestSuite[], numPassedTests:number,numFailedTests:number,numTotalTestSuites:number}} Report
 * @param {Report} report
 */
function outcomes(report) {
  /** @type {Map<string,string>} */
  const result = new Map();
  for (const suite of report.testResults) {
    assert(
      suite.assertionResults.length > 0,
      `Suite did not load: ${suite.name}`,
    );
    for (const test of suite.assertionResults) {
      const id = `${path.basename(suite.name)}: ${test.fullName}`;
      assert(!result.has(id), `Duplicate differential test identity: ${id}`);
      result.set(id, test.status);
    }
  }
  return result;
}

/** Compare the observed failing hydration slices, never another broad sweep.
 * @param {{baselineRoot:string,composedRoot:string,modules:string,work:string,execute:Execute,qualifyTree:(root:string,modules:string,packed:undefined,execute:Execute,options:{parityOnly:true,jsonReport:string})=>void}} options
 */
export function compareHydrationTrees({
  baselineRoot,
  composedRoot,
  modules,
  work,
  qualifyTree,
  execute,
}) {
  assert(
    path.isAbsolute(work),
    'Operation-owned absolute report directory required',
  );
  assert.equal(
    typeof qualifyTree,
    'function',
    'Owning runtime qualification hook required',
  );
  assert.equal(typeof execute, 'function', 'Sanitized owning runner required');
  fs.mkdirSync(work, { recursive: true });
  /** @type {string[]} */
  const files = [];
  /**
   * @param {'baseline'|'composed'} name
   * @param {string} root
   * @returns {Report}
   */
  function collect(name, root) {
    const report = path.join(work, `${name}.json`);
    assert(
      !fs.existsSync(report),
      `Do not overwrite another operation: ${report}`,
    );
    files.push(report);
    let failure;
    try {
      qualifyTree(root, modules, undefined, execute, {
        parityOnly: true,
        jsonReport: report,
      });
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
    assert(
      fs.existsSync(report),
      failure?.message ?? 'Missing Vitest differential report',
    );
    return JSON.parse(fs.readFileSync(report, 'utf8'));
  }
  try {
    const control = collect('baseline', baselineRoot);
    const candidate = collect('composed', composedRoot);
    const baseline = outcomes(control);
    const composed = outcomes(candidate);
    assert.deepEqual(
      [...composed.keys()].sort(),
      [...baseline.keys()].sort(),
      'Latest source and composed source must run identical assertions',
    );
    const introducedFailures = [...composed]
      .filter(
        ([id, status]) => status !== 'passed' && baseline.get(id) === 'passed',
      )
      .map(([id]) => id);
    /** @param {Report} report */
    const summary = report => ({
      passed: report.numPassedTests,
      failed: report.numFailedTests,
      suites: report.numTotalTestSuites,
    });
    assert.deepEqual(
      introducedFailures,
      [],
      'Composed source regresses latest hydration',
    );
    assert.equal(
      control.numFailedTests,
      0,
      'Latest-source control must pass, not mask regressions',
    );
    assert.equal(
      candidate.numFailedTests,
      0,
      'Composed-source parity must pass',
    );
    return {
      baseline: summary(control),
      composed: summary(candidate),
      introducedFailures,
    };
  } finally {
    for (const file of files)
      fs.rmSync(file, {
        force: true,
      });
  }
}
