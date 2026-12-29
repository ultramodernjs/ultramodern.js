const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const attributionModule = import(
  '../published-create-proof/source-node-attribution.mjs'
);

function fixture() {
  const projectDir = '/retained/work-31/ultramodern-ci-superapp';
  const applicationSourceRevision = 'f4fd1d3b149bad5457e4365c0939e06e57a2bca7';
  const verticalIds = [
    'analytics',
    'billing',
    'compliance',
    'finance',
    'inventory',
    'logistics',
    'orders',
    'people',
    'procurement',
    'support',
  ];
  const apps = [...verticalIds, 'custom-shell'].map(id => ({
    id,
    path: id === 'custom-shell' ? 'apps/custom-shell' : `verticals/${id}`,
    kind: id === 'custom-shell' ? 'shell' : 'vertical',
    buildScript: `pnpm --dir ../.. exec ultramodern-create ultramodern routes-generate --app ${id} --manifest-only && ultramodern build --deploy-target node && ultramodern deploy --skip-build --deploy-target node`,
  }));
  const rootBuildScript =
    'ultramodern-create ultramodern typecheck --build packages/shared-contracts/tsconfig.json && ultramodern-create ultramodern typecheck --build packages/shared-design-tokens/tsconfig.json && pnpm -r --filter "./verticals/*" run node:build && pnpm --filter "./apps/custom-shell" run node:build && pnpm mf:types && pnpm performance:readiness';
  const lines = [
    '[registry] seed start',
    '[registry] seed end (31985ms)',
    `Initialized empty Git repository in ${projectDir}/.git/`,
    '[main (root-commit) f4fd1d3] test: snapshot generated ERP-10 application source',
    `$ ${rootBuildScript}`,
    'Scope: 10 of 14 workspace projects',
  ];
  // Native pnpm output is interleaved across concurrent app commands.
  for (const batch of [apps.slice(0, 4), apps.slice(4, 8), apps.slice(8, 10)]) {
    for (const app of batch)
      lines.push(`${app.path} node:build$ ${app.buildScript}`);
    for (const app of batch) {
      lines.push(`${app.path} node:build: ready   built in 1.56s (server)`);
      lines.push(`${app.path} node:build: ready   built in 3.96s (client)`);
      lines.push(
        `${app.path} node:build: Static directory: .output/node/static`,
      );
      lines.push(
        `${app.path} node:build: You can preview this build by node .output/node/index.js`,
      );
    }
    for (const app of [...batch].reverse())
      lines.push(`${app.path} node:build: Done`);
  }
  assert.ok(apps[10]);
  lines.push(
    `$ ${apps[10].buildScript}`,
    'ready   built in 0.33s (server)',
    'ready   built in 1.02s (client)',
    'Static directory: .output/node/static',
    'You can preview this build by node .output/node/index.js',
    '$ ultramodern-create ultramodern mf-types',
    '$ ultramodern-create ultramodern performance-readiness',
    'UltraModern performance configuration validation reported',
    '[ultramodern-browser-smoke] inventory release envelope has an unsupported release envelope schema.',
    `Command failed: node /repository/run-browser-smoke.mjs --project-dir ${projectDir} --platform node`,
  );
  return {
    options: { projectDir, applicationSourceRevision, rootBuildScript, apps },
    logText: `${lines.join('\n')}\n`,
  };
}

test('attributes eleven native Node chains without claiming acceptance statuses', async () => {
  const { parsePriorNodeBuildAttribution } = await attributionModule;
  const { options, logText } = fixture();
  const result = parsePriorNodeBuildAttribution(logText, options);
  assert.equal(
    result.applicationSourceRevision,
    options.applicationSourceRevision,
  );
  assert.equal(result.projectDirectory, options.projectDir);
  assert.deepEqual(result.rootBuild, {
    command: options.rootBuildScript,
    line: 5,
  });
  assert.deepEqual(
    result.commands.map(command => command.appId),
    options.apps.map(app => app.id),
  );
  for (const command of result.commands) {
    const app = options.apps.find(candidate => candidate.id === command.appId);
    assert.ok(app);
    assert.equal(command.command, app.buildScript);
    assert.ok(command.outputLines[1]);
    assert.ok(command.outputLines[0]);
    assert.ok(command.startLine < command.outputLines[0].line);
    assert.ok(command.outputLines[1].line < command.completedBy.line);
    assert.equal(Object.hasOwn(command, 'status'), false);
  }
  assert.ok(result.commands[0]);
  assert.equal(result.commands[0].completedBy.kind, 'pnpm-done');
  assert.ok(result.commands[10]);
  assert.equal(result.commands[10].completedBy.kind, 'subsequent-root-command');
});

