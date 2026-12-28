import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

export const recordHitKey = 'behaviorVerifier.recordHit';

/** @param {string} file */
export function realPath(file) {
  try {
    return realpathSync(file);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !('code' in error) ||
      (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')
    )
      throw error;
    return path.resolve(file);
  }
}

// Loading a transformed module is not a hit. Increment only when the
// replacement expression is evaluated, and preserve the replacement's value.
/**
 * @param {string} source
 * @param {{start:number, end:number, before:string, after:string, filePath?:string, operator?:string, targetRuntime?:string, statementBoundary?:boolean}} spec
 */
export function wrapMutation(source, spec) {
  const { filePath, start, end, before, after } = spec;
  if (source.slice(start, end) !== before)
    throw new Error(`Stale mutation at ${filePath}:${start}`);
  const hits = 'globalThis.__BEHAVIOR_MUTATION_HITS__';
  const record =
    spec.targetRuntime === 'browser'
      ? `${hits} = (${hits} || 0) + 1, globalThis.__BEHAVIOR_MUTATION_REPORT__?.()`
      : `globalThis[Symbol.for(${JSON.stringify(recordHitKey)})]?.()`;
  const prefix = spec.statementBoundary === true ? ';' : '';
  return `${source.slice(0, start)}${prefix}(${record}, (${after}))${source.slice(end)}`;
}

/** @param {string} markerFile @param {string} mutantId */
export function readHitCount(markerFile, mutantId) {
  if (!existsSync(markerFile)) return 0;
  let count = 0;
  for (const line of readFileSync(markerFile, 'utf8')
    .split('\n')
    .filter(Boolean)) {
    assert.ok(/^\d+$/.test(line), `Invalid hit delta: ${mutantId}`);
    count += Number(line);
  }
  assert.ok(Number.isSafeInteger(count), `Invalid hit count: ${mutantId}`);
  return count;
}
