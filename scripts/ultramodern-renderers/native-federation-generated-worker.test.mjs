import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { generatedWorkerCoordinates } from '../../tests/ultramodern-renderers/octane-federation-workers/generated.mjs';
import * as packed from './native-federation-packed.mjs';
import * as worker from './native-federation-worker.mjs';
import * as workers from './native-federation-workers.mjs';

test('public generation requires actual profile Start requests instead of injecting seed dependencies', async () => {
  const moduleURL = new URL(
    './native-federation-generated-worker.mjs?dependencies',
    import.meta.url,
  );
  const { generatedWorkerDependencies, verifyGeneratedWorkerNativeRequests } =
    await import(moduleURL.href);
  const packageRequests = Object.fromEntries(
    [
      '@modern-js/ultramodern-app-tools',
      '@modern-js/renderer-octane',
      '@modern-js/renderer-core',
      '@modern-js/i18n-runtime-extensions',
      'octane',
      'i18next',
    ].map(name => [name, '1.0.0']),
  );
  const context = { cohort: { artifacts: [] }, packageRequests };
  const original = { ...packageRequests };
  assert.deepEqual(generatedWorkerDependencies(context), original);
  const pin = 'i18next';
  delete packageRequests[pin];
  assert.equal(
    generatedWorkerDependencies({
      ...context,
      release: {
        packages: [
          {
            sourceName: '@modern-js/i18n-runtime-extensions',
            packageJson: { devDependencies: { i18next: '26.1.3' } },
          },
        ],
      },
    }).i18next,
    '26.1.3',
  );
  assert(original[pin]);
  packageRequests[pin] = original[pin];
  verifyGeneratedWorkerNativeRequests(
    { dependencies: original },
    packageRequests,
  );
  packageRequests['@tanstack/router-core'] =
    'https://github.com/BleedingDev/router/releases/download/ultramodern-router-core-bbbbbbbbbbbb/tanstack-router-core-1.0.0.tgz';
  for (const [name, profile] of Object.entries({
    '@tanstack/start-storage-context': 'storage',
    '@tanstack/start-client-core': 'client',
    '@tanstack/start-server-core': 'server',
  }))
    packageRequests[name] =
      `https://github.com/BleedingDev/router/releases/download/ultramodern-start-${profile}-cccccccccccc/tanstack-${name.slice('@tanstack/'.length)}-1.0.0.tgz`;
  assert.deepEqual(generatedWorkerDependencies(context), original);
  assert.throws(
    () =>
      verifyGeneratedWorkerNativeRequests(
        { dependencies: original },
        packageRequests,
      ),
    /Public generator must emit/u,
  );
  verifyGeneratedWorkerNativeRequests(
    { dependencies: packageRequests },
    packageRequests,
  );
  const mixed = { ...packageRequests, '@tanstack/start-client-core': '1.0.0' };
  assert.throws(
    () =>
      verifyGeneratedWorkerNativeRequests(
        { dependencies: mixed },
        packageRequests,
      ),
    /owning hosted/u,
  );
  delete packageRequests['@tanstack/start-storage-context'];
  assert.throws(
    () => generatedWorkerDependencies(context),
    /Incomplete native Start closure/u,
  );
});

test('generated proof rejects incomplete Start and mismatched native inputs before creating evidence', async t => {
  const { OWNED_TEMP_DIR: owned } = process.env;
  assert(owned);
  const directory = fs.mkdtempSync(
    path.join(owned, 'generated-start-preflight-'),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({ dependencies: { '@octanejs/tanstack-start': '1.0.0' } }),
  );
  const { runPackedNativeFederationGeneratedWorkerProof } = await import(
    new URL(
      './native-federation-generated-worker.mjs?preflight',
      import.meta.url,
    ).href
  );
  await assert.rejects(
    runPackedNativeFederationGeneratedWorkerProof({
      consumerRoot: directory,
      receiptPath: path.join(directory, 'receipt.json'),
      workDir: path.join(directory, 'proof'),
      binding: { control: true },
      nativeInputs: {},
    }),
    /Incomplete native Start closure/u,
  );
  fs.writeFileSync(path.join(directory, 'package.json'), '{}');
  await assert.rejects(
    runPackedNativeFederationGeneratedWorkerProof({
      consumerRoot: directory,
      receiptPath: path.join(directory, 'receipt.json'),
      workDir: path.join(directory, 'proof'),
      binding: { control: true },
      nativeInputs: { octane: { request: 'control:foreign' } },
    }),
    /octane must retain its supplied native archive request/u,
  );
  assert.deepEqual(fs.readdirSync(directory), ['package.json']);
});

