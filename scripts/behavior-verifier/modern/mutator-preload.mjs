import { appendFileSync } from 'node:fs';
import Module from 'node:module';
import { recordHitKey } from '../core/mutation-runtime.mjs';
import { transformModule } from './mutator-loader.mjs';

/** @param {string} markerFile */
function installHitRecorder(markerFile) {
  let pending = 0;
  let first = true;
  let exiting = false;
  function flush() {
    if (pending !== 0) appendFileSync(markerFile, `${pending}\n`);
    pending = 0;
  }
  function recordHit() {
    pending++;
    if (first || exiting || pending === 256) flush();
    first = false;
  }
  Object.assign(globalThis, { [Symbol.for(recordHitKey)]: recordHit });
  process.once('exit', () => {
    exiting = true;
    flush();
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    function onSignal() {
      flush();
      // Preserve application signal handlers, or the default termination.
      if (process.listenerCount(signal) === 1) {
        process.off(signal, onSignal);
        process.kill(process.pid, signal);
      }
    }
    process.on(signal, onSignal);
  }
}

const { LAYER3_MUTATION_SPEC } = process.env;
/** @type {import('./mutator-loader.mjs').MutationSpec | null} */
const spec = JSON.parse(LAYER3_MUTATION_SPEC ?? 'null');
if (spec !== null) {
  if (
    spec.targetRuntime !== 'browser' &&
    spec.markerFile !== undefined &&
    spec.markerFile !== ''
  )
    installHitRecorder(spec.markerFile);
  if (
    !('_compile' in Module.prototype) ||
    typeof Module.prototype._compile !== 'function'
  )
    throw new Error('Node CommonJS compiler unavailable');
  const compile = Module.prototype._compile;
  /**
   * @this {Module}
   * @param {string} source
   * @param {string} filename
   * @param {...unknown} args
   * @returns {unknown}
   */
  Module.prototype._compile = function (source, filename, ...args) {
    return compile.call(
      this,
      transformModule(source, filename),
      filename,
      ...args,
    );
  };
  Module.register('./mutator-loader.mjs', import.meta.url);
}
