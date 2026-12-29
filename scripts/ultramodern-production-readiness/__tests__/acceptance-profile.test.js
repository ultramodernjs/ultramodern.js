const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { registerHooks } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { fileURLToPath, pathToFileURL } = require('node:url');
const {
  createOperationalAcceptanceReceiptFixture,
} = require('./support/operational-acceptance-fixture');

const proofRoot = path.resolve(__dirname, '../published-create-proof');
const profileUrl = pathToFileURL(
  path.join(proofRoot, 'acceptance-profile.mjs'),
).href;
/** @param {string} relative */
const moduleUrl = relative =>
  pathToFileURL(path.resolve(proofRoot, relative)).href;

// Replace expensive process/artifact boundaries, not the acceptance runner or
// receipt/runtime contracts. No install, build, registry, Git or browser runs.
const deployedApps = [
  { id: 'shell-super-app', path: 'apps/shell' },
  { id: 'inventory', path: 'verticals/inventory' },
];
const replacements = new Map([
  [
    moduleUrl('./registry-cohort.mjs'),
    `export async function verifyRegistryCohort() { return { packageCount: 1 }; }`,
  ],
  [
    moduleUrl('./dependency-closure-audit.mjs'),
    `
    export * from ${JSON.stringify(moduleUrl('./dependency-closure-audit.mjs'))};
    import fs from 'node:fs';
    export const parseYamlFile = file => JSON.parse(fs.readFileSync(file, 'utf8'));
    export const verifyStrictInstallInputs = () => ({ verified: true });
  `,
  ],
  [
    moduleUrl('./package-cohort.mjs'),
    `
    export * from ${JSON.stringify(moduleUrl('./package-cohort.mjs'))};
    export const assertGeneratedCohort = () => ({ packageCount: 1 });
  `,
  ],
  [
    moduleUrl('../browser-smoke/contract.mjs'),
    `export const readSmokeContract = () => ({ contract: { apps: ${JSON.stringify(deployedApps)} } });`,
  ],
  [
    moduleUrl('../browser-smoke/targets.mjs'),
    `export const createSmokeTargets = () => ({ targets: [] });`,
  ],
  [
    moduleUrl('./acceptance-assertions.mjs'),
    `
    export { captureNodeDeployment } from ${JSON.stringify(moduleUrl('./acceptance-assertions.mjs'))};
    export const readWorkspaceAcceptanceArtifacts = () => ({});
    export const assertWorkspaceCheckContract = () => ({ checked: true });
    export const assertTopologyAcceptance = () => ({ checked: true });
    export const assertModuleFederationAcceptance = () => ({ checked: true });
    export const assertApiAcceptance = () => ({ checked: true });
    export const assertBackendAcceptance = () => ({ checked: true });
  `,
  ],
  [
    moduleUrl('../operational-independence.mjs'),
    `
    export { captureDiagnosticLog } from ${JSON.stringify(moduleUrl('../operational-independence.mjs'))};
    import fs from 'node:fs';
    export const captureOperationalBaseline = ({ target }) => ({ target });
    export const proveOperationalTarget = () => { throw new Error('Use test process boundary'); };
    export function assembleOperationalEvidence({ out }) {
      const evidence = globalThis.acceptanceOperationalEvidence;
      fs.writeFileSync(out, JSON.stringify(evidence));
      return evidence;
    }
  `,
  ],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    const replacement =
      context.parentURL === profileUrl && replacements.get(resolved.url);
    return typeof replacement === 'string'
      ? {
          url: `data:text/javascript,${encodeURIComponent(replacement)}`,
          shortCircuit: true,
        }
      : resolved;
  },
});

