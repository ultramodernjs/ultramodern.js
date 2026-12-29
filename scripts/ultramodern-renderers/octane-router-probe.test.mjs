import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  diagnoseOctaneTypecheck,
  probeOctaneRouter,
  qualifyOctaneBatch,
} from './octane-router-probe.mjs';

test('batch qualification requires all eight checks, never success after a failed attempt', async () => {
  /** @type {number[]} */
  const checks = [];
  await qualifyOctaneBatch(async iteration => checks.push(iteration));
  assert.deepEqual(checks, [1, 2, 3, 4, 5, 6, 7, 8]);
  /** @type {number[]} */
  const failedChecks = [];
  const failure = new Error('TS2536');
  await assert.rejects(
    qualifyOctaneBatch(async iteration => {
      failedChecks.push(iteration);
      if (iteration === 2) throw failure;
    }),
    error => error === failure,
  );
  assert.deepEqual(failedChecks, [1, 2]);
});

test('successful typechecking does not run a diagnostic retry', t => {
  const probe = t.mock.fn(assert.fail);
  t.after(() => assert.equal(probe.mock.callCount(), 0));
  return diagnoseOctaneTypecheck(
    async () => {},
    // Count even speculative calls whose failures are caught.
    probe,
  );
});

test('a passing diagnostic probe cannot turn failed acceptance green', async () => {
  const original = new Error('TS2536');
  let probes = 0;
  await assert.rejects(
    diagnoseOctaneTypecheck(
      async () => {
        throw original;
      },
      async () => {
        probes++;
      },
    ),
    error => error === original,
  );
  assert.equal(probes, 1);
});

test('probe failure retains both errors instead of replacing the acceptance failure', () => {
  const original = new Error('TS2536');
  const diagnostic = new Error('Cannot load native project');
  return assert.rejects(
    diagnoseOctaneTypecheck(
      async () => {
        throw original;
      },
      async () => {
        throw diagnostic;
      },
    ),
    error =>
      error instanceof AggregateError &&
      error.errors[0] === original &&
      error.errors[1] === diagnostic,
  );
});

