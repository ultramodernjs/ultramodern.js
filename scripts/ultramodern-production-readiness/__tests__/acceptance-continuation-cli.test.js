const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const cliModule = '../../ultramodern-publish/run-release-acceptance.mjs';
const requiredArgs = [
  '--manifest',
  'release/manifest.json',
  '--receipt',
  'acceptance/receipt.json',
];
const workDir = path.resolve('acceptance/work');

/** @param {string[]} args */
function runWithoutPackages(args) {
  const loader = `
    import { isBuiltin, registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (!isBuiltin(specifier) && !/^(file:|\\.|\\/)/u.test(specifier)) {
          throw new Error('Unexpected package import: ' + specifier);
        }
        return nextResolve(specifier, context);
      },
    });
  `;
  return spawnSync(
    process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(loader)}`, ...args],
    { encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } },
  );
}

test('the release acceptance entrypoint loads without installed packages', () => {
  const cliUrl = pathToFileURL(path.resolve(__dirname, cliModule)).href;
  const result = runWithoutPackages([
    '--input-type=module',
    '-e',
    `const { parseArgs } = await import(${JSON.stringify(cliUrl)});
     console.log(parseArgs(${JSON.stringify(requiredArgs)}).mode);`,
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'prepublish');
});

test('the CLI reports unsupported cursors without installed packages', () => {
  const result = runWithoutPackages([
    path.resolve(__dirname, cliModule),
    ...requiredArgs,
    '--continue-from',
    'source-browser',
    '--work-dir',
    workDir,
    '--prior-run-log',
    'acceptance/previous/run.json',
  ]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /--continue-from.*source-node.*source-workerd/u);
});

test('prepublish acceptance keeps its defaults without continuation', async () => {
  const { parseArgs } = await import(cliModule);
  const options = parseArgs(requiredArgs);

  assert.equal(options.mode, 'prepublish');
  assert.equal(options.expectedMode, 'source');
  assert.equal(options.scaleProfile, 'erp-10');
  assert.equal(options.manifestPath, path.resolve('release/manifest.json'));
  assert.equal(options.receiptPath, path.resolve('acceptance/receipt.json'));
  assert.equal(options.workDir, undefined);
  assert.equal(options.continueFrom, undefined);
  assert.equal(options.priorRunLogPath, undefined);
  assert.equal(options.nodeReportPath, undefined);
});

test('published acceptance remains valid without continuation', async () => {
  const { parseArgs } = await import(cliModule);
  const options = parseArgs([
    ...requiredArgs,
    '--mode',
    'published',
    '--source-receipt',
    'acceptance/source-receipt.json',
    '--registry-url',
    'https://registry.example.test/',
    '--run-identity',
    'published-acceptance-run',
  ]);

  assert.equal(options.mode, 'published');
  assert.equal(
    options.sourceReceiptPath,
    path.resolve('acceptance/source-receipt.json'),
  );
  assert.equal(options.registryUrl, 'https://registry.example.test/');
  assert.equal(options.runIdentity, 'published-acceptance-run');
  assert.equal(options.continueFrom, undefined);
  assert.equal(options.priorRunLogPath, undefined);
  assert.equal(options.nodeReportPath, undefined);
});

test('receipt verification remains valid without continuation', async () => {
  const { parseArgs } = await import(cliModule);
  const options = parseArgs([
    ...requiredArgs,
    '--verify-receipt',
    '--expected-mode',
    'published',
    '--run-identity',
    'accepted-producer-run',
  ]);

  assert.equal(options.mode, 'verify');
  assert.equal(options.expectedMode, 'published');
  assert.equal(options.runIdentity, 'accepted-producer-run');
  assert.equal(options.continueFrom, undefined);
  assert.equal(options.priorRunLogPath, undefined);
  assert.equal(options.nodeReportPath, undefined);
});

/** @type {[string,string]} */
const priorLog = ['--prior-run-log', 'acceptance/previous/run.json'];
/** @type {[string,string]} */
const nodeReport = ['--node-report', 'acceptance/work/node/report.json'];
/** @type {[string,string]} */
const cloudflareLog = [
  '--cloudflare-run-log',
  'acceptance/work/cloudflare/../cloudflare/run.json',
];
/** @type {[string,string]} */
const finalization = [
  '--shell-finalization',
  'acceptance/work/shell/../shell/finalization.json',
];
const nodeArgs = [
  ...requiredArgs,
  '--continue-from',
  'source-node',
  '--work-dir',
  workDir,
  ...priorLog,
];
const workerdArgs = [
  ...requiredArgs,
  '--continue-from',
  'source-workerd',
  '--work-dir',
  workDir,
  ...priorLog,
];

test('source-node can run Node or reuse its report', async () => {
  const { parseArgs } = await import(cliModule);
  const options = parseArgs(nodeArgs);
  assert.equal(options.mode, 'prepublish');
  assert.equal(options.continueFrom, 'source-node');
  assert.equal(options.workDir, workDir);
  assert.equal(options.priorRunLogPath, path.resolve(priorLog[1]));
  assert.equal(options.nodeReportPath, undefined);
  assert.equal(
    parseArgs([...nodeArgs, '--mode', 'prepublish', ...nodeReport])
      .nodeReportPath,
    path.resolve(nodeReport[1]),
  );
});

test('source-workerd accepts completed builds or separate shell finalization', async () => {
  const { parseArgs } = await import(cliModule);
  const args = [...workerdArgs, ...nodeReport, ...cloudflareLog];
  const options = parseArgs(args);
  assert.equal(options.mode, 'prepublish');
  assert.equal(options.continueFrom, 'source-workerd');
  assert.equal(options.workDir, workDir);
  assert.equal(options.priorRunLogPath, path.resolve(priorLog[1]));
  assert.equal(options.nodeReportPath, path.resolve(nodeReport[1]));
  assert.equal(options.cloudflareRunLogPath, path.resolve(cloudflareLog[1]));
  assert.equal(options.shellFinalizationPath, undefined);
  assert.equal(
    parseArgs([...args, ...finalization]).shellFinalizationPath,
    path.resolve(finalization[1]),
  );
});

for (const modeArgs of [
  ['--mode', 'published', '--source-receipt', 'acceptance/source-receipt.json'],
  ['--mode', 'verify'],
  ['--verify-receipt'],
]) {
  test(`continuation rejects ${modeArgs.join(' ')}`, async () => {
    const { parseArgs } = await import(cliModule);
    assert.throws(
      () =>
        parseArgs([
          ...requiredArgs,
          ...modeArgs,
          '--continue-from',
          'source-node',
          ...priorLog,
        ]),
      /--continue-from.*prepublish/u,
    );
  });
}

for (const [missing, args] of /** @satisfies {[string,string[]][]} */ ([
  [
    '--work-dir',
    [...requiredArgs, '--continue-from', 'source-node', ...priorLog],
  ],
  [
    '--prior-run-log',
    [
      ...requiredArgs,
      '--continue-from',
      'source-node',
      '--work-dir',
      workDir,
      ...nodeReport,
    ],
  ],
  ['--node-report', [...workerdArgs, ...cloudflareLog]],
  ['--cloudflare-run-log', [...workerdArgs, ...nodeReport]],
])) {
  test(`continuation requires ${missing}`, async () => {
    const { parseArgs } = await import(cliModule);
    assert.throws(() => parseArgs(args), new RegExp(missing, 'u'));
  });
}

for (const [mode, modeArgs] of /** @satisfies {[string,string[]][]} */ ([
  ['prepublish', []],
  ['verify', ['--verify-receipt']],
  [
    'published',
    [
      '--mode',
      'published',
      '--source-receipt',
      'acceptance/source-receipt.json',
    ],
  ],
])) {
  for (const [evidence, reason] of /** @satisfies {[string[],RegExp][]} */ ([
    [priorLog, /--continue-from/u],
    [nodeReport, /--continue-from/u],
    [cloudflareLog, /source-workerd/u],
    [finalization, /source-workerd/u],
  ])) {
    test(`${mode} rejects ${evidence[0]} without continuation`, async () => {
      const { parseArgs } = await import(cliModule);
      assert.throws(
        () => parseArgs([...requiredArgs, ...modeArgs, ...evidence]),
        reason,
      );
    });
  }
}

for (const evidence of [cloudflareLog, finalization]) {
  test(`source-node rejects ${evidence[0]}`, async () => {
    const { parseArgs } = await import(cliModule);
    assert.throws(
      () => parseArgs([...nodeArgs, ...evidence]),
      /source-workerd/u,
    );
  });
}