/** @param {string} root @param {string} mode */
async function fixture(root, mode) {
  const receiptApi = await import(
    '../published-create-proof/acceptance-receipt.mjs'
  );
  const { readableErpVerticalNames } = await import(
    '../published-create-proof/constants.mjs'
  );
  const { canonicalJson, sha256 } = await import(
    '../published-create-proof/dependency-closure-audit.mjs'
  );
  const version = '3.11.3-ultramodern.10';
  const name = '@bleedingdev/modern-js-ultramodern-create';
  const {
    createReleaseCohortProjection,
    releaseManifestFile,
    releaseManifestSchema,
    releaseManifestSchemaVersion,
  } = await import(
    '../../ultramodern-publish/lib/prepare-bleedingdev-packages/release-artifacts.mjs'
  );
  const createPackage = {
    artifactPath: path.join(root, 'create.tgz'),
    tarballPath: 'create.tgz',
    size: 7,
    unpackedSize: 7,
    fileCount: 1,
    sha256: 'a'.repeat(64),
    shasum: 'a'.repeat(40),
    fileListSha256: 'b'.repeat(64),
    packageJsonSha256: 'c'.repeat(64),
    sourceName: '@modern-js/ultramodern-create',
    targetName: name,
    version,
    integrity: 'sha512-Zml4dHVyZQ==',
    packageJson: {
      name,
      version,
      ultramodern: { frameworkVersion: version },
      dependencies: { '@module-federation/runtime': '2.8.0' },
    },
  };
  const aliases = { [createPackage.sourceName]: name };
  const source = {
    commit: 'c'.repeat(40),
    repository: 'BleedingDev/ultramodern.js',
  };
  const projection = createReleaseCohortProjection({
    aliases,
    packages: [createPackage],
    source,
    tag: 'latest',
    version,
  });
  /** @satisfies {ReturnType<typeof import('../../ultramodern-publish/lib/source-create-proof/release-manifest.mjs').readReleaseManifest>} */
  const release = {
    schema: releaseManifestSchema,
    schemaVersion: releaseManifestSchemaVersion,
    manifestPath: path.join(root, releaseManifestFile),
    artifactRoot: root,
    sidecars: null,
    cohortProjection: {
      value: projection,
      sha256: sha256(canonicalJson(projection)),
    },
    packageChecks: {
      create: {
        exactSpecifier: `${name}@${version}`,
        frameworkVersion: version,
        publicSubpaths: [
          '.',
          './ultramodern-workspace',
          './ultramodern-workspace/codesmith',
        ],
        runtimeDependencyChecks: [
          { dependencyName: '@module-federation/runtime', specifier: '2.8.0' },
        ],
      },
      packages: [
        {
          sourceName: createPackage.sourceName,
          targetName: name,
          version,
          internalDependencyChecks: [],
        },
      ],
    },
    aliases,
    createPackage,
    packages: [createPackage],
    publishOrder: [name],
    dependencyGraph: { [name]: [] },
    targetScope: 'bleedingdev',
    manifestSha256: 'a'.repeat(64),
    cohortDigest: 'b'.repeat(64),
    release: { version, tag: 'latest' },
    source,
    tools: { node: process.version, npm: '11.0.0', pnpm: '12.11.2' },
  };
  const seed = receiptApi.createAcceptanceReceipt({
    release,
    mode,
    profile: { id: 'erp-10', verticalCount: 10 },
    createPackage: {
      packageName: name,
      version,
      exactSpecifier: `${name}@${version}`,
    },
    runtime: {
      ...release.tools,
      arch: process.arch,
      platform: process.platform,
      playwright: 'playwright',
      registry: { name: 'verdaccio', version: null, integrity: null },
      yaml: { name: 'yaml', version: null, integrity: null },
    },
    registry: {
      cohortPackages: 'registry-only-exact-name-and-version',
      externalDependencies:
        mode === 'source' ? 'explicit-npmjs-direct' : 'selected-registry',
      resolution: 'package-manager-registry',
      url: 'https://registry.npmjs.org/',
      sourceCandidateTrustPolicyExclude: [],
    },
    runIdentity: 'test:runtime-acceptance',
  });
  const { evidenceSource } = await createOperationalAcceptanceReceiptFixture({
    receipt: seed,
    receiptApi,
    evidencePath: path.join(root, 'seed.operational.json'),
  });
  assert.ok(evidenceSource);
  Object.assign(globalThis, {
    acceptanceOperationalEvidence: JSON.parse(evidenceSource),
  });
  const closureIdentities = [
    {
      name: '@babel/core',
      version: mode === 'published' ? '8.1.3' : '8.1.2',
      integrity: `sha512-${Buffer.from(mode).toString('base64')}`,
    },
  ];
  const closureSha256 = sha256(canonicalJson(closureIdentities));
  return {
    release,
    receiptApi,
    verticals: readableErpVerticalNames,
    audit: {
      closureIdentities,
      digests: {
        closureSha256,
        lockSha256: 'e'.repeat(64),
        registryMetadataSha256: 'f'.repeat(64),
        releaseManifestSha256: release.manifestSha256,
      },
    },
  };
}

