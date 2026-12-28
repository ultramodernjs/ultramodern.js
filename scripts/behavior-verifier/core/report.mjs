/** @typedef {Awaited<ReturnType<typeof import('./pipeline.mjs').verifyBehavior>>} Receipt */

/** @param {Receipt} result */
export function formatTextReport(result, safetyNote = '') {
  const lines = [];
  for (const m of result.mutants) {
    lines.push(`${m.mutantId} — hitCount=${m.hitCount}, ${m.status}`);
    if (m.status !== 'killed') {
      lines.push(
        `  ${m.status} at ${m.targetFile}:${m.line} [${m.operator}]: ${m.before} => ${m.after}`,
      );
    }
  }
  if (result.failure !== null) {
    const { gate, code, evidence } = result.failure;
    lines.push(`Failure: [${gate}] ${code}`);
    const { violations, variant, total, notExecuted, message, output } =
      evidence;
    if (Array.isArray(violations)) {
      /** @type {unknown[]} */
      const entries = violations;
      for (const v of entries) {
        if (
          typeof v !== 'object' ||
          v === null ||
          !('line' in v) ||
          !('code' in v) ||
          !('rule' in v)
        )
          continue;
        lines.push(`  line ${v.line}: ${v.code} (${v.rule})`);
      }
    }
    for (const [key, values] of Object.entries(evidence)) {
      if (
        Array.isArray(values) &&
        values.length > 0 &&
        values.every(v => typeof v === 'string')
      ) {
        lines.push(`  ${key}: ${values.join(' | ')}`);
      }
    }
    if (typeof variant === 'string' && variant.length > 0) {
      lines.push(`  variant: ${variant}`);
    }
    if (typeof total === 'number') {
      lines.push(`  candidates: ${total}, not_executed: ${notExecuted}`);
    }
    if (typeof message === 'string' && message.length > 0) {
      lines.push(`  message: ${message}`);
    }
    if (typeof output === 'string' && output.length > 0) {
      lines.push(output.trimEnd());
    }
  }
  const rows = result.gates.map(
    (g, index) =>
      `  [${g.status}] Gate ${index + 1} ${g.label.padEnd(14)} — ${g.detail}`,
  );
  lines.push(
    `Verification Receipt — ${result.behavior}
  Must:    ${result.must}
  MustNot: ${result.mustNot}${safetyNote}
  Test:    ${result.testFile}

${rows.join('\n')}

Result: ${result.ok ? 'VERIFIED' : 'FAILED'} (${(result.durationMs / 1000).toFixed(1)}s)`,
  );
  return lines.join('\n');
}

/**
 * @param {readonly Receipt[]} results
 * @param {string} [error]
 */
export function formatJsonReport(results, error) {
  return JSON.stringify(
    error === undefined
      ? { ok: results.every(r => r.ok), results }
      : { ok: false, error, results },
  );
}
