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
  nodeGuidance,
  regressions,
  type Scope,
} from './compare.mts';
import {
  compile,
  type Finding,
  proveSources,
  withEffectProbe,
} from './compiler.mts';
import { sampleMemory } from './memory.mts';
import { checkOctane } from './octane.mts';
import { inventory, plan } from './projects.mts';

const reference = process.argv[2] === '--reference';
const { TYPECHECK_BASE: base, TYPECHECK_EVIDENCE: directory, CI } = process.env;
if (CI !== undefined && base === undefined)
  throw new Error('CI requires the protected comparison revision');
if (base === undefined)
  process.stderr.write(
    'Local audit: no comparison revision. Reporting every diagnostic and enforcing Effect contracts and coverage only.\n',
  );
const output = resolve(
  directory ?? '.modern/typescript-coverage',
  reference ? 'base' : 'head',
);
const git = (...args: string[]) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
const revision = git('rev-parse', 'HEAD').trim();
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
if (base !== undefined && !reference) {
  const manifest = JSON.parse(
    readFileSync(join(output, '../base/manifest.json'), 'utf8'),
  );
  if (
    manifest.revision !== base ||
    !Array.isArray(manifest.scopes) ||
    manifest.scopes.length === 0
  )
    throw new Error('Missing or incorrect base revision');
  prior.push(...manifest.scopes);
}
if (reference && base !== revision)
  throw new Error('Expected the exact base revision');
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
  supplemental: 0,
  hostRecommendations: 0,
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
    const generated = external && /\/dist(?:-\d+)?\/.*\.[cm]?js$/u.test(d.file);
    const host = owned && nodeGuidance(d);
    const finding = JSON.stringify({
      name,
      ...d,
      external,
      ...(host ? { host: true } : {}),
    });
    data.push(finding);
    if (!blocking(d)) {
      totals.advisory++;
      continue;
    }
    if (external) totals.external++;
    if (d.supplemental === true) totals.supplemental++;
    if (host) totals.hostRecommendations++;
    if (d.severity === 'error') totals.errors++;
    else totals.warnings++;
    const location = `${d.file}:${d.line}:${d.column}:TS${d.code}`;
    if (owned) locations.add(location);
    if (owned && !lines.has(d.file))
      lines.set(
        d.file,
        readFileSync(d.file, 'utf8').split(/\r\n?|\n|\u2028|\u2029/u),
      );
    const key = fingerprint(
      name,
      d,
      lines.get(d.file)?.[d.line - 1],
      generated,
    );
    scope.blocking.push(key);
    if (
      !reference &&
      regressions(base === undefined ? undefined : debt, key, d, generated)
    ) {
      fresh.push(finding);
      if (owned) regressionLocations.add(location);
      if (++totals.regressions <= 25)
        process.stderr.write(
          `${name} ${location} ${d.message.slice(0, 200)}\n`,
        );
    }
  }
  if (data.length > 0) appendFileSync(details, `${data.join('\n')}\n`);
  if (fresh.length > 0) appendFileSync(failures, `${fresh.join('\n')}\n`);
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
const sampling = sampleMemory();
async function forEachContext<T>(
  items: T[],
  execute: (item: T, index: number) => Promise<void>,
) {
  let next = 0;
  const results = await Promise.allSettled(
    Array.from({ length: CI === undefined ? 1 : 2 }, async () => {
      while (next < items.length) {
        const index = next++;
        await execute(items[index]!, index);
      }
    }),
  );
  for (const result of results)
    if (result.status === 'rejected') throw result.reason;
}

try {
  await forEachContext(todo, async (task, index) => {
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
  });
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
  const checkMemory = sampling === undefined ? null : { ...sampling.memory };
  const proofs: Awaited<ReturnType<typeof proveSources>> = [];
  if (!reference) {
    await withEffectProbe(helper =>
      forEachContext(tasks.sweeps, async (task, index) => {
        proofs.push(
          ...(await proveSources(
            task,
            compiler.executable,
            cache,
            index,
            helper,
          )),
        );
      }),
    );
    const proved = new Set(proofs.map(p => p.source));
    if (
      proofs.length !== inputs.sources.length ||
      inputs.sources.some(f => !proved.has(f))
    )
      throw new Error('Incomplete source proof inventory');
  }
  const missed = proofs.filter(p => !p.type || p.effect === false);
  const lost = lostCoverage(prior, scopes, tracked);
  const summary = {
    revision,
    comparison: reference ? 'reference' : (base ?? 'local audit only'),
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
    octaneEffect: inputs.octane.length,
    ...totals,
    trackedBlockingLocations: locations.size,
    trackedRegressionLocations: regressionLocations.size,
    missing: missed.length,
    lost: lost.length,
    checkMs,
    checkMemory,
    totalMemory: sampling?.memory ?? null,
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
  if (missed.length > 0)
    process.stderr.write(
      `Missing semantic proofs: ${JSON.stringify(missed.slice(0, 20))}\n`,
    );
  if (lost.length > 0)
    process.stderr.write(
      `Lost project inputs: ${JSON.stringify(lost.slice(0, 20))}\n`,
    );
  if (totals.regressions > 0 || missed.length > 0 || lost.length > 0)
    process.exitCode = 1;
} finally {
  sampling?.stop();
  rmSync(cache, { recursive: true, force: true });
}