for (const [mode, diagnostic] of Object.entries({
  source: false,
  published: true,
})) {
  test(`${mode}${diagnostic ? ' diagnostic' : ''} executes full consumer checks and records both runtime platforms`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `erp-${mode}-runner-`));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    const previousDiagnostics = process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'];
    if (diagnostic) {
      process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'] = path.join(
        root,
        'diagnostics',
      );
      fs.mkdirSync(path.join(root, 'diagnostics/C0-node'), {
        recursive: true,
      });
    } else delete process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'];
    t.after(() => {
      if (previousDiagnostics === undefined)
        delete process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'];
      else process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'] = previousDiagnostics;
    });
    const previousBrowserPath = process.env['PLAYWRIGHT_BROWSERS_PATH'];
    process.env['PLAYWRIGHT_BROWSERS_PATH'] = path.join(
      root,
      'provisioned-browsers',
    );
    t.after(() => {
      if (previousBrowserPath === undefined)
        delete process.env['PLAYWRIGHT_BROWSERS_PATH'];
      else process.env['PLAYWRIGHT_BROWSERS_PATH'] = previousBrowserPath;
      Reflect.deleteProperty(globalThis, 'acceptanceOperationalEvidence');
    });
    const { release, audit, receiptApi, verticals } = await fixture(root, mode);
    const { runAcceptanceProfile } = await import(profileUrl);
    const workDir = path.join(root, 'work');
    fs.mkdirSync(workDir);
    const projectDir = path.join(workDir, 'consumer');
    const outPath = path.join(root, 'receipt.json');
    let revision = '1'.repeat(40);
    /** @type {string | undefined} */
    let failCommand;
    /** @type {string | undefined} */
    let badBrowser;
    /** @type {string | undefined} */
    let badPlatform;
    let badOperational = false;
    const provenTargets = new Set();
    /** @type {string[]} */
    const execution = [];
    let corruptNode = false;
    /** @param {string} relative @param {unknown} source */
    function write(relative, source) {
      const file = path.join(projectDir, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        typeof source === 'string' ? source : JSON.stringify(source),
      );
    }
    /** @param {string} command @param {string[]} args @param {{env?: NodeJS.ProcessEnv}} options */
    const runImpl = (command, args, options = {}) => {
      if (args.length === 1 && args[0] === '--version')
        return command === 'npm' ? '11.0.0' : release.tools.pnpm;
      if (command === 'pnpm' && args[0] === 'exec') return '/test-tools/pnpm';
      if (command === 'pnpm' && args.includes('consumer')) {
        write('package.json', { name: 'consumer' });
        write(
          'verticals/inventory/src/modern.runtime.ts',
          "import { defineRuntimeConfig } from '@modern-js/runtime'; export default defineRuntimeConfig({router: {framework: 'tanstack'}});",
        );
        write('apps/shell/package.json', { name: 'shell' });
        write('apps/shell/node_modules/@modern-js/runtime/package.json', {
          name: '@modern-js/runtime',
          main: 'index.js',
        });
        write('apps/shell/node_modules/@modern-js/runtime/index.js', '');
        write('apps/shell/node_modules/@modern-js/render/client.js', '');
        write('verticals/inventory/locales/en/inventory.json', {
          inventory: { widgetBody: 'Owns a vertical route surface.' },
        });
        write(
          'verticals/inventory/api/index.ts',
          "export const item = { id: 'starter-inventory', title: 'Inventory' };\n",
        );
        write('pnpm-lock.yaml', {
          packages: {
            [`${release.createPackage.targetName}@${release.release.version}`]:
              {
                resolution: { integrity: release.createPackage.integrity },
              },
          },
        });
      }
      if (command === 'git') {
        if (args.join(' ') === 'rev-parse --show-toplevel') return projectDir;
        if (args.join(' ') === 'rev-parse HEAD') return revision;
        if (args[0] === 'diff')
          return 'verticals/inventory/api/index.ts\nverticals/inventory/locales/en/inventory.json';
        if (args.includes('test: rotate inventory operational identity'))
          revision = '2'.repeat(40);
        if (args[0] === 'rev-list') return `${revision} ${'1'.repeat(40)}`;
        if (args[0] === 'switch') {
          const ref = args.at(-1);
          assert.ok(ref);
          revision = ref;
        }
      }
      if (
        command === 'pnpm' &&
        args[0] !== undefined &&
        ['install', 'check', 'node:build', 'cloudflare:build'].includes(args[0])
      ) {
        if (args[0] === 'check') {
          assert.equal(
            fs.existsSync(
              path.join(
                projectDir,
                'verticals/inventory/src/erp-render-diagnostics.ts',
              ),
            ),
            diagnostic,
            'existing pnpm check must see the generated observer only in diagnostic mode',
          );
        }
        assert.ok(options.env);
        assert.equal(
          options.env['PLAYWRIGHT_BROWSERS_PATH'],
          process.env['PLAYWRIGHT_BROWSERS_PATH'],
        );
        assert.equal(
          options.env['pnpm_config_trust_policy_exclude'],
          mode === 'source'
            ? JSON.stringify([
                `${release.createPackage.targetName}@${release.release.version}`,
              ])
            : undefined,
        );
        const stage = args.includes('--lockfile-only') ? 'lockfile' : args[0];
        if (stage === 'lockfile') assert.ok(args.includes('--ignore-scripts'));
        if (stage === 'install') assert.ok(args.includes('--frozen-lockfile'));
        if (stage === 'node:build' || stage === 'cloudflare:build')
          execution.push(stage);
        if (stage === 'node:build') {
          for (const app of deployedApps) {
            const output = `${app.path}/.output/node`;
            write(`${output}/index.js`, 'export const server = true;');
            write(`${output}/package.json`, { name: app.id });
            write(`${output}/renderer-build.json`, {
              sourceRevision: revision,
            });
            write(`${output}/release/microvertical-release-envelope.json`, {
              schemaVersion: 6,
              target: 'node',
              identity: { sourceRevision: revision },
            });
          }
        }
        if (stage === 'cloudflare:build') {
          for (const app of deployedApps)
            write(`${app.path}/.output/cloudflare/wrangler.json`, {
              main: 'server/index.mjs',
            });
          if (corruptNode)
            write(
              'apps/shell/.output/node/index.js',
              'replaced by the second build',
            );
        }
        if (stage === failCommand) {
          if (failCommand === 'cloudflare:build') {
            const output = path.join(
              projectDir,
              'verticals/inventory/.output/cloudflare',
            );
            fs.mkdirSync(path.join(output, 'server'), { recursive: true });
            for (const [name, content] of Object.entries({
              'wrangler.json': '{}',
              'server/index.mjs': 'export default {};',
              'server/index.mjs.map': '{}',
              'index.html': '<p>not captured</p>',
              '.env.fixture.js': 'not captured',
            }))
              fs.writeFileSync(path.join(output, name), content);
          }
          throw new Error(`Real ${failCommand} failed`);
        }
      }
      return '';
    };
    const input = {
      mode,
      release,
      registryUrl: 'https://registry.npmjs.org/',
      registryEnv:
        mode === 'source'
          ? {
              PNPM_CONFIG_TRUST_POLICY_EXCLUDE: JSON.stringify([
                `${release.createPackage.targetName}@${release.release.version}`,
              ]),
            }
          : {},
      options: {
        selectedProfile: { id: 'erp-10', verticalCount: 10 },
        verticals,
        projectName: 'consumer',
        deployCloudflare: false,
      },
      outPath,
      runIdentity: 'test:runtime-acceptance',
      workDir,
      runImpl,
      auditDependencyClosureImpl: async () => audit,
      /** @param {{baseline: {target: string}}} input */
      proveOperationalTargetImpl: async ({ baseline }) => {
        execution.push(`${baseline.target}:C1`);
        provenTargets.add(baseline.target);
        if (badOperational) throw new Error('Operational proof failed');
        return {};
      },
      /** @param {string} _projectDir @param {{platform: string, artifactMode: string}} invocation */
      browserSmokeImpl: async (_projectDir, invocation) => {
        const { platform, artifactMode } = invocation;
        execution.push(`${platform}:C0`);
        const failure = platform === badPlatform ? badBrowser : undefined;
        if (failure === 'missing') return undefined;
        const apps = verticals.map(appId => ({
          appId,
          surfaces: Object.fromEntries(
            ['frontend', 'ssr', 'api', 'backend'].map(surface => [
              surface,
              {
                buildMarker: `${platform}-${appId}`,
                releaseVersion: '0.1.0',
                sourceRevision: '1'.repeat(40),
                moduleFederation: [
                  {
                    packageName: '@module-federation/runtime',
                    version: '2.8.0',
                  },
                ],
              },
            ]),
          ),
        }));
        const artifactDir = path.join(root, `browser-${platform}`);
        fs.mkdirSync(artifactDir, { recursive: true });
        fs.writeFileSync(
          path.join(artifactDir, 'inventory-serve.log'),
          'controlled native server log\n',
        );
        return {
          artifactDir,
          artifactMode,
          platform,
          shellRuntime: platform,
          status: 'pass',
          skipped: [],
          targetRuntimes: Object.fromEntries(
            verticals.map(id => [id, platform]),
          ),
          evidence: Object.fromEntries(
            [
              'ssr',
              'browser-mf',
              'api',
              'backend',
              'backend-driven-ui',
              'failure-isolation',
              'release-identity',
            ].map(dimension => [
              dimension,
              {
                artifactMode,
                platform,
                status: 'pass',
                verticalIds: verticals,
                assertions: [
                  { status: failure === 'failed' ? 'fail' : 'pass' },
                ],
                ...(dimension === 'release-identity' ? { apps } : {}),
              },
            ]),
          ),
        };
      },
    };
    const readReceipt = () => JSON.parse(fs.readFileSync(outPath, 'utf8'));
    await runAcceptanceProfile(input);
    assert.deepEqual(provenTargets, new Set(['node', 'cloudflare']));
    assert.deepEqual(execution, [
      'node:build',
      'node:C0',
      'cloudflare:build',
      'workerd:C0',
      'node:C1',
      'cloudflare:C1',
    ]);
    const receipt = readReceipt();
    receiptApi.assertAcceptanceReceipt(receipt, {
      release,
      expectedMode: mode,
      runIdentity: input.runIdentity,
    });
    assert.equal(
      receipt.binding.supplyChain.closureSha256,
      audit.digests.closureSha256,
    );
    receiptApi.verifyAcceptanceReceiptOperationalEvidence(receipt, outPath);

    /** @param {RegExp} pattern @param {string} [resultId] */
    async function expectFailure(pattern, resultId) {
      revision = '1'.repeat(40);
      await assert.rejects(runAcceptanceProfile(input), pattern);
      /** @type {{passed: boolean, error: string, results: {id:string, status:string, error:string}[]}} */
      const failed = readReceipt();
      assert.equal(failed.passed, false);
      assert.match(failed.error, pattern);
      if (resultId !== undefined) {
        const result = failed.results.find(row => row.id === resultId);
        assert.ok(result);
        assert.equal(result.status, 'fail');
        assert.match(result.error, pattern);
      }
      if (resultId === 'operational-independence') {
        assert(
          failed.results.every(
            result => result.id === resultId || result.status === 'pass',
          ),
        );
      } else {
        assert(failed.results.some(result => result.status === 'not-run'));
      }
    }

    // Only failed Cloudflare builds have diagnostic-specific output.
    /** @type {[string, string][]} */
    const stages = diagnostic
      ? []
      : [
          ['lockfile', 'generate-lockfile'],
          ['install', 'install'],
          ['check', 'pnpm-check'],
          ['node:build', 'build'],
        ];
    stages.push(['cloudflare:build', 'cloudflare-build']);
    for (const [command, resultId] of stages) {
      failCommand = command;
      await expectFailure(new RegExp(`Real ${command} failed`, 'u'), resultId);
      if (command === 'cloudflare:build') {
        const output = path.join(
          root,
          'diagnostics/cloudflare-build-failed/inventory/output',
        );
        assert.equal(fs.existsSync(output), diagnostic);
        if (diagnostic) {
          assert.deepEqual(fs.readdirSync(output), ['server']);
          assert.deepEqual(fs.readdirSync(path.join(output, 'server')).sort(), [
            'index.mjs',
            'index.mjs.map',
          ]);
          assert.equal(
            fs.readFileSync(path.join(output, 'server/index.mjs'), 'utf8'),
            'export default {};',
          );
        }
      }
    }
    if (diagnostic) return;
    failCommand = undefined;
    corruptNode = true;
    await expectFailure(
      /did not preserve the Node C0 artifact: .*shell.*index\.js/u,
      'cloudflare-build',
    );
    corruptNode = false;
    for (const platform of ['node', 'workerd']) {
      badPlatform = platform;
      badBrowser = 'missing';
      if (platform === 'node') {
        await expectFailure(
          /Node runtime acceptance did not produce a report/u,
        );
      } else {
        await expectFailure(
          /workerd runtime acceptance report is missing/u,
          'workerd-ssr',
        );
      }
      badBrowser = 'failed';
      await expectFailure(/non-passing assertion/u, `${platform}-ssr`);
    }
    badBrowser = undefined;
    badOperational = true;
    await expectFailure(
      /Operational proof failed/u,
      'operational-independence',
    );
  });
}

