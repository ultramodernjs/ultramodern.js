import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { expandPatterns } from './check-api-compat/patterns.mjs';
import {
  generatedDirectory,
  readWorkspace,
} from './check-api-compat/workspace.mjs';

const exec = promisify(execFile);
const usage =
  'Usage: node scripts/check-package-exports.mjs [--filter <package>] [package ...]';

// These root modules invoke main() on import, unlike packages which merely
// expose a separate bin alongside an ordinary library entry.
const executableRoots = new Set([
  '@modern-js/create',
  '@modern-js/ultramodern-create',
]);

// Octane's application adapter compiles @octanejs/tanstack-router sources
// (including .tsrx). These are bundle inputs, not the Node plugin or CLI.
const octaneBindings = new Set([
  './server',
  './router',
  './router-client',
  './router-server',
  './i18n',
  './entry-client',
  './entry-server',
  './router-external-snapshot',
]);

function nodeEntry(value, condition, explicit = false) {
  if (value == null) return value;
  if (typeof value === 'string') {
    const load =
      !value.startsWith('./dist/esm/') &&
      (explicit ||
        value.endsWith('.cjs') ||
        value.startsWith('./dist/esm-node/') ||
        value.startsWith('./dist/cjs/') ||
        value.startsWith('./dist/compiled/'));
    return { target: value, load };
  }
  if (Array.isArray(value)) {
    for (const branch of value) {
      const entry = nodeEntry(branch, condition, explicit);
      if (entry != null) return entry;
    }
    return;
  }
  // Prefer declared modes so Node's actual key order exposes shadowed entries.
  for (const [key, branch] of Object.entries(value)) {
    if (key !== 'node' && key !== condition) continue;
    const entry = nodeEntry(branch, condition, true);
    if (entry !== undefined) return entry;
  }
  return nodeEntry(value.default, condition, explicit);
}

function inspectPackage({ directory, manifest }, errors) {
  const entries = [];
  const bins = new Set(
    (typeof manifest.bin === 'string'
      ? [manifest.bin]
      : Object.values(manifest.bin ?? {})
    ).map(file => resolve(directory, file)),
  );
  const paths = new Map();
  function checkFiles(subpath, value, conditions, requireDotSlash = true) {
    if (typeof value === 'string') {
      const target = resolve(directory, value);
      try {
        if (requireDotSlash && !value.startsWith('./')) {
          throw new Error('export target must start with "./"');
        }
        if (!statSync(target).isFile()) throw new Error('not a file');
        paths.set(value, realpathSync(target));
      } catch (error) {
        errors.push(
          `${manifest.name} ${subpath} [${conditions.join('.') || 'file'}] ${value}: ${error.message}`,
        );
      }
    } else if (Array.isArray(value)) {
      for (const branch of value) {
        checkFiles(subpath, branch, conditions, requireDotSlash);
      }
    } else if (value) {
      for (const [key, branch] of Object.entries(value)) {
        checkFiles(subpath, branch, [...conditions, key], requireDotSlash);
      }
    }
  }

  const exports = manifest.exports;
  const subpaths = Object.keys(exports).some(key => key.startsWith('.'))
    ? exports
    : { '.': exports };
  for (const [subpath, value] of Object.entries(
    expandPatterns(subpaths, directory),
  )) {
    checkFiles(subpath, value, []);
    const spec = manifest.name + subpath.slice(1);
    // Resolve every conditional target. Execute Node entries only: web ESM
    // (including Flight) needs Rspack to split `use client` references. The
    // rsc-ssr-routes and rsc-csr-routes suites execute those built graphs.
    const branches = [['', value]];
    for (const key of ['browser', 'react-server']) {
      if (value?.[key] != null) branches.push([key, value[key]]);
    }
    for (const [environment, branch] of branches) {
      for (const [mode, condition] of [
        ['esm', 'import'],
        ['cjs', 'require'],
      ]) {
        const entry = nodeEntry(branch, condition);
        if (!entry) continue;
        const target = resolve(directory, entry.target);
        const cli =
          bins.has(target) ||
          (subpath === '.' && executableRoots.has(manifest.name));
        const adapter =
          manifest.name === '@modern-js/renderer-octane' &&
          !value.node &&
          octaneBindings.has(subpath);
        const execute =
          entry.load && !cli && !adapter && environment !== 'browser';
        let job = entries.find(
          item => item.mode === mode && item.environment === environment,
        );
        if (!job) {
          job = { directory, mode, environment, specs: [] };
          entries.push(job);
        }
        job.specs.push([spec, paths.get(entry.target) ?? target, execute]);
      }
    }
  }
  if (manifest.main) checkFiles('.', manifest.main, ['main'], false);
  return entries;
}