/** @param {string} text */
function coloredLog(text) {
  return text
    .split('\n')
    .map(line => `\u001b[32m${line}\u001b[0m`)
    .join('\r\n');
}

test('rejects missing Done and compilation-only output', async () => {
  const { parsePriorNodeBuildAttribution } = await attributionModule;
  const { options, logText } = fixture();
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(
        logText.replace('verticals/inventory node:build: Done\n', ''),
        options,
      ),
    /inventory terminal Done/u,
  );
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(
        logText.replace(
          'verticals/inventory node:build: Static directory: .output/node/static\n',
          '',
        ),
        options,
      ),
    /inventory static-directory/u,
  );
});

test('rejects duplicate command and completion evidence', async () => {
  const { parsePriorNodeBuildAttribution } = await attributionModule;
  const { options, logText } = fixture();
  assert.ok(options.apps[4]);
  const start = `verticals/inventory node:build$ ${options.apps[4].buildScript}\n`;
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(
        logText.replace(start, `${start}${start}`),
        options,
      ),
    /inventory command/u,
  );
  const done = 'verticals/inventory node:build: Done\n';
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(
        logText.replace(done, `${done}${done}`),
        options,
      ),
    /inventory terminal Done/u,
  );
});

test('Node provenance rejects compile-only builds and preview evidence from a sibling', async () => {
  const { parsePriorNodeBuildAttribution } = await attributionModule;
  const { options, logText } = fixture();
  const localRoot = options.rootBuildScript.replaceAll(
    'run node:build',
    'run build',
  );
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(
        logText.replace(options.rootBuildScript, localRoot),
        { ...options, rootBuildScript: localRoot },
      ),
    /root build must reach/u,
  );
  const app = options.apps[0];
  assert.ok(app);
  const localScript = app.buildScript.replace(
    ' && ultramodern deploy --skip-build --deploy-target node',
    ' --workspace-local',
  );
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(
        logText.replace(app.buildScript, localScript),
        {
          ...options,
          apps: [
            { ...app, buildScript: localScript },
            ...options.apps.slice(1),
          ],
        },
      ),
    /native node build\/deploy chain/u,
  );
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(
        logText.replace(
          '.output/node/index.js',
          '.output/cloudflare/server/index.mjs',
        ),
        options,
      ),
    /analytics node-preview/u,
  );
});

test('requires shell completion through the subsequent root command', async () => {
  const { parsePriorNodeBuildAttribution } = await attributionModule;
  const { options, logText } = fixture();
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(
        logText.replace('$ ultramodern-create ultramodern mf-types\n', ''),
        options,
      ),
    /shell must complete/u,
  );
  const changedRoot = options.rootBuildScript.replace(
    '&& pnpm mf:types',
    '; pnpm mf:types',
  );
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(logText, {
        ...options,
        rootBuildScript: changedRoot,
      }),
    /root build must reach/u,
  );
});

test('rejects another project, source revision or app script', async () => {
  const { parsePriorNodeBuildAttribution } = await attributionModule;
  const { options, logText } = fixture();
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(logText, {
        ...options,
        projectDir: '/retained/other-project',
      }),
    /different project/u,
  );
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(logText, {
        ...options,
        applicationSourceRevision: 'a'.repeat(40),
      }),
    /snapshot revision/u,
  );
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(
        logText.replace(
          'routes-generate --app inventory --manifest-only',
          'routes-generate --app inventory --stale',
        ),
        options,
      ),
    /inventory logged build script/u,
  );
});

test('rejects failed or premature commands before the browser boundary', async () => {
  const { parsePriorNodeBuildAttribution } = await attributionModule;
  const { options, logText } = fixture();
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(
        logText.replace(
          'verticals/inventory node:build: Done',
          'verticals/inventory node:build: Error: deploy failed\nverticals/inventory node:build: Done',
        ),
        options,
      ),
    /build failed at line/u,
  );
  const premature = logText.replace(
    'verticals/inventory node:build: Done',
    '[ultramodern-browser-smoke] premature browser start\nverticals/inventory node:build: Done',
  );
  assert.throws(
    () => parsePriorNodeBuildAttribution(premature, options),
    /inventory terminal Done/u,
  );
});

