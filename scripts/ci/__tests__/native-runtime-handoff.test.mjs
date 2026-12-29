import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as yaml from 'js-yaml';

const root = new URL('../../../', import.meta.url);
/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function mapping(value) {
  assert(isMapping(value), 'Expected a workflow mapping');
  return value;
}

/** @param {string} value */
const expression = value => ['$' + '{{', value, '}}'].join(' ');
const workflow = mapping(
  yaml.load(
    fs.readFileSync(
      new URL('.github/workflows/native-compatibility.yml', root),
      'utf8',
    ),
  ),
);
const jobs = mapping(workflow['jobs']);
const job = mapping(jobs['native-framework-contracts']);
const dispatch = mapping(mapping(workflow['on'])['workflow_dispatch']);
const dispatchInputs = mapping(dispatch['inputs']);
const { steps } = job;
assert(Array.isArray(steps));
const jobSteps = steps.map(mapping);
const stepNames = jobSteps.map(step => step['name']);
const names = {
  qualify: 'Qualify runtime source and write canonical patches',
  receipt: 'Stage runtime patch handoff receipt',
  upload: 'Upload runtime patch handoff',
};
const newSteps = Object.values(names).map(name => stepNamed(name));
const correctionDirectory = 'scripts/ultramodern-renderers/octane-corrections';
const candidate = 'octane-0.20.0';
const inputs = [
  `${correctionDirectory}/octane-0.20.0/runtime-source.patch`,
  `${correctionDirectory}/octane-0.20.0/rspack-source.patch`,
  `${correctionDirectory}/octane-0.20.0/rspack-tests.patch`,
  `${correctionDirectory}/runtime-tests.patch`,
  `${correctionDirectory}/typescript-compat/typescript-source.patch`,
  `${correctionDirectory}/typescript-compat/native-signals-source.patch`,
  `${correctionDirectory}/typescript-compat/volar-core-source.patch`,
  `${correctionDirectory}/octane-0.20.0/provenance.json`,
  `${correctionDirectory}/octane-0.20.0/runtime-build-package.json`,
  `${correctionDirectory}/octane-0.20.0/runtime-build-pnpm-lock.yaml`,
  `${correctionDirectory}/octane-0.20.0/css-properties-source.patch`,
];
/** @type {[string, string]} */
const patches = [
  'patches/octane@0.20.0.css-properties.patch',
  'patches/@octanejs__rspack-plugin@0.2.12.patch',
];
const historicalPatches = [
  'patches/octane@0.20.0.patch',
  'patches/@octanejs__rspack-plugin@0.2.12.patch',
];
const sourcePatchOrder = [
  inputs[0],
  inputs[4],
  inputs[5],
  inputs[6],
  inputs[3],
  inputs[1],
  inputs[2],
  inputs.at(-1),
].map(file => {
  assert(file !== undefined);
  return file;
});
const rejectedCandidates = [
  'octane-0.18.0',
  'octane-0.19.0',
  'octane-latest',
  '__proto__',
  'octane-0.20.0; touch injected',
  '$(touch injected)',
];
const uploadPin =
  'actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a';
const manualCondition =
  "github.event_name == 'workflow_dispatch' && inputs.runtime_patch_handoff == true && github.workflow_ref == format('{0}/.github/workflows/native-compatibility.yml@{1}', github.repository, github.ref)";

/** @param {string} name */
function stepNamed(name) {
  const matches = jobSteps.filter(step => step['name'] === name);
  assert.equal(matches.length, 1, name);
  assert(matches[0], name);
  return matches[0];
}

/** @param {Record<string, unknown>} step */
function scriptOf(step) {
  const { run } = step;
  assert(typeof run === 'string');
  return run;
}

/** @param {Record<string, Buffer>} files @param {string} file */
function fixtureBytes(files, file) {
  const bytes = files[file];
  assert(bytes, file);
  return bytes;
}

/** @param {Buffer} bytes */
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

/** Run a workflow `run:` block the way GitHub runs bash steps.
 * @param {string} script
 * @param {{cwd:string, env:NodeJS.ProcessEnv}} options
 */
function runBash(script, { cwd, env }) {
  const result = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script],
    { cwd, env, encoding: 'utf8' },
  );
  assert.ifError(result.error);
  return result;
}