test('diagnostic replay rejects bundles that do not match their producer', async () => {
  const { diagnosticProducer } = await import(profileUrl);
  const commit = 'a'.repeat(40);
  const fixture = {
    artifact: {
      id: 33,
      expired: false,
      name: 'bleedingdev-release-bundle-run-11-attempt-2',
      workflow_run: {
        id: 11,
        repository_id: 7,
        head_repository_id: 7,
        head_branch: 'main-ultramodern',
        head_sha: commit,
      },
    },
    run: {
      id: 11,
      run_attempt: 2,
      path: '.github/workflows/publish-bleedingdev.yml',
      event: 'workflow_dispatch',
      head_branch: 'main-ultramodern',
      head_sha: commit,
      status: 'completed',
      repository: { id: 7, full_name: 'owner/repo' },
      head_repository: { full_name: 'owner/repo' },
    },
    repository: 'owner/repo',
    runId: '11',
    attempt: '2',
    artifactId: '33',
    toolsCommit: 'b'.repeat(40),
    release: {
      source: { repository: 'owner/repo', commit },
      manifestSha256: 'c'.repeat(64),
    },
  };
  const provenance = diagnosticProducer(fixture);
  assert.equal(provenance.sourceCommit, commit);
  assert.equal(provenance.toolsCommit, 'b'.repeat(40));
  assert.equal(provenance.runIdentity, 'github:owner/repo:run:11:attempt:2');
  /** @type {[string, unknown][]} */
  const artifactMutations = [
    ['id', 99],
    ['expired', true],
    ['name', 'different-artifact'],
    [
      'workflow_run',
      { ...fixture.artifact.workflow_run, head_sha: 'd'.repeat(40) },
    ],
    [
      'workflow_run',
      { ...fixture.artifact.workflow_run, head_repository_id: 99 },
    ],
  ];
  for (const [field, value] of artifactMutations)
    assert.throws(() =>
      diagnosticProducer({
        ...fixture,
        artifact: { ...fixture.artifact, [field]: value },
      }),
    );
  /** @type {[string, unknown][]} */
  const runMutations = [
    ['path', '.github/workflows/native-compatibility.yml'],
    ['head_branch', 'other'],
    ['event', 'pull_request'],
    ['status', 'in_progress'],
    ['run_attempt', 1],
    ['head_repository', { full_name: 'fork/repo' }],
  ];
  for (const [field, value] of runMutations)
    assert.throws(() =>
      diagnosticProducer({
        ...fixture,
        run: { ...fixture.run, [field]: value },
      }),
    );
  assert.throws(() =>
    diagnosticProducer({ ...fixture, attempt: '1\nrun_identity=forged' }),
  );
  assert.throws(() =>
    diagnosticProducer({
      ...fixture,
      release: { source: { repository: 'owner/repo', commit: 'e'.repeat(40) } },
    }),
  );
});