test('rejects reversed evidence and unexpected app coverage', async () => {
  const { parsePriorNodeBuildAttribution } = await attributionModule;
  const { options, logText } = fixture();
  assert.ok(options.apps[4]);
  const start = `verticals/inventory node:build$ ${options.apps[4].buildScript}`;
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(
        logText
          .replace('verticals/inventory node:build: Done\n', '')
          .replace(start, `verticals/inventory node:build: Done\n${start}`),
        options,
      ),
    /inventory Done precedes/u,
  );
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(
        logText.replace(
          'Scope: 10 of 14 workspace projects',
          'verticals/foreign node:build: Done',
        ),
        options,
      ),
    /unexpected app/u,
  );
  assert.throws(
    () =>
      parsePriorNodeBuildAttribution(logText, {
        ...options,
        apps: options.apps.slice(1),
      }),
    /ten verticals and one shell/u,
  );
});

test('log readers retain original bytes and attribute ANSI/CRLF logs at the same lines', async t => {
  const {
    parsePriorNodeBuildAttribution,
    readPriorNodeBuildAttribution,
    parsePriorCloudflareBuildAttribution,
    readPriorCloudflareBuildAttribution,
  } = await attributionModule;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-attribution-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logPath = path.join(root, 'prior.log');
  for (const { input, read, parse } of [
    {
      input: fixture(),
      read: readPriorNodeBuildAttribution,
      parse: parsePriorNodeBuildAttribution,
    },
    {
      input: cloudflareFixture(),
      read: readPriorCloudflareBuildAttribution,
      parse: parsePriorCloudflareBuildAttribution,
    },
  ]) {
    const { options, logText } = input;
    const raw = coloredLog(logText);
    fs.writeFileSync(logPath, raw);
    const result = read(logPath, options);
    assert.equal(result.path, logPath);
    assert.equal(result.text, raw);
    assert.equal(result.byteLength, Buffer.byteLength(raw));
    assert.equal(
      result.sha256,
      crypto.createHash('sha256').update(raw).digest('hex'),
    );
    assert.deepEqual(result.attribution, parse(logText, options));
  }
});

test('rejects symlinks, directories, oversized logs and invalid UTF-8', async t => {
  const { readPriorNodeBuildAttribution } = await attributionModule;
  const { options, logText } = fixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-attribution-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logPath = path.join(root, 'prior.log');
  fs.writeFileSync(logPath, logText);
  const alias = path.join(root, 'alias.log');
  fs.symlinkSync(logPath, alias);
  assert.throws(
    () => readPriorNodeBuildAttribution(alias, options),
    /regular non-symlink/u,
  );
  assert.throws(
    () => readPriorNodeBuildAttribution(root, options),
    /regular non-symlink/u,
  );
  const oversized = path.join(root, 'oversized.log');
  fs.writeFileSync(oversized, '');
  fs.truncateSync(oversized, 16 * 1024 * 1024 + 1);
  assert.throws(
    () => readPriorNodeBuildAttribution(oversized, options),
    /size bound/u,
  );
  const invalidUtf8 = path.join(root, 'invalid.log');
  fs.writeFileSync(invalidUtf8, Buffer.from([0xc3, 0x28]));
  assert.throws(
    () => readPriorNodeBuildAttribution(invalidUtf8, options),
    /encoded data|encoding/u,
  );
});

function cloudflareFixture() {
  const { options } = fixture();
  options.apps = options.apps.map(app => ({
    ...app,
    buildScript: `pnpm --dir ../.. exec ultramodern-create ultramodern routes-generate --app ${app.id} --manifest-only && ultramodern build --deploy-target cloudflare && ultramodern deploy --skip-build --deploy-target cloudflare && ultramodern-create ultramodern cloudflare-output-verify --app ${app.id}`,
  }));
  options.rootBuildScript =
    'ultramodern-create ultramodern typecheck --build packages/shared-contracts/tsconfig.json && ultramodern-create ultramodern typecheck --build packages/shared-design-tokens/tsconfig.json && pnpm -r --filter "./verticals/*" run cloudflare:build && pnpm --filter "./apps/custom-shell" run cloudflare:build && pnpm mf:types --target cloudflare && pnpm cloudflare-output:verify && pnpm cloudflare:ssr-proof';
  const lines = [
    `$ ${options.rootBuildScript}`,
    'Scope: 10 of 14 workspace projects',
  ];
  for (const batch of [
    options.apps.slice(0, 4),
    options.apps.slice(4, 8),
    options.apps.slice(8, 10),
  ]) {
    for (const app of batch)
      lines.push(`${app.path} cloudflare:build$ ${app.buildScript}`);
    for (const app of batch) {
      for (const environment of ['server', 'workerSSR', 'client']) {
        lines.push(
          `${app.path} cloudflare:build: ready   built in 1.02s (${environment})`,
        );
      }
      lines.push(
        `${app.path} cloudflare:build: [ultramodern] Cloudflare output verified: ${app.id}`,
      );
    }
    for (const app of [...batch].reverse())
      lines.push(`${app.path} cloudflare:build: Done`);
  }
  assert.ok(options.apps[10]);
  lines.push(
    `$ ${options.apps[10].buildScript}`,
    'ready   built in 0.32s (server)',
    'ready   built in 0.74s (workerSSR)',
    'ready   built in 0.99s (client)',
    'warn    Build warnings:',
    'ready   built in 0.39s (server)',
    'ready   built in 0.65s (workerSSR)',
    'ready   built in 0.90s (client)',
    'error   Error: [ultramodern-release-envelope] UI-only application emitted an undeclared API/backend artifact.',
    '[ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL] @fixture/custom-shell@0.1.0 cloudflare:build failed',
    'Command failed: pnpm cloudflare:build',
  );
  return { options, logText: `${lines.join('\n')}\n` };
}