const completion = '::exports-loaded::';
async function load({ directory, mode, environment }, specs) {
  const esm = mode === 'esm';
  const source = `
    ${esm ? "import { fileURLToPath } from 'node:url';" : ''}
    for (const [spec, expected, execute] of JSON.parse(process.argv[1])) {
      const actual = ${esm ? 'fileURLToPath(import.meta.resolve(spec))' : 'require.resolve(spec)'};
      if (actual !== expected) throw new Error(spec + ': expected ' + expected + ', but Node resolved ' + actual);
      if (execute) ${esm ? 'await import(spec)' : 'require(spec)'};
    }
    console.log('\\n${completion}');`;
  const { stdout } = await exec(
    process.execPath,
    [
      ...(environment ? [`--conditions=${environment}`] : []),
      `--input-type=${esm ? 'module' : 'commonjs'}`,
      '-e',
      source,
      '--',
      JSON.stringify(specs),
    ],
    {
      cwd: directory,
      // Probe stock Node conditions, not the caller's custom loaders or --conditions.
      env: { ...process.env, NODE_OPTIONS: '' },
      timeout: 30_000,
      killSignal: 'SIGKILL',
    },
  );
  if (!stdout.split('\n').includes(completion))
    throw new Error('Node exited before loading all exports');
}

function diagnostic({ mode, environment }, specs, error) {
  const label = environment ? `${mode}:${environment}` : mode;
  const cause = error.killed
    ? 'Node timed out after 30s'
    : error.stderr?.trim() || error.message;
  return `${specs.map(([name]) => name).join(', ')} [${label}]: ${cause}`;
}

async function checkBatch(job) {
  try {
    await load(job, job.specs);
    return [];
  } catch (batchError) {
    if (job.specs.length === 1) return [diagnostic(job, job.specs, batchError)];
    const errors = [];
    for (const spec of job.specs) {
      try {
        await load(job, [spec]);
      } catch (error) {
        errors.push(diagnostic(job, [spec], error));
      }
    }
    // Don't hide a failure that only reproduces when entries are loaded together.
    return errors.length ? errors : [diagnostic(job, job.specs, batchError)];
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      filter: { type: 'string', multiple: true },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return console.log(usage);
  const names = new Set([...positionals, ...(values.filter ?? [])]);
  const packages = (
    await readWorkspace(resolve(import.meta.dirname, '..'))
  ).filter(
    ({ path, manifest }) =>
      path.startsWith('packages/') &&
      !generatedDirectory.test(path) &&
      !manifest.private &&
      manifest.exports &&
      (!names.size || names.has(manifest.name)),
  );
  for (const name of names) {
    if (!packages.some(({ manifest }) => manifest.name === name))
      throw new Error(`No publishable package with exports named ${name}`);
  }
  if (!packages.length)
    throw new Error('No publishable packages with exports found');

  const errors = [];
  const jobs = packages.flatMap(pkg => inspectPackage(pkg, errors));
  const queue = jobs.values();
  await Promise.all(
    Array.from(
      { length: Math.min(jobs.length, availableParallelism(), 8) },
      async () => {
        for (const job of queue) errors.push(...(await checkBatch(job)));
      },
    ),
  );
  for (const error of errors) console.error(error);
  const count = mode =>
    jobs
      .filter(job => job.mode === mode)
      .reduce(
        (sum, job) => sum + job.specs.filter(([, , execute]) => execute).length,
        0,
      );
  const resolved = jobs.reduce((sum, job) => sum + job.specs.length, 0);
  console.log(
    `Checked ${packages.length} package${packages.length === 1 ? '' : 's'} (${resolved} resolution probes; ${count('esm')} ESM, ${count('cjs')} CJS load probes).`,
  );
  if (errors.length) {
    console.error(
      'Check the declared exports and build outputs. For CommonJS-only dependencies, prefer a working CommonJS entry over deep imports of upstream build files.',
    );
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
