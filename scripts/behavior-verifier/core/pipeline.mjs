import path from 'node:path';

/**
 * @typedef {{line:number, code:string, rule:string}} Violation
 * @typedef {{name:string}} Variant
 * @typedef {{control:unknown, matrix?:readonly Variant[]}} Binding
 * @typedef {{id:string, filePath:string, operator:string, line:number, before:string, after:string}} Candidate
 * @typedef {Omit<Candidate,'id'|'filePath'> & {mutantId:string, targetFile:string, hitCount:number}} MutationEvidence
 * @typedef {MutationEvidence & {status:'not_executed'|'killed'|'survived'}} MutationResult
 * @typedef {{gate:string, code:'MUTANT_SURVIVED', evidence:MutationEvidence & {observed:string}}} Survivor
 * @typedef {{gate:string, code:'MUTANT_NOT_EXECUTED', evidence:MutationEvidence}} Unexecuted
 * @typedef {{gate:string, label:string, status:'PASS'|'FAIL'|'SKIP', detail:string}} GateResult
 * @typedef {Record<string,unknown>} Evidence
 */
/** @template T @typedef {T | Promise<T>} Step */
/**
 * @template W,B
 * @template {Candidate} M
 * @typedef {{
 *   prepare(dir:string, binding:B):Step<W>,
 *   resetWorkspace(ctx:W):Step<void>,
 *   runMutant(ctx:W, binding:B, mutant:M, index:number):Step<{loaded:boolean, hitCount:number, failed:number}>,
 *   formatTargetFile(file:string):string
 * }} WorkerAdapter
 */
/**
 * @template W,B
 * @typedef {{type:string, supportsOffGate:boolean, supportsMutation:boolean, setMode(mode:'off'):Step<void>, runOff(ctx:W,binding:B):Step<{failed:number}>}} Control
 */
/**
 * @template W
 * @template {Binding} B
 * @template {Candidate} M
 * @template {Control<W,B>} C
 * @template {{detail:string}} G
 * @typedef {WorkerAdapter<W,B,M> & {
 *   getTargetLabel(binding:unknown):string|undefined,
 *   validateBinding(binding:unknown):Step<void>,
 *   inspectTest(binding:B):Step<readonly Violation[]>,
 *   inspectionPassDetail?:string,
 *   runGuarded(ctx:W,binding:B,variant?:string):Step<G>,
 *   createControl(ctx:W,binding:B):Step<C>,
 *   discoverMutants(ctx:W,binding:B,control:C):Step<readonly M[]>,
 *   applyMatrixVariant(ctx:W,binding:B,entry:Variant):Step<void>,
 *   runTimingPerturbation?(ctx:W,binding:B,baseline:G):Step<{detail:string,skipped?:boolean}>
 * }} HostAdapter
 */

/** @type {[string,string,string][]} */
const gates = [
  ['gate1-anti-cheat', 'Anti-Cheat', 'FORBIDDEN_TEST_PATTERN'],
  ['gate2-baseline-safety', 'Baseline (ON)', 'BASELINE_FAILED'],
  ['gate3-control-off', 'Control (OFF)', 'CONTROL_OFF_INVALID'],
  ['gate4-auto-mutation', 'Auto-Mutation', 'MUTATION_RUN_FAILED'],
  ['gate5-matrix', 'Matrix', 'MATRIX_VARIANT_FAILED'],
  ['gate6-timing-perturbation', 'Timing', 'TIMING_PERTURBATION_FAILED'],
];

/** @param {number} index */
function gateAt(index) {
  const gate = gates[index];
  if (gate === undefined) throw new RangeError(`Unknown gate index: ${index}`);
  return gate;
}

/**
 * @param {string} code
 * @param {Evidence} evidence
 */
export function gateError(code, evidence) {
  return Object.assign(new Error(code), { gateCode: code, evidence });
}

/** @param {unknown} value @returns {value is Evidence} */
function isRecord(value) {
  return value !== null && typeof value === 'object';
}

// prepare owns workspace creation. Each worker reuses one opaque context and
// restores its ON snapshot before each run. Keep results in discovery order.
/**
 * @template W,B
 * @template {Candidate} M
 * @param {string} tempDir
 * @param {W} ctx
 * @param {WorkerAdapter<W,B,M>} adapter
 * @param {B} binding
 * @param {readonly M[]} mutants
 * @param {number} concurrency
 */
async function runWorkers(
  tempDir,
  ctx,
  adapter,
  binding,
  mutants,
  concurrency,
) {
  const count = Math.min(concurrency, mutants.length);
  const slots = [];
  for (let i = 0; i < count; i++) {
    slots.push(
      i === 0
        ? ctx
        : await adapter.prepare(path.join(tempDir, `worker-${i}`), binding),
    );
  }
  /** @type {MutationResult[]} */
  const results = [];
  const pending = mutants.entries();
  /** @type {{error:unknown} | undefined} */
  let firstError;
  await Promise.all(
    slots.map(async slot => {
      try {
        while (firstError === undefined) {
          const next = pending.next();
          if (next.done === true) break;
          const [index, m] = next.value;
          await adapter.resetWorkspace(slot);
          const { loaded, hitCount, failed } = await adapter.runMutant(
            slot,
            binding,
            m,
            index,
          );
          if (!loaded) throw new Error(`Mutation did not load: ${m.id}`);
          results[index] = {
            mutantId: m.id,
            operator: m.operator,
            targetFile: adapter.formatTargetFile(m.filePath),
            line: m.line,
            before: m.before,
            after: m.after,
            hitCount,
            status:
              hitCount === 0
                ? 'not_executed'
                : failed > 0
                  ? 'killed'
                  : 'survived',
          };
        }
      } catch (error) {
        // Drain in-flight workers before the caller disposes their workspace.
        firstError ??= { error };
      }
    }),
  );
  if (firstError !== undefined) throw firstError.error;
  return results;
}

