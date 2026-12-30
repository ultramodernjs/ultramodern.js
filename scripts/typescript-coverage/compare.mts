import type { Finding } from './compiler.mts';

// How many places in each file report each error code.
export type Count = { file: string; code: number; count: number };
export type Scope = { name: string; authored: boolean; files: string[] };

// Shared files are checked by many programs. One place is one error.
export function countErrors(findings: Iterable<Finding>): Count[] {
  const places = new Map<string, Map<number, Set<string>>>();
  for (const { file, code, line, column } of findings) {
    const codes = places.getOrInsertComputed(file, () => new Map());
    codes
      .getOrInsertComputed(code, () => new Set<string>())
      .add(`${line}:${column}`);
  }
  const counts: Count[] = [];
  for (const [file, codes] of places)
    for (const [code, found] of codes)
      counts.push({ file, code, count: found.size });
  return counts;
}

export function total(counts: Count[], files?: Set<string>) {
  let sum = 0;
  for (const { file, count } of counts)
    if (files?.has(file) !== false) sum += count;
  return sum;
}

// Existing debt may only shrink: a file never gains errors of any code.
export function increases(before: Count[], after: Count[]) {
  const allowed = new Map<string, Map<number, number>>();
  for (const { file, code, count } of before)
    allowed.getOrInsertComputed(file, () => new Map()).set(code, count);
  const added: (Count & { before: number })[] = [];
  for (const row of after) {
    const known = allowed.get(row.file)?.get(row.code) ?? 0;
    if (row.count > known) added.push({ ...row, before: known });
  }
  return added;
}

export function lostCoverage(
  before: Scope[],
  after: Scope[],
  tracked: Set<string>,
) {
  const candidate = new Map(after.map(row => [row.name, new Set(row.files)]));
  const missing = [];
  for (const { name, authored, files } of before) {
    if (!authored) continue;
    const present = candidate.get(name);
    for (const file of files) {
      if (tracked.has(file) && present?.has(file) !== true)
        missing.push({ name, file });
    }
  }
  return missing;
}