test('new handoff steps append after every existing native framework check', () => {
  const start = stepNames.indexOf('Test native compatibility');
  assert.ok(start >= 0);
  assert.deepEqual(stepNames.slice(start), [
    'Test native compatibility',
    names.qualify,
    names.receipt,
    names.upload,
  ]);
});

test('runtime patch generation is an explicit manual opt-in, never a change-gated check', () => {
  assert.deepEqual(dispatchInputs['runtime_patch_handoff'], {
    description:
      'Generate qualified runtime correction patches for review, without publishing',
    required: false,
    type: 'boolean',
    default: false,
  });
  assert.doesNotMatch(
    JSON.stringify(newSteps),
    /git diff|steps\.[\w-]+\.outputs\.changed|skipCI/u,
  );
});

test('the Octane candidate is a fixed choice that reaches shell only through env', () => {
  assert.deepEqual(dispatchInputs['octane_candidate'], {
    description:
      'Octane correction candidate qualified when runtime_patch_handoff is true',
    required: true,
    type: 'choice',
    options: [candidate],
    default: candidate,
  });
  for (const name of [names.qualify, names.receipt]) {
    const step = stepNamed(name);
    assert.equal(
      mapping(step['env'])['OCTANE_CANDIDATE'],
      expression('inputs.octane_candidate'),
      name,
    );
    assert.doesNotMatch(scriptOf(step), /\$\{\{[^}]*inputs\./u, name);
  }
});

/**
 * Run the actual shell and inline JS in a synthetic checkout. Only the expensive
 * qualifier and tool discovery are fixtures; no authenticated repository file
 * is copied, overwritten or presented as a newly qualified build.
 * @param {import('node:test').TestContext} t
 */
function runQualifyStep(
  t,
  { selected = candidate, pluginChanged = false, pnpmVersion = '12.31.0' } = {},
) {
  const baseEnv = { PATH: process.env['PATH'] };
  const cwd = fs.mkdtempSync(
    path.join(
      process.env['OWNED_TEMP_DIR'] ?? os.tmpdir(),
      'runtime-qualify-step-',
    ),
  );
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, 'bin');
  const pnpm = path.join(cwd, 'pnpm');
  const call = path.join(cwd, 'qualify-call.json');
  const files = Object.fromEntries(
    [...inputs, ...patches].map(file => [
      file,
      Buffer.from(`synthetic scratch input: ${file}\n`),
    ]),
  );
  const generatedOctane = Buffer.from('synthetic scratch Octane output\n');
  const generatedPlugin = pluginChanged
    ? Buffer.from('synthetic changed plugin output\n')
    : fixtureBytes(files, patches[1]);
  stageFiles(cwd, files);
  const runtimePair = Object.fromEntries(
    ['octane', '@octanejs/rspack-plugin'].map((name, index) => [
      name,
      { patchPath: patches[index], licenseSha256: 'fixture-license' },
    ]),
  );
  const owningInputs = {
    source: { commit: 'synthetic-source' },
    sourceIntegrity: 'synthetic-integrity',
    packages: [
      { name: 'octane', version: '0.20.0' },
      { name: '@octanejs/rspack-plugin', version: '0.2.12' },
    ],
    runtimePair,
    dependencyDirectory: path.join(cwd, correctionDirectory, candidate),
    patches: sourcePatchOrder.map(file => path.join(cwd, file)),
  };
  fs.writeFileSync(
    path.join(cwd, correctionDirectory, 'qualify-runtime.mjs'),
    `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
export const octane20RuntimeInputs = () => (${JSON.stringify(owningInputs)});
export const assertSameBytes = (actual, expected, label) =>
  assert(actual.equals(expected), label);
export async function qualifyRuntimePair(options) {
  fs.writeFileSync(${JSON.stringify(call)}, JSON.stringify({
    ...options, pnpm: process.env.PNPM_BINARY,
  }));
  const patches = ${JSON.stringify({
    [patches[0]]: generatedOctane.toString('base64'),
    [patches[1]]: generatedPlugin.toString('base64'),
  })};
  for (const [file, bytes] of Object.entries(patches)) {
    const output = path.join(options.patchOutputDirectory, file);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, Buffer.from(bytes, 'base64'));
  }
}
`,
  );
  fs.mkdirSync(bin);
  fs.writeFileSync(pnpm, `#!/usr/bin/env bash\necho ${pnpmVersion}\n`, {
    mode: 0o755,
  });
  fs.writeFileSync(
    path.join(bin, 'mise'),
    `#!/usr/bin/env bash\necho ${pnpm}\n`,
    { mode: 0o755 },
  );
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const result = runBash(scriptOf(stepNamed(names.qualify)), {
    cwd,
    env: {
      PATH: `${bin}${path.delimiter}${baseEnv.PATH}`,
      RUNNER_TEMP: cwd,
      OCTANE_CANDIDATE: selected,
    },
  });
  assert.equal(fs.existsSync(path.join(cwd, 'injected')), false);
  for (const [file, bytes] of Object.entries(files))
    assert.equal(
      sha256(fs.readFileSync(path.join(cwd, file))),
      sha256(
        result.status === 0 && file === patches[0] ? generatedOctane : bytes,
      ),
      file,
    );
  assert.deepEqual(
    fs.readdirSync(cwd).filter(name => name.startsWith('runtime-qualify-')),
    [],
    'The shell trap must clean its owned qualification and patch output',
  );
  return {
    result,
    baseEnv,
    cwd,
    files,
    generatedOctane,
    owningInputs,
    pnpm,
    call: fs.existsSync(call)
      ? JSON.parse(fs.readFileSync(call, 'utf8'))
      : undefined,
  };
}