/**
 * @param {MutationResult[]} mutants
 * @param {Survivor[]} survivedMutants
 * @param {Unexecuted[]} notExecutedMutants
 * @param {string|undefined} testFile
 */
function summarizeMutants(
  mutants,
  survivedMutants,
  notExecutedMutants,
  testFile,
) {
  const killed = new Set();
  const [gate] = gateAt(3);
  for (const { status, ...evidence } of mutants) {
    if (status === 'killed') killed.add(evidence.mutantId);
    else if (status === 'not_executed') {
      notExecutedMutants.push({ gate, code: 'MUTANT_NOT_EXECUTED', evidence });
    } else {
      survivedMutants.push({
        gate,
        code: 'MUTANT_SURVIVED',
        evidence: { ...evidence, observed: `${testFile} passed` },
      });
    }
  }
  if (killed.size === 0)
    throw gateError('NO_MUTANT_KILLED', {
      testFile,
      total: mutants.length,
      notExecuted: notExecutedMutants.length,
    });
  return `${killed.size}/${mutants.length} killed (survived: ${survivedMutants.length}, not_executed: ${notExecutedMutants.length})`;
}

// HostAdapter: binding and workspace details stay with the caller. Guarded
// runs return {detail} or throw gateError. Controls expose capabilities, a
// mode setter, and runOff returning {failed}. Discovery supplies candidates,
// not verdicts: only execution evidence from a worker can kill a candidate.
/**
 * @template W
 * @template {Binding} B
 * @template {Candidate} M
 * @template {Control<W,B>} C
 * @template {{detail:string}} G
 * @param {string} tempDir
 * @param {{title:string,must:string,mustNot:string}} behavior
 * @param {B|undefined} binding
 * @param {HostAdapter<W,B,M,C,G>} adapter
 * @param {{concurrency?:number}} [options]
 */
export async function verifyBehavior(
  tempDir,
  { title, must, mustNot },
  binding,
  adapter,
  { concurrency = 3 } = {},
) {
  const started = performance.now();
  /** @type {GateResult[]} */
  const gateResults = [];
  /** @type {MutationResult[]} */
  let mutants = [];
  /** @type {Survivor[]} */
  const survivedMutants = [];
  /** @type {Unexecuted[]} */
  const notExecutedMutants = [];
  let testFile;
  let variant;
  let failure = null;
  /** @type {(status:GateResult['status'],detail:string)=>void} */
  const record = (status, detail) => {
    const [gate, label] = gateAt(gateResults.length);
    gateResults.push({ gate, label, status, detail });
  };
  try {
    testFile = adapter.getTargetLabel(binding);
    await adapter.validateBinding(binding);
    if (binding === undefined) throw new Error(`Missing binding: ${title}`);
    const violations = await adapter.inspectTest(binding);
    const [first] = violations;
    if (first !== undefined)
      throw gateError(first.code, { testFile, violations });
    record('PASS', adapter.inspectionPassDetail ?? '0 violations');

    const ctx = await adapter.prepare(tempDir, binding);
    await adapter.resetWorkspace(ctx);
    const baseline = await adapter.runGuarded(ctx, binding);
    record('PASS', baseline.detail);

    const control = await adapter.createControl(ctx, binding);
    if (control.supportsOffGate) {
      await adapter.resetWorkspace(ctx);
      await control.setMode('off');
      const { failed } = await control.runOff(ctx, binding);
      if (failed === 0)
        throw gateError('CONTROL_OFF_PASSED', {
          testFile,
          control: binding.control,
        });
      record('PASS', `${failed} failed as expected`);
      await adapter.resetWorkspace(ctx);
    } else record('SKIP', control.type);

    if (control.supportsMutation) {
      const candidates = await adapter.discoverMutants(ctx, binding, control);
      mutants = await runWorkers(
        tempDir,
        ctx,
        adapter,
        binding,
        candidates,
        concurrency,
      );
      record(
        'PASS',
        summarizeMutants(
          mutants,
          survivedMutants,
          notExecutedMutants,
          testFile,
        ),
      );
    } else record('SKIP', control.type);

    if (binding.matrix !== undefined && binding.matrix.length > 0) {
      for (const entry of binding.matrix) {
        variant = entry.name;
        await adapter.resetWorkspace(ctx);
        await adapter.applyMatrixVariant(ctx, binding, entry);
        await adapter.runGuarded(ctx, binding, variant);
      }
      record(
        'PASS',
        `${binding.matrix.length}/${binding.matrix.length} variants passed (${binding.matrix.map(e => e.name).join(', ')})`,
      );
    } else record('SKIP', 'none configured');
    variant = undefined;
    if (typeof adapter.runTimingPerturbation === 'function') {
      const result = await adapter.runTimingPerturbation(
        ctx,
        binding,
        baseline,
      );
      record(result.skipped === true ? 'SKIP' : 'PASS', result.detail);
    } else record('SKIP', 'not supported');
  } catch (error) {
    const [gate, , fallback] = gateAt(gateResults.length);
    const { gateCode, evidence, message } = isRecord(error) ? error : {};
    const code = typeof gateCode === 'string' ? gateCode : fallback;
    failure = {
      gate,
      code,
      evidence: isRecord(evidence) ? evidence : { testFile, variant, message },
    };
    record('FAIL', code);
  }
  return {
    behavior: title,
    must,
    mustNot,
    testFile,
    ok: failure === null,
    durationMs: Math.round(performance.now() - started),
    gates: gateResults,
    mutants,
    survivedMutants,
    notExecutedMutants,
    failure,
  };
}