test('diagnostic fixture observer is opt-in and reports original terminal errors without rendering changes', async t => {
  const { createRequire, stripTypeScriptTypes } = require('node:module');
  const { PassThrough, Readable } = require('node:stream');
  const runtimeRequire = createRequire(
    path.resolve(
      __dirname,
      '../../../packages/runtime/plugin-runtime/package.json',
    ),
  );
  const { createElement } = runtimeRequire('react');
  const { renderToString } = runtimeRequire('react-dom/server');
  const { diagnosticObserverSource, installDiagnosticObserver } = await import(
    profileUrl
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-observer-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = path.join(root, 'verticals/inventory/src/modern.runtime.ts');
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const original =
    'import { defineRuntimeConfig } from "@modern-js/runtime"; export default defineRuntimeConfig({router: {framework: "tanstack"}});';
  fs.writeFileSync(filename, original);
  const previous = process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'];
  delete process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'];
  installDiagnosticObserver(root);
  assert.equal(fs.readFileSync(filename, 'utf8'), original);
  try {
    process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'] = path.join(
      root,
      'diagnostics',
    );
    installDiagnosticObserver(root, {}, () => {});
  } finally {
    if (previous === undefined)
      delete process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'];
    else process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'] = previous;
  }
  assert.match(
    fs.readFileSync(filename, 'utf8'),
    /plugins: \[erpDiagnosticObserver\]/,
  );
  // Load the checked-in native source graph, not ignored local build outputs.
  /** @param {string} relative */
  const nativeUrl = relative =>
    pathToFileURL(path.resolve(__dirname, '../../..', relative)).href;
  const stateModule = nativeUrl(
    'packages/runtime/runtime-extensions/src/routerState.ts',
  );
  const lifecycleModule = nativeUrl(
    'packages/runtime/plugin-runtime/src/core/server/shared.ts',
  );
  const monitorsModule = nativeUrl(
    'packages/runtime/plugin-runtime/src/core/context/monitors/index.ts',
  );
  const constantsModule = nativeUrl(
    'packages/toolkit/utils/src/universal/constants.ts',
  );
  const nativeModules = new Set([
    stateModule,
    lifecycleModule,
    monitorsModule,
    nativeUrl(
      'packages/runtime/plugin-runtime/src/core/context/monitors/default.ts',
    ),
    constantsModule,
    nativeUrl('packages/runtime/runtime-extensions/src/contextExtensions.ts'),
    nativeUrl('packages/runtime/plugin-runtime/src/core/server/utils.ts'),
    nativeUrl(
      'packages/runtime/plugin-runtime/src/router/runtime/routerHelper.ts',
    ),
  ]);
  const nativeLoader = registerHooks({
    resolve(specifier, context, next) {
      if (
        context.parentURL !== undefined &&
        nativeModules.has(context.parentURL)
      ) {
        const candidate =
          specifier === '@modern-js/utils/universal/constants'
            ? constantsModule
            : specifier.startsWith('.')
              ? new URL(`${specifier}.ts`, context.parentURL).href
              : undefined;
        if (candidate !== undefined && nativeModules.has(candidate))
          return { url: candidate, shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (nativeModules.has(url))
        return {
          format: 'module',
          shortCircuit: true,
          source: stripTypeScriptTypes(
            fs.readFileSync(fileURLToPath(url), 'utf8'),
          ),
        };
      return next(url, context);
    },
  });
  t.after(() => nativeLoader.deregister());
  const source = diagnosticObserverSource()
    .replace('@modern-js/runtime-extensions/router-state', stateModule)
    .replace(
      /from 'react'/gu,
      `from '${pathToFileURL(runtimeRequire.resolve('react')).href}'`,
    );
  const { default: observer } = await import(
    `data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`
  );
  const factories = new Map();
  observer.setup({
    /** @param {(context: {render: object}) => unknown} callback */
    extendStringSSRCollectors(callback) {
      factories.set('string', (/** @type {{render: object}} */ { render }) =>
        callback({ render }),
      );
    },
    /** @param {(context: {terminalMarker: string}) => unknown} callback */
    extendStreamSSR(callback) {
      factories.set('stream', (/** @type {{render: object}} */ { render }) =>
        callback({ ...render, terminalMarker: 'native-terminal' }),
      );
    },
  });
  // No replacement lifecycle or direct observer.onTerminal invocation.
  const { createSSRRenderLifecycle } = await import(lifecycleModule);
  await new Promise(resolve => setImmediate(resolve));
  /** @type {{mode?: string, templateHasPlaceholder?: boolean, phase?: string, hasMarker?: boolean, status?: string, error?: string}[]} */
  const messages = [];
  /** @type {string[]} */
  const lines = [];
  const originalError = console.error;
  console.error = (...args) => {
    assert.equal(args[0], '[erp-render-diagnostic]');
    messages.push(JSON.parse(args[1]));
    lines.push(args.join(' '));
  };
  try {
    // The genuine native monitor captures its console sink at module load.
    // After that, reject direct global console use by the generated observer.
    const { getMonitors } = await import(monitorsModule);
    console.error = () => {
      throw new Error('Generated observer must use the native render monitor');
    };
    for (const mode of ['string', 'stream']) {
      const factory = factories.get(mode);
      messages.length = 0;
      const collector = factory({
        render: {
          runtimeContext: {},
          mode,
          request: new Request('http://localhost/en'),
          platform: 'node',
          isRsc: false,
          monitors: getMonitors(),
          resource: { htmlTemplate: '<!--<?- html ?>-->' },
        },
      });
      const lifecycle = createSSRRenderLifecycle([collector]);
      const chunk = {
        name: 'data',
        template: 'native-template',
        placeholder: 'native-placeholder',
        content: 'native-content',
      };
      assert.equal(lifecycle.transformTemplateChunk(chunk), chunk);
      const asset = { url: '/native.js' };
      assert.equal(
        lifecycle.transformAssets([{ name: 'native', assets: [asset] }], {
          kind: 'script',
          source: 'template',
          template: '',
          createAsset: (/** @type {string} */ url) => ({ url }),
        })[0],
        asset,
      );
      assert.equal(lifecycle.getRouterData(), undefined);
      const html = '<p data-build-marker="owned">body</p>';
      assert.equal(
        lifecycle.completedBody(html, mode === 'stream' ? 'shell' : 'complete'),
        html,
      );
      const failure = new Error(
        'original render error API_TOKEN=private-value https://user:password@localhost/?token=url-secret https://user:)observer-pass@localhost/?signature=observer-url-secret\nPASSWORD="quoted secret"\nAuthorization: Bearer bearer-secret\n{"apiToken":"json-secret"}\nCookie: session=cookie-secret; extra=second-cookie',
      );
      // Same terminal payload and lifecycle call used by native stream/string fallback.
      const terminal = { status: 'fallback', error: failure };
      lifecycle.finish(terminal);
      lifecycle.finish({ status: 'complete' });
      assert.equal(lifecycle.terminal, terminal);
      assert.equal(lifecycle.terminal.error, failure);
      assert.equal(messages.length, 3);
      assert.ok(messages[0] && messages[1] && messages[2]);
      assert.ok(typeof messages[2].error === 'string');
      assert.equal(messages[0].mode, mode);
      assert.equal(messages[0].templateHasPlaceholder, true);
      assert.equal(messages[1].phase, mode === 'stream' ? 'shell' : 'complete');
      assert.equal(messages[1].hasMarker, true);
      assert.equal(messages[2].status, 'fallback');
      assert.match(messages[2].error, /original render error/);
      assert.doesNotMatch(
        JSON.stringify(messages),
        /private-value|url-secret|user:password|quoted secret|bearer-secret|cookie-secret|second-cookie|observer-pass|observer-url-secret|json-secret/,
      );
      assert.match(messages[2].error, /API_TOKEN=\[REDACTED\]/);
      assert.match(messages[2].error, /Authorization=\[REDACTED\]/);
      assert.match(messages[2].error, /"apiToken":"\[REDACTED\]"/);
      assert.ok(messages[2].error.length <= 4096);
      if (mode === 'string') {
        assert.equal(await collector.effect(), undefined);
        assert.deepEqual(messages[3], { event: 'effect', mode: 'string' });
      }
      messages.length = 0;
      factory({
        render: {
          runtimeContext: {},
          mode,
          request: new Request('http://localhost/en'),
          platform: 'node',
          isRsc: false,
          monitors: getMonitors(),
        },
      });
      assert.ok(messages[0]);
      assert.equal(messages[0].templateHasPlaceholder, false);
    }
    messages.length = 0;
    const collector = factories.get('stream')({
      render: {
        runtimeContext: {},
        mode: 'stream',
        platform: 'node',
        monitors: getMonitors(),
      },
    });
    const rootElement = createElement(
      'main',
      null,
      createElement('h1', { 'data-build-marker': 'private-marker-value' }, 'Ü'),
      createElement('div', {
        'data-modern-distributed-ssr-boundary': 'private-boundary-value',
      }),
    );
    const rendered = renderToString(collector.modifyRootElement(rootElement));
    assert.match(
      rendered,
      /<span hidden="" data-erp-react-probe="root"><\/span>/,
    );
    const bytes = Buffer.from(rendered);
    const sourceStream = new PassThrough();
    const output = collector.processStream(sourceStream);
    Readable.from(Array.from(bytes, byte => Buffer.from([byte]))).pipe(
      sourceStream,
    );
    const received = [];
    for await (const chunk of output) received.push(chunk);
    assert.deepEqual(Buffer.concat(received), bytes);
    const lostShell = '<main></main>';
    assert.equal(
      createSSRRenderLifecycle([collector]).completedBody(lostShell, 'shell'),
      lostShell,
    );
    assert.deepEqual(messages.slice(1), [
      { event: 'root', elementType: 'string' },
      {
        event: 'fizz',
        bytes: bytes.length,
        rootEntered: true,
        hasSentinel: true,
        hasMarker: true,
        hasHero: true,
        hasBoundary: true,
      },
      {
        event: 'body',
        phase: 'shell',
        length: lostShell.length,
        hasSentinel: false,
        hasMarker: false,
        hasHero: false,
        hasBoundary: false,
      },
    ]);
    assert.doesNotMatch(
      JSON.stringify(messages),
      /private-marker-value|private-boundary-value/,
    );
    messages.length = 0;
    const workerCollector = factories.get('stream')({
      render: {
        runtimeContext: {},
        mode: 'stream',
        platform: 'web',
        monitors: getMonitors(),
      },
    });
    const workerRendered = renderToString(
      workerCollector.modifyRootElement(rootElement),
    );
    const workerBytes = new TextEncoder().encode(workerRendered);
    const workerSource = new ReadableStream({
      start(controller) {
        for (const byte of workerBytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const workerReceived = [];
    for await (const chunk of workerCollector.processReadableStream(
      workerSource,
    ))
      workerReceived.push(chunk);
    assert.deepEqual(Buffer.concat(workerReceived), Buffer.from(workerBytes));
    assert.deepEqual(messages.at(-1), {
      event: 'fizz',
      bytes: workerBytes.length,
      rootEntered: true,
      hasSentinel: true,
      hasMarker: true,
      hasHero: true,
      hasBoundary: true,
    });
    assert.doesNotMatch(
      JSON.stringify(messages),
      /private-marker-value|private-boundary-value/,
    );
    const nativeLog = path.join(root, 'native.log');
    const capturedLog = path.join(root, 'captured.log');
    fs.writeFileSync(nativeLog, `${lines.join('\n')}\n`);
    const { captureDiagnosticLog } = await import(
      '../operational-independence.mjs'
    );
    captureDiagnosticLog(nativeLog, capturedLog);
    const copied = fs.readFileSync(capturedLog, 'utf8');
    const events = copied
      .trim()
      .split('\n')
      .map(line => JSON.parse(line.slice('[erp-render-diagnostic] '.length)));
    assert.equal(
      events.filter(
        event => event.event === 'terminal' && event.status === 'fallback',
      ).length,
      2,
    );
    assert.doesNotMatch(
      copied,
      /private-value|url-secret|observer-pass|json-secret|cookie-secret/,
    );
  } finally {
    console.error = originalError;
  }
});

test('diagnostic observer supports isolated declaration emission', async t => {
  const { spawnSync } = require('node:child_process');
  const compilerRoot = path.dirname(require.resolve('typescript/package.json'));
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'erp-observer-declaration-'),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = path.join(root, 'erp-render-diagnostics.ts');
  const { diagnosticObserverSource } = await import(profileUrl);
  fs.writeFileSync(filename, diagnosticObserverSource());
  // Isolated declaration emission checks the exported API without substituting
  // native imports. Full native typechecking remains the workspace check's job.
  const result = spawnSync(
    process.execPath,
    [
      path.join(compilerRoot, 'bin/tsc'),
      '--ignoreConfig',
      '--noCheck',
      '--declaration',
      '--emitDeclarationOnly',
      '--isolatedDeclarations',
      '--target',
      'esnext',
      '--module',
      'esnext',
      filename,
    ],
    { cwd: root, encoding: 'utf8', timeout: 10000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(
    fs.statSync(path.join(root, 'erp-render-diagnostics.d.ts')).size > 0,
  );
});

test('both generated diagnostic files pass native workspace formatting and strict lint', async t => {
  const { spawnSync } = require('node:child_process');
  const { createRequire } = require('node:module');
  const fixtureRoot = path.resolve(
    __dirname,
    '../../../packages/toolkit/ultramodern-create',
  );
  const fixtureRequire = createRequire(path.join(fixtureRoot, 'package.json'));
  const core = fixtureRequire.resolve('ultracite/oxlint/core');
  const lintRequire = createRequire(core);
  const oxlintRoot = path.dirname(lintRequire.resolve('oxlint/package.json'));
  const ultraciteRoot = path.resolve(path.dirname(core), '../../..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-observer-lint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  fs.symlinkSync(oxlintRoot, path.join(root, 'node_modules/oxlint'), 'dir');
  fs.symlinkSync(
    ultraciteRoot,
    path.join(root, 'node_modules/ultracite'),
    'dir',
  );
  fs.copyFileSync(
    path.join(fixtureRoot, 'template-workspace/oxlint.config.ts'),
    path.join(root, 'oxlint.config.ts'),
  );
  const oxfmtRoot = path.dirname(lintRequire.resolve('oxfmt/package.json'));
  fs.symlinkSync(oxfmtRoot, path.join(root, 'node_modules/oxfmt'), 'dir');
  fs.copyFileSync(
    path.join(fixtureRoot, 'template-workspace/oxfmt.config.ts'),
    path.join(root, 'oxfmt.config.ts'),
  );
  const runtime = path.join(root, 'verticals/inventory/src/modern.runtime.ts');
  const filename = path.join(
    root,
    'verticals/inventory/src/erp-render-diagnostics.ts',
  );
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(
    runtime,
    "import { defineRuntimeConfig } from '@modern-js/runtime';\n\nexport default defineRuntimeConfig({\n  router: { framework: 'tanstack' },\n});\n",
  );
  const { installDiagnosticObserver } = await import(profileUrl);
  const previous = process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'];
  process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'] = path.join(
    root,
    'diagnostics',
  );
  try {
    installDiagnosticObserver(
      root,
      { PATH: process.env['PATH'] },
      /** @param {string} _command
       * @param {string[]} args
       * @param {{cwd: string, env: NodeJS.ProcessEnv}} options */
      (_command, args, options) => {
        const formatted = spawnSync(
          process.execPath,
          [path.join(oxfmtRoot, 'bin/oxfmt'), ...args.slice(2)],
          {
            cwd: options.cwd,
            encoding: 'utf8',
            env: { ...process.env, ...options.env },
            timeout: 10000,
          },
        );
        assert.ifError(formatted.error);
        assert.equal(formatted.status, 0, formatted.stdout + formatted.stderr);
      },
    );
  } finally {
    if (previous === undefined)
      delete process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'];
    else process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'] = previous;
  }
  const formatted = spawnSync(
    process.execPath,
    [
      path.join(oxfmtRoot, 'bin/oxfmt'),
      '--check',
      '--threads=1',
      runtime,
      filename,
    ],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  assert.ifError(formatted.error);
  assert.equal(formatted.status, 0, formatted.stdout + formatted.stderr);
  const result = spawnSync(
    process.execPath,
    [
      path.join(oxlintRoot, 'bin/oxlint'),
      '--config',
      'oxlint.config.ts',
      runtime,
      filename,
      '--threads',
      '1',
    ],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('diagnostic workflow uses explicit inputs even when its normal caller is workflow_dispatch', async t => {
  const yaml = fs.readFileSync(
    path.resolve(
      __dirname,
      '../../../.github/workflows/ultramodern-release-acceptance.yml',
    ),
    'utf8',
  );
  const names = [
    'diagnostic_producer_run_id',
    'diagnostic_producer_run_attempt',
    'diagnostic_bundle_artifact_id',
  ];
  const { parse } = await import('yaml');
  const workflow = parse(yaml);
  const steps = workflow.jobs['accept-release'].steps;
  const coordinator = steps.find(
    (/** @type {{id?: string}} */ step) => step.id === 'erp-acceptance',
  );
  for (const name of names) {
    assert.equal(workflow.on.workflow_dispatch.inputs[name].required, true);
    assert.equal(workflow.on.workflow_call.inputs[name].default, '');
  }
  for (const scope of [workflow, ...Object.values(workflow.jobs)]) {
    const permissions = scope.permissions ?? {};
    assert.notEqual(permissions, 'write-all');
    assert.ok(!Object.values(permissions).includes('write'));
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-command-proof-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const scriptDir = path.join(root, 'scripts/ultramodern-publish');
  fs.mkdirSync(scriptDir, { recursive: true });
  fs.writeFileSync(
    path.join(scriptDir, 'run-release-acceptance.mjs'),
    `console.log(JSON.stringify({ args: process.argv.slice(2), diagnostics: process.env['ULTRAMODERN_ERP_DIAGNOSTICS_DIR'] }));`,
  );
  for (const diagnosticIdentity of ['', 'github:owner/repo:run:11:attempt:2']) {
    const env = {
      ...process.env,
      DIAGNOSTIC_RUN_IDENTITY: diagnosticIdentity,
      PRODUCER_RUN_IDENTITY: 'normal-producer',
      BLEEDINGDEV_RELEASE_MANIFEST: path.join(root, 'manifest.json'),
      BLEEDINGDEV_RELEASE_ACCEPTANCE_RECEIPT: path.join(root, 'canonical.json'),
      ACCEPTANCE_WORK_DIR: root,
      RUNNER_TEMP: root,
    };
    Reflect.deleteProperty(env, 'ULTRAMODERN_ERP_DIAGNOSTICS_DIR');
    const actual = JSON.parse(
      execFileSync('/bin/bash', ['-e', '-c', coordinator.run], {
        cwd: root,
        env,
        encoding: 'utf8',
      }),
    );
    const diagnosticDirectory = path.join(root, 'erp-runtime-diagnostics');
    assert.equal(
      actual.args[actual.args.indexOf('--run-identity') + 1],
      diagnosticIdentity || 'normal-producer',
    );
    assert.equal(
      actual.args[actual.args.indexOf('--receipt') + 1],
      diagnosticIdentity !== ''
        ? path.join(diagnosticDirectory, 'diagnostic-receipt.json')
        : path.join(root, 'canonical.json'),
    );
    assert.equal(
      actual.diagnostics,
      diagnosticIdentity !== '' ? diagnosticDirectory : undefined,
    );
  }
  const normal = {
    ...Object.fromEntries(names.map(name => [name, ''])),
    producer_artifact_identity: 'run-11-attempt-2',
    required_renderer_features: true,
  };
  const diagnostic = {
    ...normal,
    producer_artifact_identity: '',
    diagnostic_producer_run_id: '11',
    diagnostic_producer_run_attempt: '2',
    diagnostic_bundle_artifact_id: '33',
  };
  /** @param {string} expression
   * @param {typeof normal | typeof diagnostic} inputs */
  const enabled = (expression, inputs) =>
    Function(
      'inputs',
      'needs',
      'always',
      'cancelled',
      `return (${expression.replaceAll('needs.accept-release', "needs['accept-release']").replaceAll('needs.renderer-features', "needs['renderer-features']")});`,
    )(
      inputs,
      {
        'accept-release': { result: 'success' },
        'renderer-features': { result: 'success' },
      },
      () => true,
      () => false,
    );
  for (const expression of [
    workflow.jobs.seal.if,
    workflow.jobs['renderer-features'].if,
    steps.find((/** @type {{with?: {path?: string}}} */ step) =>
      step.with?.path
        ?.split('\n')
        .includes(workflow.env.BLEEDINGDEV_RELEASE_ACCEPTANCE_RECEIPT),
    ).if,
  ]) {
    assert.equal(enabled(expression, normal), true);
    assert.equal(enabled(expression, diagnostic), false);
    for (const name of names)
      assert.equal(enabled(expression, { ...normal, [name]: '1' }), false);
    assert.equal(
      enabled(expression, { ...normal, producer_artifact_identity: '' }),
      false,
    );
  }
});
