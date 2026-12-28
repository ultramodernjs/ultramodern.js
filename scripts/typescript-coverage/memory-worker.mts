import { readFileSync } from 'node:fs';
import { workerData } from 'node:worker_threads';

// Sum simultaneously resident pages, not the sum of unrelated lifetime peaks.
// The compiler is a separate process, so Node's own maxRSS is insufficient.
function treeKiB(pid: number): number {
  const proc = `/proc/${pid}`;
  try {
    const status = readFileSync(`${proc}/status`, 'utf8');
    let total = Number(/^VmRSS:\s+(\d+)/mu.exec(status)?.[1] ?? 0);
    const children = readFileSync(`${proc}/task/${pid}/children`, 'utf8');
    for (const child of children.match(/\d+/gu) ?? [])
      total += treeKiB(Number(child));
    return total;
  } catch (error) {
    // A child may exit between reading the process list and its own status.
    if (
      pid !== process.pid &&
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ESRCH')
    )
      return 0;
    throw error;
  }
}

// Sampling must continue while the main thread performs synchronous compiler
// calls (including Octane projection) or parses a large diagnostic stream.
const {
  buffer,
  intervalMs,
}: { buffer: SharedArrayBuffer; intervalMs: number } = workerData;
const stats = new Int32Array(buffer);
while (Atomics.load(stats, 0) === 0) {
  const resident = treeKiB(process.pid);
  if (resident > Atomics.load(stats, 1)) Atomics.store(stats, 1, resident);
  Atomics.add(stats, 2, 1);
  Atomics.wait(stats, 0, 0, intervalMs);
}
