import { Worker } from 'node:worker_threads';

export function sampleMemory() {
  if (process.platform !== 'linux') return;
  const intervalMs = 50;
  const buffer = new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT);
  const stats = new Int32Array(buffer);
  const worker = new Worker(new URL('./memory-worker.mts', import.meta.url), {
    workerData: { buffer, intervalMs },
  });
  worker.unref();
  return {
    get memory() {
      const samples = Atomics.load(stats, 2);
      const peakTreeKiB = Atomics.load(stats, 1);
      if (samples === 0 || peakTreeKiB === 0)
        throw new Error('Missing compiler process-tree measurement');
      return { intervalMs, samples, peakTreeKiB };
    },
    stop() {
      Atomics.store(stats, 0, 1);
      Atomics.notify(stats, 0);
    },
  };
}
