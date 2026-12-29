import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { confinedPath } from '../lib/file-evidence.mjs';
import { digestFile, rendererFeatureBinding } from './feature-gates.mjs';
import { readCohort } from './installed-cohort.mjs';

const nativePackages = [
  'solid-js',
  '@solidjs/web',
  '@solidjs/signals',
  '@solidjs/compiler',
];
const solidVersion = '2.0.6';
/** @type {Readonly<Record<string,string>>} */
const installedTuple = Object.freeze({
  ...Object.fromEntries(nativePackages.map(name => [name, solidVersion])),
  '@solidjs/compiler': '2.0.5',
  '@babel/core': '8.1.9',
  typescript: '7.1.2',
  seroval: '1.9.11',
  'seroval-plugins': '1.9.4',
});

/**
 * Only the completed original strict-build/browser proof may supply this row.
 * @typedef {{sourceRevision:string,manifestSha256:string,frameworkCohortDigest:string}} Binding
 * @typedef {{earlyChunk?:number|undefined,lateChunk?:number|undefined,gapMs?:number|undefined}} StreamProof
 * @typedef {{gate:string,sourceRevision:string,manifestSha256:string,cohortDigest:string,installedCopies:number,
 * tuple:Record<string,string>,types:{entries:string[],generatedDigests:Record<string,string>,
 * bundle:{diagnostic:string,owners:Record<string,{root:string,resources:string[]}>}},
 * browser:{retainedSsrNodes:boolean,deferredHydration:boolean,nativeAction:boolean,nativeNavigation:boolean,
 * overlappingRequestIsolation:boolean,completion:StreamProof,cancellation:StreamProof,
 * serverAbortAndLoaderCleanup:boolean,documentReload:boolean,blockedEntryRequests:string[],deliveredEntryRequests:string[]}}} SolidResult
 * @param {SolidResult} result
 * @param {Binding} binding
 */
export function verifyGeneratedSolidResult(result, binding) {
  assert.equal(result.gate, 'solid-generated-installed-consumer');
  assert.equal(result.sourceRevision, binding.sourceRevision);
  assert.equal(result.manifestSha256, binding.manifestSha256);
  assert.equal(result.cohortDigest, binding.frameworkCohortDigest);
  assert(
    Number.isInteger(result.installedCopies) && result.installedCopies > 0,
  );
  assert.deepEqual(
    result.tuple,
    installedTuple,
    'The generated consumer must use the actual stable Solid 2.0.6 tuple',
  );
  const types = result.types;
  assert(Array.isArray(types?.entries) && types.entries.length > 0);
  assert.equal(new Set(types.entries).size, types.entries.length);
  assert.deepEqual(
    Object.keys(types.generatedDigests).sort(),
    [...types.entries].sort(),
  );
  for (const entry of types.entries) {
    assert(!path.isAbsolute(entry) && !entry.split(/[\\/]/u).includes('..'));
    const digest = types.generatedDigests[entry];
    assert(digest !== undefined);
    assert.match(digest, /^[a-f0-9]{64}$/u);
  }
  const bundle = types.bundle;
  assert.equal(typeof bundle?.diagnostic, 'string');
  for (const name of nativePackages.slice(0, 3)) {
    const owner = bundle.owners[name];
    assert(owner !== undefined && path.isAbsolute(owner.root));
    assert(Array.isArray(owner.resources) && owner.resources.length > 0);
  }
  const browser = result.browser;
  const completion = browser?.completion;
  const cancellation = browser?.cancellation;
  const checks = {
    strictGeneratedTypes: types.entries.length > 0,
    sameNativeOwner: nativePackages.every(
      name => result.tuple[name] === installedTuple[name],
    ),
    retainedHydration:
      browser.retainedSsrNodes === true && browser.deferredHydration === true,
    nativeActions: browser.nativeAction === true,
    nativeNavigation: browser.nativeNavigation === true,
    requestIsolation: browser.overlappingRequestIsolation === true,
    incrementalStreaming:
      Number.isInteger(completion?.earlyChunk) &&
      completion.earlyChunk !== undefined &&
      completion.earlyChunk > 0 &&
      Number.isInteger(completion.lateChunk) &&
      completion.lateChunk !== undefined &&
      completion.lateChunk > completion.earlyChunk &&
      Number.isFinite(completion.gapMs) &&
      completion.gapMs !== undefined &&
      completion.gapMs >= 250,
    cancellation:
      Number.isInteger(cancellation?.earlyChunk) &&
      cancellation.earlyChunk !== undefined &&
      cancellation.earlyChunk > 0 &&
      cancellation.lateChunk === undefined &&
      cancellation.gapMs === undefined &&
      browser.serverAbortAndLoaderCleanup === true,
    noDocumentReload: browser.documentReload === false,
    deliveredNativeEntry:
      Array.isArray(browser.blockedEntryRequests) &&
      browser.blockedEntryRequests.length > 0 &&
      Array.isArray(browser.deliveredEntryRequests) &&
      browser.deliveredEntryRequests.length > 0,
  };
  for (const [check, passed] of Object.entries(checks))
    assert.equal(
      passed,
      true,
      `Generated Solid consumer did not execute ${check}`,
    );
  return checks;
}