test('generated Worker compilation receives its generated sources and installed lockfile revision', async t => {
  const { OWNED_TEMP_DIR: owned } = process.env;
  assert(owned, 'Run this control through owned-temp-dir');
  const directory = fs.mkdtempSync(
    path.join(owned, 'generated-worker-source-'),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const environment = { ...process.env };
  t.after(() => {
    for (const name of [
      'SOURCE_CONTROL_HOST',
      'SOURCE_CONTROL_REMOTE_0',
      'SOURCE_CONTROL_REMOTE_1',
      'VERTICAL_REMOTE_A_WORKER_NAME',
      'VERTICAL_REMOTE_B_WORKER_NAME',
    ]) {
      if (name in environment) process.env[name] = environment[name];
      else delete process.env[name];
    }
  });
  const generatorRoot = path.join(directory, 'generator');
  fs.mkdirSync(generatorRoot);
  fs.writeFileSync(path.join(generatorRoot, 'package.json'), '{}');
  const packageRequests = Object.fromEntries(
    [
      '@modern-js/ultramodern-app-tools',
      '@modern-js/renderer-octane',
      '@modern-js/renderer-core',
      '@modern-js/i18n-runtime-extensions',
      'octane',
      'i18next',
    ].map(name => [name, '1.0.0']),
  );
  const coordinates = [
    generatedWorkerCoordinates.host,
    ...generatedWorkerCoordinates.remotes,
  ];
  const stopped = new Error('captured generated Worker compilation');
  /** @type {{workspaceRoot:string,origins:string[],resultPath:string,services:{host:unknown[],remoteA:unknown[]}} | undefined} */
  let generationInput;
  let typechecked = false;
  let compiled = false;
  const key = Symbol.for('generated-worker-source-control');
  const mocks = {
    packed: {
      ...packed,
      /** @param {{directory:string}} options */
      installPackedNativeFederationDependencies: async ({ directory }) => {
        fs.writeFileSync(
          path.join(directory, 'pnpm-lock.yaml'),
          'lockfileVersion: 9.0\n',
        );
      },
      verifyPackedNativeFederationDependencies: () => {},
      /** @param {string} _command @param {string[]} args */
      runPackedNativeFederationCommand: async (_command, args) => {
        if (args.includes('typecheck')) {
          typechecked = true;
          return;
        }
        assert(args[1]);
        generationInput = JSON.parse(fs.readFileSync(args[1], 'utf8'));
        assert(generationInput);
        const { workspaceRoot, origins, resultPath } = generationInput;
        fs.mkdirSync(path.join(workspaceRoot, 'topology'), { recursive: true });
        execFileSync('git', ['init', '--quiet'], {
          cwd: workspaceRoot,
          env: Object.fromEntries(
            Object.entries(process.env).filter(
              ([name]) => !name.toUpperCase().startsWith('GIT_'),
            ),
          ),
        });
        fs.writeFileSync(
          path.join(workspaceRoot, 'pnpm-workspace.yaml'),
          'minimumReleaseAge: 0\n',
        );
        const applications = coordinates.map(coordinate => ({
          ...coordinate,
          renderer: 'octane',
          buildIdentity: { renderer: 'octane' },
        }));
        for (const app of applications) {
          const appRoot = path.join(workspaceRoot, app.directory);
          fs.mkdirSync(appRoot, { recursive: true });
          fs.writeFileSync(
            path.join(appRoot, 'package.json'),
            JSON.stringify({ dependencies: packageRequests }),
          );
          fs.writeFileSync(
            path.join(appRoot, 'route.tsx'),
            'export default () => <p>generated Worker source</p>;\n',
          );
          const toolsRoot = path.join(
            appRoot,
            'node_modules/@modern-js/ultramodern-app-tools',
          );
          fs.mkdirSync(toolsRoot, { recursive: true });
          assert(coordinates[0] && coordinates[1]);
          const services =
            app.id === coordinates[0].id
              ? generationInput.services.host
              : app.id === coordinates[1].id
                ? generationInput.services.remoteA
                : [];
          fs.writeFileSync(
            path.join(toolsRoot, 'index.js'),
            `exports.presetUltramodernWorkspace = config => ({...config, deploy: {worker: {services: ${JSON.stringify(services)}}}});\n`,
          );
        }
        fs.writeFileSync(
          path.join(workspaceRoot, 'topology/reference-topology.json'),
          JSON.stringify({
            shell: {
              ...applications[0],
              cloudflare: { publicUrlEnv: 'SOURCE_CONTROL_HOST' },
            },
            verticals: applications.slice(1).map((app, index) => ({
              ...app,
              cloudflare: { publicUrlEnv: `SOURCE_CONTROL_REMOTE_${index}` },
            })),
          }),
        );
        fs.writeFileSync(
          resultPath,
          JSON.stringify({
            applications,
            origins,
            operations: applications.map((app, index) => ({
              operation: index !== 0 ? 'vertical' : 'workspace',
              warnings: [],
              createdApps: [app],
            })),
          }),
        );
      },
    },
    workers: {
      ...workers,
      verifyWorkerFederationModule: () => ({ directory: generatorRoot }),
    },
    worker: {
      ...worker,
      // Keep the real source preparation. Stop before expensive compilation.
      /** @param {Parameters<typeof worker.buildCompiledWorkerApplications>[0]} options */
      buildCompiledWorkerApplications: async options => {
        assert(
          typechecked,
          'Source preparation must follow shared typechecking',
        );
        assert(generationInput);
        assert.equal(options.sourceDirectory, generationInput.workspaceRoot);
        assert.match(options.sourceRevision, /^[a-f0-9]{40}$/u);
        /** @param {string[]} args */
        const git = args =>
          execFileSync('git', args, {
            cwd: options.sourceDirectory,
            encoding: 'utf8',
            env: Object.fromEntries(
              Object.entries(process.env).filter(
                ([name]) => !name.toUpperCase().startsWith('GIT_'),
              ),
            ),
          });
        assert.equal(git(['rev-parse', 'HEAD']).trim(), options.sourceRevision);
        assert.equal(git(['status', '--porcelain']), '');
        assert.equal(
          git(['show', 'HEAD:pnpm-lock.yaml']),
          'lockfileVersion: 9.0\n',
        );
        for (const coordinate of coordinates)
          assert.match(
            git(['show', `HEAD:${coordinate.directory}/route.tsx`]),
            /generated Worker source/u,
          );
        // Compilation serves each remote's emitted assets on its baked origin,
        // so no origin may still be leased when compilation starts.
        assert.deepEqual(
          options.applications.map(application => application.origin),
          generationInput.origins,
        );
        for (const { origin } of options.applications) {
          const server = net.createServer();
          await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(Number(new URL(origin).port), '127.0.0.1', () =>
              resolve(undefined),
            );
          });
          await new Promise(resolve => server.close(resolve));
        }
        compiled = true;
        throw stopped;
      },
    },
  };
  const moduleURL = new URL(
    './native-federation-generated-worker.mjs?source-control',
    import.meta.url,
  );
  const dependencies = Object.fromEntries(
    Object.entries(mocks).map(([name, values]) => [
      `./native-federation-${name}.mjs`,
      `data:text/javascript,${encodeURIComponent(
        `const dependency = globalThis[Symbol.for('generated-worker-source-control')].${name};\n${Object.keys(
          values,
        )
          .map(
            name =>
              `export const ${name} = dependency[${JSON.stringify(name)}];`,
          )
          .join('\n')}`,
      )}`,
    ]),
  );
  Object.defineProperty(globalThis, key, { value: mocks, configurable: true });
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const url = dependencies[specifier];
      if (context.parentURL === moduleURL.href && url !== undefined)
        return { url, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  try {
    const { runGeneratedWorkerConsumer } = await import(moduleURL.href);
    await assert.rejects(
      runGeneratedWorkerConsumer(
        {
          workRoot: directory,
          generatorConsumerRoot: generatorRoot,
          browserDependencyRoot: directory,
          packageRequests,
          pnpmExecutable: 'unused-control-pnpm',
          cohort: {
            artifacts: [
              {
                sourceName: '@modern-js/ultramodern-create',
                targetName: '@bleedingdev/create',
                version: '1.0.0',
              },
            ],
          },
          release: {
            release: { version: '1.0.0' },
            packages: [{ targetName: '@bleedingdev/create', version: '1.0.0' }],
          },
        },
        { signal: new AbortController().signal },
      ),
      error => error === stopped,
    );
    assert(compiled);
  } finally {
    hooks.deregister();
    Reflect.deleteProperty(globalThis, key);
  }
});