test('native discriminator uses fresh read-only APIs, an in-memory import, and retains raw errors', async t => {
  const ownedTempDir = process.env['OWNED_TEMP_DIR'];
  assert(ownedTempDir, 'Run through owned-temp-dir');
  const root = fs.mkdtempSync(path.join(ownedTempDir, 'router-probe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifest = path.join(root, 'package.json');
  fs.writeFileSync(manifest, '{}');
  /** @typedef {import('./octane-router-probe.mjs').ProbeOptions} ProbeOptions */
  /** @typedef {import('./octane-router-probe.mjs').SnapshotOptions} SnapshotOptions */
  /** @type {Array<{options:ProbeOptions,calls:string[],closed?:boolean|undefined,project?:string|undefined}>} */
  const instances = [];
  const serverFS = { useOS: Symbol('OS'), noop: Symbol('noop') };
  const diagnostic = {
    code: 2536,
    text: 'native diagnostic',
    fileName: '/link.d.ts',
  };
  let liveCalls = 0;
  /** @type {import('./octane-router-probe.mjs').ProbeLoad} */
  const load = {
    probeLiveTraversal: async appRoot => {
      assert.equal(appRoot, root);
      liveCalls++;
      return { status: 'fake-live-traversal' };
    },
    probeProjection: async appRoot => {
      assert.equal(appRoot, root);
      return { replay: { status: 'capture-only' } };
    },
    capture: async () => ({
      compiler: { path: '/selected/native', sha256: 'native-hash' },
      packages: {
        '@modern-js/renderer-octane': { manifest: { path: manifest } },
      },
    }),
    serverFS,
    API: class {
      /** @param {ProbeOptions} options */
      constructor(options) {
        this.options = options;
        /** @type {string[]} */
        this.calls = [];
        instances.push(this);
      }
      /** @param {SnapshotOptions} options */
      createSnapshot({ openProjects: [project] }) {
        this.project = project;
        /** @param {string} method */
        const record = method => () => {
          this.calls.push(method);
          return method === 'getSemanticDiagnostics' ? [diagnostic] : [];
        };
        return {
          getConfiguredProject: () => ({
            program: {
              getSourceFileNames: () => ['/router-core/dist/esm/link.d.ts'],
              getConfigFileParsingDiagnostics: record(
                'getConfigFileParsingDiagnostics',
              ),
              getProgramDiagnostics: record('getProgramDiagnostics'),
              getGlobalDiagnostics: record('getGlobalDiagnostics'),
              getSyntacticDiagnostics: record('getSyntacticDiagnostics'),
              getBindDiagnostics: record('getBindDiagnostics'),
              getSemanticDiagnostics: record('getSemanticDiagnostics'),
            },
          }),
        };
      }
      close() {
        this.closed = true;
      }
    },
  };
  const result = await probeOctaneRouter(root, load);
  assert.deepEqual(result.liveTraversal, { status: 'fake-live-traversal' });
  assert.deepEqual(result.projection, { replay: { status: 'capture-only' } });
  assert.equal(
    liveCalls,
    1,
    'capture-only projection must not gate live traversal',
  );
  assert.equal(instances.length, 4);
  assert(
    instances[0] !== undefined &&
      instances[1] !== undefined &&
      instances[2] !== undefined,
  );
  assert.deepEqual(instances[0].calls, ['getSemanticDiagnostics']);
  assert.deepEqual(instances[1].calls, [
    'getConfigFileParsingDiagnostics',
    'getProgramDiagnostics',
    'getGlobalDiagnostics',
    'getSyntacticDiagnostics',
    'getBindDiagnostics',
    'getSemanticDiagnostics',
  ]);
  assert(instances.every(instance => instance.closed));
  for (const { options } of instances) {
    assert.equal(options.tsserverPath, '/selected/native');
    assert.equal(options.fs.writeFile, serverFS.noop);
    assert.equal(options.fs.removeFile, serverFS.noop);
    assert.equal(options.fs.readFile('/ordinary.ts'), serverFS.useOS);
    assert.equal(Object.keys(options.fs).length, 8);
  }
  assert(instances[2].project !== undefined);
  const text = instances[2].options.fs.readFile(instances[2].project);
  assert(typeof text === 'string');
  const config = JSON.parse(text);
  assert.equal(config.extends, path.join(root, 'tsconfig.json'));
  assert.equal(config.compilerOptions.skipLibCheck, false);
  const entry = instances[2].options.fs.readFile(config.files[0]);
  assert(typeof entry === 'string');
  assert.match(entry, /@tanstack\/router-core/);
  assert(!fs.existsSync(config.files[0]));
  assert(!fs.existsSync(instances[2].project));
  assert(
    result.observations.every(item => item.diagnostics?.[0] === diagnostic),
  );
  assert(
    result.observations.every(item => item.routerDeclarationLoaded === true),
  );
  const OriginalAPI = load.API;
  load.API = class extends OriginalAPI {
    /** @override @param {SnapshotOptions} options */
    createSnapshot(options) {
      if (options.openProjects[0] === path.join(root, 'tsconfig.json'))
        return { getConfiguredProject: () => undefined };
      return super.createSnapshot(options);
    }
  };
  const partial = await probeOctaneRouter(root, load);
  assert.equal(partial.observations[0]?.status, 'error');
  assert.equal(partial.observations[2]?.status, 'checked');
  assert(instances.every(instance => instance.closed));
  assert.equal(liveCalls, 2);
  load.probeProjection = async () => {
    throw new Error('frozen projection failed');
  };
  load.probeLiveTraversal = async () => {
    liveCalls++;
    throw new Error('live capture failed');
  };
  const errors = await probeOctaneRouter(root, load);
  assert.equal(liveCalls, 3, 'projection failure still runs live once');
  assert.deepEqual(errors.projection, {
    status: 'error',
    error: { name: 'Error', message: 'frozen projection failed' },
  });
  assert.deepEqual(errors.liveTraversal, {
    status: 'inconclusive',
    error: { name: 'Error', message: 'live capture failed' },
  });
  assert.equal(errors.observations.length, 4);
  assert(instances.every(instance => instance.closed));
});