/** Rebuild and exercise the actual cohort-installed public Solid workspace.
 * @param {{renderer:string,signal?:AbortSignal,manifestPath:string,binding:Binding,consumerRoot:string,
 * receiptPath:string,log:string,browserDependencyRoot:string,browserExecutable?:string}} context
 */
export async function runPackedGeneratedSolidProof(context) {
  assert.equal(context.renderer, 'solid');
  context.signal?.throwIfAborted();
  const cohort = readCohort(context.manifestPath);
  const binding = rendererFeatureBinding(cohort);
  assert.deepEqual(
    context.binding,
    binding,
    'Generated Solid proof used another cohort',
  );
  const ownedTempDir = process.env['OWNED_TEMP_DIR'];
  assert(ownedTempDir, 'Generated Solid proof requires an owned release run');
  const leaseRoot = fs.realpathSync(ownedTempDir);
  const appRoot = fs.realpathSync(context.consumerRoot);
  confinedPath(leaseRoot, path.relative(leaseRoot, appRoot));
  const receiptPath = path.resolve(context.receiptPath);
  const log = path.resolve(context.log);
  const observationsPath = `${receiptPath}.observations.json`;
  for (const filename of [receiptPath, log, observationsPath]) {
    confinedPath(leaseRoot, path.relative(leaseRoot, filename));
    assert(
      !fs.existsSync(filename),
      `Generated Solid evidence already exists: ${filename}`,
    );
  }
  assert.equal(new Set([receiptPath, log, observationsPath]).size, 3);
  fs.writeFileSync(
    log,
    'Running the actual installed Solid strict-build/browser consumer.\n',
    { flag: 'wx' },
  );
  try {
    const { runGeneratedSolidConsumer } = await import(
      '../../tests/ultramodern-renderers/solid-admission/generated-consumer.mjs'
    );
    const result = await runGeneratedSolidConsumer({
      appRoot,
      manifestPath: context.manifestPath,
      browserRoot: context.browserDependencyRoot,
      browserExecutable: context.browserExecutable,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });
    context.signal?.throwIfAborted();
    const checks = verifyGeneratedSolidResult(result, binding);
    for (const [entry, expected] of Object.entries(
      result.types.generatedDigests,
    ))
      assert.equal(
        digestFile(confinedPath(appRoot, entry)),
        expected,
        'Generated Solid entry changed after its strict/browser proof',
      );
    fs.writeFileSync(observationsPath, `${JSON.stringify(result, null, 2)}\n`, {
      flag: 'wx',
    });
    fs.appendFileSync(
      log,
      `Completed original strict/browser assertions; observations: ${observationsPath}\n`,
    );
    const receipt = {
      status: 'passed',
      binding,
      checks,
      evidence: [log, observationsPath].map(filename => ({
        path: filename,
        sha256: digestFile(filename),
      })),
    };
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, {
      flag: 'wx',
    });
    return receipt;
  } catch (error) {
    fs.appendFileSync(
      log,
      `${error instanceof Error ? (error.stack ?? error) : error}\n`,
    );
    throw error;
  }
}