test('manual qualifier uses the owning CSS source exactly once and confines both generated patches', t => {
  const { result, call, cwd, files, generatedOctane, owningInputs, pnpm } =
    runQualifyStep(t);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(call.inputs, owningInputs);
  assert.equal(call.writePatch, true);
  assert.equal(call.pnpm, pnpm);
  assert(path.isAbsolute(call.patchOutputDirectory));
  assert.equal(
    path.dirname(call.work),
    path.dirname(call.patchOutputDirectory),
  );
  assert.notEqual(call.work, call.patchOutputDirectory);
  assert.notEqual(call.patchOutputDirectory, cwd);
  assert.deepEqual(
    fs.readFileSync(path.join(cwd, patches[0])),
    generatedOctane,
  );
  assert.notEqual(
    sha256(generatedOctane),
    sha256(fixtureBytes(files, patches[0])),
  );
  assert.deepEqual(fs.readdirSync(path.join(cwd, 'patches')).sort(), [
    '@octanejs__rspack-plugin@0.2.12.patch',
    'octane@0.20.0.css-properties.patch',
  ]);
});

test('a changed generated plugin preserves the current Octane patch', t => {
  const { result, cwd, call, files } = runQualifyStep(t, {
    pluginChanged: true,
  });
  assert.notEqual(result.status, 0);
  assert(call, 'The owning qualifier ran before the plugin equality gate');
  assert.match(result.stderr, /must not change the Rspack plugin patch/u);
  assert.deepEqual(
    fs.readFileSync(path.join(cwd, patches[0])),
    files[patches[0]],
  );
});

test('an unreviewed pnpm cannot start qualification or replace a patch', t => {
  const { result, cwd, call, files } = runQualifyStep(t, {
    pnpmVersion: '12.21.0',
  });
  assert.notEqual(result.status, 0);
  assert.equal(call, undefined);
  assert.deepEqual(
    fs.readFileSync(path.join(cwd, patches[0])),
    files[patches[0]],
  );
});

test('manual qualifier rejects legacy, moving and injected candidates before starting', t => {
  for (const selected of rejectedCandidates) {
    const { result, call, cwd, files } = runQualifyStep(t, { selected });
    assert.notEqual(result.status, 0, selected);
    assert.equal(call, undefined, selected);
    assert.deepEqual(
      fs.readFileSync(path.join(cwd, patches[0])),
      files[patches[0]],
      selected,
    );
  }
});

