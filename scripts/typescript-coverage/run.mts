import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  blocking,
  fingerprint,
  lostCoverage,
  regressions,
  type Scope,
} from './compare.mts';
import { compile, type Finding, proveSources } from './compiler.mts';
import { checkOctane } from './octane.mts';
import { inventory, plan } from './projects.mts';

const reference = process.argv[2] === '--reference';
const base = process.env['TYPECHECK_BASE'];
const output = resolve(
  process.env['TYPECHECK_EVIDENCE'] ?? '.modern/typescript-coverage',
  reference ? 'base' : 'head',
);
const git = (...args: string[]) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  }).trim();
const revision = git('rev-parse', 'HEAD');
const tracked = new Set(
  git('ls-files', '-z', '--cached').split('\0').filter(Boolean),
);
const inputs = inventory([...tracked]);
const compiler = createRequire(resolve('package.json'))(
  './scripts/tsrs-dts/compiler.cjs',
);
const tasks = plan(inputs, compiler.executable);
const todo = [...tasks.projects, ...tasks.strict, ...tasks.sweeps];
const prior: Scope[] = [];
if (base && !reference) {
  const manifest = JSON.parse(
    readFileSync(join(output, '../base/manifest.json'), 'utf8'),
  );
  if (manifest.revision !== base || !manifest.scopes?.length)
    throw new Error('Missing or incorrect base revision');
  prior.push(...manifest.scopes);
}
if (reference && (!base || base !== revision))
  throw new Error('Expected the exact base revision');
if (process.env['CI'] && !base)
  throw new Error('CI requires the protected comparison revision');
const debt = new Map<string, number>();
for (const scope of prior) {
  for (const id of scope.blocking) debt.set(id, (debt.get(id) ?? 0) + 1);
}
const scopes: Scope[] = [];
const totals = {
  errors: 0,
  warnings: 0,
  advisory: 0,
  external: 0,
  regressions: 0,
};
const lines = new Map<string, string[]>();
const locations = new Set<string>();
const regressionLocations = new Set<string>();
const stats: {
  name: string;
  ms: number;
  status: number | null;
  listed: number;
  diagnostics: number;
}[] = [];
const details = join(output, 'diagnostics.jsonl');
const failures = join(output, 'regressions.jsonl');
mkdirSync(output, { recursive: true });
for (const path of [details, failures]) writeFileSync(path, '');

function record(
  name: string,
  diagnostics: Finding[],
  files: Set<string>,
  ms: number,
  status: number | null,
) {
  const scope: Scope = {
    name,
    files: [...files].filter(f => tracked.has(f)),
    blocking: [],
  };
  const data = [];
  const fresh = [];
  for (const d of diagnostics) {
    const owned = tracked.has(d.file);
    const external = !owned && !d.file.startsWith('<') && d.file !== name;
    const finding = JSON.stringify({ name, ...d, external });
    data.push(finding);
    if (!blocking(d)) {
      totals.advisory++;
      continue;
    }
    if (external) totals.external++;
    if (d.severity === 'error') totals.errors++;
    else totals.warnings++;
    const location = `${d.file}:${d.line}:${d.column}:TS${d.code}`;
    if (owned) locations.add(location);
    if (owned && !lines.has(d.file))
      lines.set(
        d.file,
        readFileSync(d.file, 'utf8').split(/\r\n?|\n|\u2028|\u2029/u),
      );
    const key = fingerprint(name, d, lines.get(d.file)?.[d.line - 1]);
    scope.blocking.push(key);
    if (!reference && regressions(debt, key, d)) {
      fresh.push(finding);
      if (owned) regressionLocations.add(location);
      if (++totals.regressions <= 25)
        process.stderr.write(
          `${name} ${location} ${d.message.slice(0, 200)}\n`,
        );
    }
  }
  if (data.length) appendFileSync(details, `${data.join('\n')}\n`);
  if (fresh.length) appendFileSync(failures, `${fresh.join('\n')}\n`);
  stats.push({
    name,
    ms,
    status,
    listed: scope.files.length,
    diagnostics: diagnostics.length,
  });
  scopes.push(scope);
}

const started = performance.now();
const cache = mkdtempSync(join(tmpdir(), 'typecheck-'));
try {
  const jobs = process.env['CI'] ? 2 : 1;
  let next = 0;
  async function worker() {
    while (next < todo.length) {
      const index = next++;
      const task = todo[index]!;
      const result = await compile(task, compiler.executable, cache, index);
      record(
        result.name,
        result.diagnostics,
        result.files,
        result.ms,
        result.status,
      );
      if (scopes.length % 50 === 0)
        process.stdout.write(
          `Checked ${scopes.length}/${todo.length} contexts\n`,
        );
    }
  }
  const results = await Promise.allSettled(
    Array.from({ length: jobs }, worker),
  );
  for (const result of results)
    if (result.status === 'rejected') throw result.reason;
  if (scopes.length !== todo.length) throw new Error('Incomplete compiler run');
  const octaneStart = performance.now();
  const octane = await checkOctane(inputs.octane);
  record(
    'octane',
    octane,
    new Set(inputs.octane),
    Math.round(performance.now() - octaneStart),
    octane.some(blocking) ? 2 : 0,
  );
  const checkMs = Math.round(performance.now() - started);
  const proofs = reference
    ? []
    : await proveSources(
        inputs.sources,
        tasks.sweeps[0]!,
        compiler.executable,
        cache,
      );
  const missed = proofs.filter(p => !p.type || p.effect === false);
  const lost = lostCoverage(prior, scopes, tracked);
  const summary = {
    revision,
    compiler: {
      tsrs: compiler.tsrsVersion,
      effectTsgo: compiler.effectVersion,
      typescript: compiler.typescriptVersion,
    },
    projects: tasks.projects.length,
    strict: tasks.strict.length,
    sweeps: tasks.sweeps.length,
    sources: inputs.sources.length,
    semantic: proofs.filter(p => p.type).length,
    effectSources: proofs.filter(p => p.effect !== null).length,
    effect: proofs.filter(p => p.effect).length,
    octane: inputs.octane.length,
    ...totals,
    trackedBlockingLocations: locations.size,
    trackedRegressionLocations: regressionLocations.size,
    missing: missed.length,
    lost: lost.length,
    checkMs,
    totalMs: Math.round(performance.now() - started),
  };
  for (const [file, data] of Object.entries({
    summary,
    stats,
    proofs,
    lost,
    manifest: { revision, scopes },
  })) {
    writeFileSync(join(output, `${file}.json`), `${JSON.stringify(data)}\n`);
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (missed.length)
    process.stderr.write(
      `Missing semantic proofs: ${JSON.stringify(missed.slice(0, 20))}\n`,
    );
  if (lost.length)
    process.stderr.write(
      `Lost project inputs: ${JSON.stringify(lost.slice(0, 20))}\n`,
    );
  if (totals.regressions || missed.length || lost.length) process.exitCode = 1;
} finally {
  rmSync(cache, { recursive: true, force: true });
}