test('attributes ten verified Cloudflare remotes and a failed compiled shell without aggregate pass', async () => {
  const { parsePriorCloudflareBuildAttribution } = await attributionModule;
  const { options, logText } = cloudflareFixture();
  const result = parsePriorCloudflareBuildAttribution(logText, options);
  assert.equal(result.commands.length, 10);
  assert.equal(
    result.applicationSourceRevision,
    options.applicationSourceRevision,
  );
  assert.equal(result.projectDirectory, options.projectDir);
  assert.deepEqual(result.rootBuild, {
    command: options.rootBuildScript,
    line: 1,
  });
  assert.ok(result.shellAttempt);
  assert.ok(options.apps[10]);
  assert.equal(result.shellAttempt.command, options.apps[10].buildScript);
  assert.equal(result.shellAttempt.compilerLines.length, 6);
  assert.match(
    result.shellAttempt.failure.text,
    /undeclared API\/backend artifact/u,
  );
  assert.equal(Object.hasOwn(result, 'passed'), false);
  assert.equal(Object.hasOwn(result, 'rootCompletion'), false);
  assert.equal(Object.hasOwn(result.shellAttempt, 'completedBy'), false);
  for (const command of result.commands) {
    assert.equal(command.completedBy.kind, 'pnpm-done');
    assert.ok(command.outputLines[0]);
    assert.ok(command.startLine < command.outputLines[0].line);
    assert.ok(command.outputLines[0].line < command.completedBy.line);
  }
});

test('Cloudflare compilation alone cannot replace Done or output verification', async () => {
  const { parsePriorCloudflareBuildAttribution } = await attributionModule;
  const { options, logText } = cloudflareFixture();
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace('verticals/inventory cloudflare:build: Done\n', ''),
        options,
      ),
    /inventory Cloudflare terminal Done/u,
  );
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(
          'verticals/inventory cloudflare:build: [ultramodern] Cloudflare output verified: inventory\n',
          '',
        ),
        options,
      ),
    /inventory Cloudflare output verification/u,
  );
});

test('Cloudflare attribution rejects duplicate, unexpected or changed remote commands', async () => {
  const { parsePriorCloudflareBuildAttribution } = await attributionModule;
  const { options, logText } = cloudflareFixture();
  assert.ok(options.apps[4]);
  const start = `verticals/inventory cloudflare:build$ ${options.apps[4].buildScript}\n`;
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(start, `${start}${start}`),
        options,
      ),
    /inventory Cloudflare command/u,
  );
  const done = 'verticals/inventory cloudflare:build: Done\n';
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(done, `${done}${done}`),
        options,
      ),
    /inventory Cloudflare terminal Done/u,
  );
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(
          'Scope: 10 of 14 workspace projects',
          'verticals/foreign cloudflare:build: Done',
        ),
        options,
      ),
    /unexpected Cloudflare remote/u,
  );
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(
          'cloudflare-output-verify --app inventory',
          'cloudflare-output-verify --app foreign',
        ),
        options,
      ),
    /inventory logged Cloudflare script/u,
  );
});