test('manual qualifier uses the reviewed pnpm without a separate install or build shortcut', () => {
  const qualify = stepNamed(names.qualify);
  assert.equal(qualify['if'], manualCondition);
  assert.equal(qualify['continue-on-error'], undefined);
  assert.match(
    scriptOf(qualify),
    /pnpm_binary="\$\(mise which pnpm --tool pnpm@12\.31\.0\)"/u,
  );
  assert.match(scriptOf(qualify), /\/\*\)/u);
  assert.match(
    scriptOf(qualify),
    /if \[ "\$\("\$pnpm_binary" --version\)" != 12\.31\.0 \]/u,
  );
  assert.match(
    scriptOf(qualify),
    /owned="\$\(mktemp -d "\$RUNNER_TEMP\/runtime-qualify-XXXXXX"\)"/u,
  );
  assert.match(
    scriptOf(qualify),
    /OWNED_TEMP_DIR="\$owned" PNPM_BINARY="\$pnpm_binary"/u,
  );
  assert.doesNotMatch(scriptOf(qualify), /pnpm\s+(install|run|build|test)\b/u);
  assert.equal(
    stepNames.indexOf(names.qualify),
    stepNames.indexOf('Test native compatibility') + 1,
  );
  const pinned = /^pnpm\s*=\s*"([^"]+)"/mu;
  const mise = fs.readFileSync(new URL('.mise.toml', root), 'utf8');
  assert.equal(pinned.exec(mise)?.[1], '12.31.0');
});

test('receipt and upload run only after a successful opted-in manual qualifier', () => {
  for (const name of [names.receipt, names.upload]) {
    const step = stepNamed(name);
    assert.equal(step['if'], `success() && ${manualCondition}`, name);
    assert.equal(step['continue-on-error'], undefined, name);
  }
});

test('upload is immutable, pinned, bound to the run and checkout SHA, and publishes nothing', () => {
  const upload = stepNamed(names.upload);
  const options = mapping(upload['with']);
  assert.equal(upload['uses'], uploadPin);
  assert.equal(
    options['name'],
    [
      'runtime-patch-handoff',
      expression('github.run_id'),
      expression('github.run_attempt'),
      expression('github.sha'),
    ].join('-'),
  );
  assert.equal(options['path'], `${expression('runner.temp')}/runtime-handoff`);
  assert.equal(options['if-no-files-found'], 'error');
  assert.doesNotMatch(
    JSON.stringify(newSteps),
    /npm publish|pnpm publish|secrets\.|id-token|actions\/cache\/save|contents: write|gh release/u,
  );
});

/** @param {string} cwd @param {Record<string, Buffer>} files */
function stageFiles(cwd, files) {
  for (const [file, bytes] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), bytes);
  }
}

/** Stage the new receipt after executing the synthetic scratch qualifier step.
 * @param {import('node:test').TestContext} t
 * @param {string} [selected]
 * @param {NodeJS.ProcessEnv} [env]
 */
function runReceipt(t, selected = candidate, env = {}) {
  const qualification = runQualifyStep(t);
  assert.equal(qualification.result.status, 0, qualification.result.stderr);
  const { cwd } = qualification;
  /** @type {Record<string, Buffer>} */
  const files = {
    ...qualification.files,
    [patches[0]]: qualification.generatedOctane,
  };
  const handoff = path.join(cwd, 'handoff');
  const result = runBash(scriptOf(stepNamed(names.receipt)), {
    cwd,
    env: {
      ...qualification.baseEnv,
      HANDOFF_DIR: handoff,
      OCTANE_CANDIDATE: selected,
      SOURCE_SHA: 'a'.repeat(40),
      RUN_ID: '42',
      RUN_ATTEMPT: '3',
      PNPM_VERSION: '12.31.0',
      MISE_VERSION: '2026.11.8',
      ...env,
    },
  });
  assert.equal(fs.existsSync(path.join(cwd, 'injected')), false);
  for (const [file, bytes] of Object.entries(files))
    assert.equal(
      sha256(fs.readFileSync(path.join(cwd, file))),
      sha256(bytes),
      file,
    );
  return { result, files, handoff };
}

