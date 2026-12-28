import { readFileSync } from 'node:fs';
import { setInterval } from 'node:timers';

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

export function sampleMemory() {
  if (process.platform !== 'linux') return;
  const memory = { intervalMs: 50, samples: 0, peakTreeKiB: 0 };
  function sample() {
    memory.peakTreeKiB = Math.max(memory.peakTreeKiB, treeKiB(process.pid));
    memory.samples++;
  }
  sample();
  const timer = setInterval(sample, memory.intervalMs).unref();
  return {
    memory,
    stop: () => timer[Symbol.dispose](),
  };
}
