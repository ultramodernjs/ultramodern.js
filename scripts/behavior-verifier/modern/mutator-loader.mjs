import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { realPath, wrapMutation } from '../core/mutation-runtime.mjs';
import { instrumentBuilder, targetsBuilder } from './builder-hook.mjs';

/**
 * @typedef {Pick<import('./adapter.mjs').Mutant, 'filePath' | 'start' | 'end' | 'before' | 'after' | 'statementBoundary' | 'targetRuntime'> & {loadedFile:string, markerFile?:string}} Mutation
 * @typedef {Mutation | {targetRuntime:import('./adapter.mjs').Runtime, filePath?:never, markerFile?:never}} MutationSpec
 */
const { LAYER3_MUTATION_SPEC } = process.env;
/** @type {MutationSpec | null} */
const spec = JSON.parse(LAYER3_MUTATION_SPEC ?? 'null');
const target =
  spec?.filePath === undefined || spec.filePath === ''
    ? undefined
    : realPath(spec.filePath);
/** @param {string} file */
const targetsFile = file => target !== undefined && realPath(file) === target;

// Also called by the browser loader. Compilation proves load, not execution.
/**
 * @param {string} source
 * @param {string} file
 */
export function mutate(source, file) {
  if (spec?.filePath === undefined || !targetsFile(file)) return source;
  const transformed = wrapMutation(source, spec);
  appendFileSync(spec.loadedFile, '1');
  return transformed;
}

/**
 * @param {string} source
 * @param {string} file
 */
export function transformModule(source, file) {
  if (spec?.targetRuntime !== 'browser' && targetsFile(file))
    return mutate(source, file);
  return targetsBuilder(file) ? instrumentBuilder(source, file) : source;
}

/** @type {import('node:module').LoadHook} */
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (result.format !== 'module' || !url.startsWith('file:')) return result;
  const file = fileURLToPath(url);
  if (
    !targetsBuilder(file) &&
    !(spec?.targetRuntime !== 'browser' && targetsFile(file))
  )
    return result;
  const { source } = result;
  if (source === undefined) throw new Error(`Missing module source: ${file}`);
  if (source instanceof BigInt64Array || source instanceof BigUint64Array)
    throw new TypeError(`Invalid module source: ${file}`);
  const bytes = Buffer.from(
    source instanceof ArrayBuffer ? new Uint8Array(source) : source,
  );
  return {
    ...result,
    source: transformModule(bytes.toString('utf8'), file),
  };
}