test('receipt binds the checkout SHA, run identity, toolchain and every staged file digest', t => {
  const { SOURCE_SHA, RUN_ID, RUN_ATTEMPT, PNPM_VERSION, MISE_VERSION } =
    mapping(stepNamed(names.receipt)['env']);
  assert.equal(SOURCE_SHA, expression('github.sha'));
  assert.equal(RUN_ID, expression('github.run_id'));
  assert.equal(RUN_ATTEMPT, expression('github.run_attempt'));
  assert.equal(PNPM_VERSION, '12.31.0');
  assert.equal(MISE_VERSION, '2026.11.8');
  const { result, files, handoff } = runReceipt(t);
  assert.equal(result.status, 0, result.stderr);
  /** @param {string} file */
  const describe = file => {
    const bytes = fixtureBytes(files, file);
    return { path: file, bytes: bytes.length, sha256: sha256(bytes) };
  };
  const body = JSON.parse(
    fs.readFileSync(path.join(handoff, 'receipt.json'), 'utf8'),
  );
  assert.equal(body.schema, 'runtime-patch-handoff/v1');
  assert.equal(body.candidate, candidate);
  assert.equal(body.sourceSha, 'a'.repeat(40));
  assert.deepEqual(body.run, { id: '42', attempt: '3' });
  assert.deepEqual(body.toolchain, {
    node: process.versions.node,
    pnpm: '12.31.0',
    mise: '2026.11.8',
  });
  assert.deepEqual(body.patches, patches.map(describe));
  assert.deepEqual(body.inputs, inputs.map(describe));
  // The handoff carries the actual inputs and outputs, not only their digests.
  for (const file of [...inputs, ...patches])
    assert.deepEqual(
      fs.readFileSync(path.join(handoff, file)),
      files[file],
      file,
    );
});

test('accepted handoff 44296887336 remains immutable data with its own original paths and digests', () => {
  /** @typedef {{path:string,bytes:number,sha256:string}} Digest */
  /** @type {{run: {id:string,attempt:string},toolchain:{node:string,pnpm:string,mise:string},patches:Digest[],inputs:Digest[]}} */
  const expected = JSON.parse(
    fs.readFileSync(
      new URL(
        `${correctionDirectory}/octane-0.20.0/runtime-handoff.json`,
        root,
      ),
      'utf8',
    ),
  );
  assert.deepEqual(expected.run, { id: '44296887336', attempt: '1' });
  assert.deepEqual(expected.toolchain, {
    node: '26.13.1',
    pnpm: '12.21.0',
    mise: '2026.11.8',
  });
  assert.deepEqual(
    expected.patches.map(({ sha256 }) => sha256),
    [
      'b81dfd366a14935b0a90f449916a8434d2c398f007dcdafcc6a0911235491493',
      'bd448e034c50f526e9a580e4595ab73417cf19273ddf9fc1254cdfe71b51fcfb',
    ],
  );
  assert.deepEqual(
    expected.patches.map(file => file.path),
    historicalPatches,
  );
  assert.deepEqual(
    expected.inputs.map(file => file.path),
    inputs.slice(0, -1),
  );
  for (const file of [...expected.inputs, ...expected.patches]) {
    const bytes = fs.readFileSync(new URL(file.path, root));
    assert.equal(bytes.length, file.bytes, file.path);
    assert.equal(sha256(bytes), file.sha256, file.path);
  }
});

test('receipt rejects legacy, moving and injected candidates without writing a handoff', t => {
  for (const selected of rejectedCandidates) {
    const { result, handoff } = runReceipt(t, selected);
    assert.notEqual(result.status, 0, selected);
    assert.equal(fs.existsSync(handoff), false, selected);
  }
});

test('the native framework contracts job runs this schema test', () => {
  const controls = stepNamed('Test renderer acceptance controls');
  assert.match(
    scriptOf(controls),
    /scripts\/ci\/__tests__\/native-runtime-handoff\.test\.mjs/u,
  );
});

test('the native compatibility workflow keeps read-only permissions and the strict aggregate', () => {
  assert.deepEqual(workflow['permissions'], {
    actions: 'read',
    contents: 'read',
  });
  assert.equal(job['permissions'], undefined);
  assert.equal(job['timeout-minutes'], 90);
  assert.deepEqual(mapping(jobs['native-compatibility'])['needs'], [
    'native-framework-contracts',
    'pack-candidate',
  ]);
});
