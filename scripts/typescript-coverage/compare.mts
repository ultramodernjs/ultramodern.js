import { hash } from 'node:crypto';
import type { Finding } from './compiler.mts';

// A count budget would let a fix in A pay for a new defect in B. Match each
// occurrence to the same diagnostic in the same project on the base revision.
// A content anchor tolerates unrelated lines inserted earlier in a file.
export function fingerprint(
  name: string,
  d: Finding,
  sourceLine: string | undefined,
) {
  return hash(
    'sha256',
    JSON.stringify([
      name,
      d.file,
      sourceLine ?? d.line,
      d.column,
      d.code,
      d.severity,
      d.message,
    ]),
  );
}

export function blocking(d: Finding) {
  return d.severity === 'error' || d.severity === 'warning';
}

// Real Effect failures are never grandfathered, even in otherwise noisy
// projects. Host API/style diagnostics still participate in the comparison.
const correctness = new Set([377001, 377004, 377006, 377030, 377034, 377063]);
export function regressions(
  before: Map<string, number>,
  key: string,
  d: Finding,
) {
  if (!blocking(d)) return false;
  const count = before.get(key) ?? 0;
  if (count > 0) before.set(key, count - 1);
  return count === 0 || correctness.has(d.code);
}

export type Scope = { name: string; files: string[]; blocking: string[] };
export function lostCoverage(
  before: Scope[],
  after: Scope[],
  tracked: Set<string>,
) {
  const candidate = new Map(after.map(row => [row.name, new Set(row.files)]));
  const missing = [];
  for (const { name, files } of before) {
    if (!/^(?:project|strict)\//u.test(name)) continue;
    const present = candidate.get(name);
    for (const file of files) {
      if (tracked.has(file) && !present?.has(file))
        missing.push({ name, file });
    }
  }
  return missing;
}
