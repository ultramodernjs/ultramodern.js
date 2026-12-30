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
  type Count,
  countErrors,
  debtOwner,
  increases,
  lostCoverage,
  type Scope,
  total,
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
    'Local audit: no comparison revision. Reporting every error without comparing it.\n',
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
const prior: { scopes: Scope[]; errors: Count[] } = { scopes: [], errors: [] };
if (base !== undefined && !reference) {
  const manifest = JSON.parse(
    readFileSync(join(output, '../base/manifest.json'), 'utf8'),
  );
  if (
    manifest.revision !== base ||
    !Array.isArray(manifest.scopes) ||
    manifest.scopes.length === 0 ||
    manifest.errors === undefined
  )
    throw new Error('Missing or incorrect base revision');
  prior.scopes = manifest.scopes;
  prior.errors = manifest.errors;
}
if (reference && base !== revision)
  throw new Error('Expected the exact base revision');
const scopes: Scope[] = [];
const stats: {
  name: string;
  ms: number;
  status: number | null;
  listed: number;
  diagnostics: number;
}[] = [];
const details = join(output, 'diagnostics.jsonl');
const failures = join(output, 'regressions.txt');
mkdirSync(output, { recursive: true });
for (const path of [details, failures]) writeFileSync(path, '');
const findings: Finding[] = [];

function record(
  name: string,
  authored: boolean,
  diagnostics: Finding[],
  files: Set<string>,
  ms: number,
  status: number | null,
) {
  // A configuration error belongs to its project, not to a source file.
  let report = '';
  for (const d of diagnostics) {
    const file = d.line === 0 ? name : d.file;
    findings.push({ ...d, file });
    report += `${JSON.stringify({ name, ...d, file, external: !tracked.has(file) })}\n`;
  }
  appendFileSync(details, report);
  const listed = [...files].filter(f => tracked.has(f));
  stats.push({
    name,
    ms,
    status,
    listed: listed.length,
    diagnostics: diagnostics.length,
  });
  scopes.push({ name, authored, files: listed });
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
      !tasks.sweeps.includes(task),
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
    false,
    octane,
    new Set(inputs.octane),
    Math.round(performance.now() - octaneStart),
    octane.length > 0 ? 2 : 0,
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
  const lost = lostCoverage(prior.scopes, scopes, tracked);
  const errors = countErrors(findings);
  const added =
    base === undefined || reference ? [] : increases(prior.errors, errors);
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
    errors: total(errors),
    trackedErrors: total(errors, tracked),
    regressions: added.length,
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
    manifest: { revision, scopes, errors },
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
  for (const row of added) {
    process.stderr.write(
      `${row.file}: TS${row.code} went from ${row.before} to ${row.count}\n`,
    );
    const places = new Set<string>();
    for (const d of findings) {
      const place = `${d.file}:${d.line}:${d.column}`;
      if (
        debtOwner(d.file) !== row.file ||
        d.code !== row.code ||
        places.has(place)
      )
        continue;
      places.add(place);
      const text = `${place} ${d.message}\n`;
      appendFileSync(failures, text);
      process.stderr.write(`  ${text}`);
    }
  }
  if (added.length > 0 || missed.length > 0 || lost.length > 0)
    process.exitCode = 1;
} finally {
  sampling?.stop();
  rmSync(cache, { recursive: true, force: true });
}
