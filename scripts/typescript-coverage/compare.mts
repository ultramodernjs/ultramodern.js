import { hash } from 'node:crypto';
import type { Finding } from './compiler.mts';

// A count budget would let a fix in A pay for a new defect in B. Match each
// occurrence to the same diagnostic in the same project on the base revision.
// A content anchor tolerates unrelated lines inserted earlier in a file.
export function fingerprint(
  name: string,
  d: Finding,
  sourceLine: string | undefined,
  generated = false,
) {
  // Index-signature fixes change process.env.KEY to process.env['KEY'].
  // It is the same environment read, but reading a different key is not.
  const env =
    d.code === 377076
      ? /^process\.env(?:\.(\w+)|\[['"](\w+)['"]\])/u.exec(
          sourceLine?.slice(d.column - 1) ?? '',
        )
      : null;
  const property = env?.[1] ?? env?.[2];
  const line = sourceLine?.trimStart();
  const column = d.column - ((sourceLine?.length ?? 0) - (line?.length ?? 0));
  // Emitted JS has no stable position (or TS type annotations). Match each
  // diagnostic within its exact output file, including the missing property
  // and target shape for TS2741. Never do this for source or declarations.
  const message =
    generated && d.code === 2741
      ? d.message.replace(
          / is missing in type .* but required in type /u,
          ' is required in type ',
        )
      : d.message;
  return hash(
    'sha256',
    JSON.stringify([
      name,
      d.file,
      generated ? null : (property ?? line ?? d.line),
      generated || property !== undefined ? null : column,
      d.code,
      d.severity,
      message,
    ]),
  );
}

export function blocking(d: Finding) {
  return d.severity === 'error' || d.severity === 'warning';
}

// The Node CLI, filesystem and subprocess test harnesses use Node's host API,
// not the Effect runtime. Still publish these migration recommendations, and
// keep the exact policy for package and application code. In-Effect rules,
// strict booleans and floating effects are not host recommendations.
export function nodeGuidance(d: Finding) {
  return (
    d.file.startsWith('scripts/') &&
    (d.code === 377057 || d.code === 377076 || d.code === 377081)
  );
}

// Never grandfather a broken Effect contract on authored code. Emitted JS
// loses the error and requirement type parameters; it must not regress either.
const correctness = new Set([377001, 377004, 377006, 377030, 377034, 377063]);
export function regressions(
  before: Map<string, number> | undefined,
  key: string,
  d: Finding,
  generated = false,
) {
  if (!blocking(d) || nodeGuidance(d)) return false;
  if (!generated && correctness.has(d.code)) return true;
  if (before === undefined) return false;
  const count = before.get(key) ?? 0;
  if (count > 0) before.set(key, count - 1);
  return count === 0;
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
      if (tracked.has(file) && present?.has(file) !== true)
        missing.push({ name, file });
    }
  }
  return missing;
}