test('Cloudflare attribution rejects early failures and shell completion claims', async () => {
  const { parsePriorCloudflareBuildAttribution } = await attributionModule;
  const { options, logText } = cloudflareFixture();
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(
          'verticals/inventory cloudflare:build: Done',
          'verticals/inventory cloudflare:build: Error: deploy failed\nverticals/inventory cloudflare:build: Done',
        ),
        options,
      ),
    /Cloudflare remote build failed/u,
  );
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(
          'ready   built in 0.32s (server)',
          'Error: early shell failure\nready   built in 0.32s (server)',
        ),
        options,
      ),
    /shell failed before/u,
  );
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        `${logText}$ ultramodern-create ultramodern mf-types --target cloudflare\n`,
        options,
      ),
    /cannot reach a subsequent root command/u,
  );
  const classifier =
    'error   Error: [ultramodern-release-envelope] UI-only application emitted an undeclared API/backend artifact.\n';
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(classifier, `${classifier}${classifier}`),
        options,
      ),
    /classifier failure must occur exactly once/u,
  );
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(/ready {3}built in 0\.[0-9]+s \(workerSSR\)\n/gu, ''),
        options,
      ),
    /compilation evidence/u,
  );
});

function completedCloudflareFixture() {
  const node = fixture();
  const { options, logText: failedCloudflareLog } = cloudflareFixture();
  options.projectDir = '/retained/work-33/ultramodern-ci-superapp';
  const nodePrefix = node.logText
    .slice(0, node.logText.indexOf('[ultramodern-browser-smoke]'))
    .replaceAll(node.options.projectDir, options.projectDir);
  const cloudflarePrefix = failedCloudflareLog.slice(
    0,
    failedCloudflareLog.indexOf(
      'error   Error: [ultramodern-release-envelope]',
    ),
  );
  const shell = options.apps.find(app => app.kind === 'shell');
  assert.ok(shell);
  const lines = [
    '$ pnpm format:check && pnpm lint && pnpm typecheck',
    nodePrefix.trimEnd(),
    '[ultramodern-browser-smoke] pass: source-node-summary.json',
    cloudflarePrefix.trimEnd(),
    `[ultramodern] Cloudflare output verified: ${shell.id}`,
    '$ ultramodern-create ultramodern mf-types --target cloudflare',
    '$ ultramodern-create ultramodern cloudflare-output-verify',
    ...[shell, ...options.apps.filter(app => app.kind === 'vertical')].map(
      app => `[ultramodern] Cloudflare output verified: ${app.id}`,
    ),
    '$ ultramodern-create ultramodern cloudflare-ssr-proof',
    "[11:28:57.077] INFO (#7) http.span=0ms: Sent HTTP response { 'http.status': 200 }",
    `Workerd SSR composition proof passed for 1 shell(s): ${options.projectDir}/.codex/reports/cloudflare-workerd-ssr/composition-proof.json`,
    '[ultramodern-browser-smoke] Strict runtime evidence failed: release-identity',
    'Strict runtime evidence failed: release-identity',
  ];
  return { options, logText: `${lines.join('\n')}\n` };
}

test('attributes all eleven completed Cloudflare commands inside a normal source run', async () => {
  const { parsePriorCloudflareBuildAttribution } = await attributionModule;
  const { options, logText } = completedCloudflareFixture();
  const result = parsePriorCloudflareBuildAttribution(logText, options);
  assert.equal(result.commands.length, 11);
  assert.equal(Object.hasOwn(result, 'shellAttempt'), false);
  assert.equal(Object.hasOwn(result, 'passed'), false);
  const shell = result.commands.find(
    command => command.appId === 'custom-shell',
  );
  assert.ok(shell);
  assert.ok(result.rootCompletion);
  assert.equal(shell.completedBy.kind, 'subsequent-root-command');
  assert.equal(
    shell.completedBy.text,
    '$ ultramodern-create ultramodern mf-types --target cloudflare',
  );
  assert.equal(shell.completedBy.line, result.rootCompletion.mfTypes.line);
  assert.ok(
    result.rootBuild.line >
      logText
        .split('\n')
        .findIndex(line =>
          line.startsWith('[ultramodern-browser-smoke] pass:'),
        ),
  );
  assert.ok(result.rootCompletion.verifiedApps[0]);
  assert.ok(result.rootCompletion.verifiedApps[10]);
  assert.ok(shell.outputLines[0]);
  assert.ok(result.rootCompletion.verifiedApps[0]);
  assert.ok(result.rootCompletion.verifiedApps[10]);
  assert.ok(shell.outputLines[0].line < result.rootCompletion.mfTypes.line);
  assert.ok(
    result.rootCompletion.outputVerify.line <
      result.rootCompletion.verifiedApps[0].line,
  );
  assert.ok(
    result.rootCompletion.verifiedApps[10].line <
      result.rootCompletion.ssrProof.line,
  );
  assert.ok(
    result.rootCompletion.ssrProof.line <
      result.rootCompletion.proofPassed.line,
  );
  assert.deepEqual(
    result.rootCompletion.verifiedApps.map(app => app.appId),
    ['custom-shell', ...options.apps.slice(0, 10).map(app => app.id)],
  );
  // Later runtime diagnostics belong to another phase, including its failures.
  assert.deepEqual(
    parsePriorCloudflareBuildAttribution(
      `${logText}verticals/foreign cloudflare:build: Done\nError: later browser failure\n`,
      options,
    ),
    result,
  );
  assert.deepEqual(
    parsePriorCloudflareBuildAttribution(
      logText.replace(
        '[ultramodern-browser-smoke] Strict runtime evidence failed: release-identity',
        '[ultramodern-release-acceptance] workerd browser smoke failed: Strict runtime evidence failed: release-identity',
      ),
      options,
    ),
    result,
  );
});

test('completed shell requires its own verification before the subsequent root command', async () => {
  const { parsePriorCloudflareBuildAttribution } = await attributionModule;
  const { options, logText } = completedCloudflareFixture();
  const ownVerified =
    '[ultramodern] Cloudflare output verified: custom-shell\n';
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(ownVerified, ''),
        options,
      ),
    /own Cloudflare output verification/u,
  );
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(ownVerified, `${ownVerified}${ownVerified}`),
        options,
      ),
    /own Cloudflare output verification/u,
  );
  const classifier =
    'error   Error: [ultramodern-release-envelope] UI-only application emitted an undeclared API/backend artifact.\n';
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(ownVerified, `${classifier}${ownVerified}`),
        options,
      ),
    /failed Cloudflare shell cannot reach/u,
  );
});

test('completed root requires unique verification for every declared app', async () => {
  const { parsePriorCloudflareBuildAttribution } = await attributionModule;
  const { options, logText } = completedCloudflareFixture();
  const verified = '\n[ultramodern] Cloudflare output verified: inventory\n';
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(verified, '\n'),
        options,
      ),
    /cover exactly eleven apps/u,
  );
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(verified, `${verified}${verified}`),
        options,
      ),
    /cover exactly eleven apps/u,
  );
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(
          verified,
          '\n[ultramodern] Cloudflare output verified: foreign\n',
        ),
        options,
      ),
    /inventory root Cloudflare verification/u,
  );
});

test('completed root rejects wrong command ordering, early errors and wrong proof owner', async () => {
  const { parsePriorCloudflareBuildAttribution } = await attributionModule;
  const { options, logText } = completedCloudflareFixture();
  const mfTypes =
    '$ ultramodern-create ultramodern mf-types --target cloudflare\n';
  const outputVerify =
    '$ ultramodern-create ultramodern cloudflare-output-verify\n';
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(
          `${mfTypes}${outputVerify}`,
          `${outputVerify}${mfTypes}`,
        ),
        options,
      ),
    /missing, duplicated or out of order/u,
  );
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(mfTypes, `Error: failed shell deploy\n${mfTypes}`),
        options,
      ),
    /completed Cloudflare build failed/u,
  );
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(
          `${options.projectDir}/.codex/reports/cloudflare-workerd-ssr/composition-proof.json`,
          '/foreign-project/proof.json',
        ),
        options,
      ),
    /SSR proof completion/u,
  );
});

test('completed root must finish SSR proof before its later browser boundary', async () => {
  const { parsePriorCloudflareBuildAttribution } = await attributionModule;
  const { options, logText } = completedCloudflareFixture();
  const proof = `Workerd SSR composition proof passed for 1 shell(s): ${options.projectDir}/.codex/reports/cloudflare-workerd-ssr/composition-proof.json\n`;
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(logText.replace(proof, ''), options),
    /SSR proof completion/u,
  );
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(proof, `${proof}${proof}`),
        options,
      ),
    /SSR proof completion/u,
  );
  const boundary =
    '[ultramodern-browser-smoke] Strict runtime evidence failed: release-identity\n';
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(proof, `${boundary}${proof}`),
        options,
      ),
    /SSR proof completion/u,
  );
  assert.throws(
    () =>
      parsePriorCloudflareBuildAttribution(
        logText.replace(boundary, ''),
        options,
      ),
    /subsequent browser boundary/u,
  );
});
