import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import * as yaml from 'js-yaml';

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {string} name @param {string} id */
function readJob(name, id) {
  const workflow = yaml.load(
    fs.readFileSync(
      new URL(`../../.github/workflows/${name}.yml`, import.meta.url),
      'utf8',
    ),
  );

  assert(isMapping(workflow));
  const jobs = workflow['jobs'];
  assert(isMapping(jobs));
  const job = jobs[id];
  assert(isMapping(job));
  return job;
}

/** @param {string} mode */
function featureSteps(mode) {
  const job =
    mode === 'source'
      ? readJob('ultramodern-release-acceptance', 'renderer-features')
      : readJob('accept-bleedingdev-release', 'accept-published');
  const steps = job['steps'];
  assert(Array.isArray(steps) && steps.every(isMapping));
  const install = steps.find(step => step['id'] === 'renderer-fixed-browser');
  const proof = steps.find(
    step =>
      typeof step['name'] === 'string' &&
      step['name'].includes('installed renderer features'),
  );
  assert(install !== undefined && proof !== undefined);
  const command = proof['run'];
  assert(typeof command === 'string');
  return { steps, install, proof, command };
}

const normalReleaseInputs = {
  producer_artifact_identity: 'run-11-attempt-1',
  diagnostic_producer_run_id: '',
  diagnostic_producer_run_attempt: '',
  diagnostic_bundle_artifact_id: '',
};

// The source lane emits rows for the `seal` job instead of a receipt, so only
// the published lane retains receipt-referenced copies before its upload.
/** @type {[string, string[]][]} */
const scenarios = [
  ['source', ['none', 'stage', 'proof', 'token-leak']],
  ['published', ['none', 'stage', 'proof', 'retain', 'token-leak']],
];
for (const [mode, failures] of scenarios)
  for (const failure of failures)
    test(`${mode} feature command preserves ${failure} result and retires only staged native archives`, t => {
      // Only the shell wiring is executed: fabricated mise commands never qualify archives or a consumer.
      assert(
        process.env['OWNED_TEMP_DIR'],
        'Run filesystem controls through owned-temp-dir',
      );
      const root = fs.mkdtempSync(
        path.join(
          fs.realpathSync(process.env['OWNED_TEMP_DIR']),
          'native-workflow-control-',
        ),
      );
      t.after(() => fs.rmSync(root, { recursive: true }));
      const browserExecutable = path.join(root, 'fixed-chrome');
      fs.writeFileSync(browserExecutable, '#!/bin/sh\nexit 0\n', {
        mode: 0o700,
      });
      const browserCli = path.join(root, 'agent-browser');
      fs.writeFileSync(browserCli, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      const rows = path.join(root, 'rows', 'rows.json');
      const { command } = featureSteps(mode);
      const exercisedCommand =
        failure === 'token-leak'
          ? command.replace('unset NATIVE_ARTIFACT_GITHUB_TOKEN', ':')
          : command;
      if (failure === 'token-leak') assert.notEqual(exercisedCommand, command);
      const child = spawnSync(
        'bash',
        [
          '-e',
          '-o',
          'pipefail',
          '-c',
          `
        mise() {
          case "$4" in
            scripts/ultramodern-renderers/native-federation-inputs.mjs)
              [[ "$GH_TOKEN" == native-control-token ]] || return 88
              mkdir "$OWNED_TEMP_DIR/native-inputs"
              printf 'staged control bytes' > "$OWNED_TEMP_DIR/native-inputs/native-inputs.json"
              if [[ "$FAILURE" == stage ]]; then return 23; fi
              ;;
            scripts/ultramodern-renderers/release.mjs)
              # A proof log that captured its environment is uploaded verbatim.
              mkdir -p "$OWNED_TEMP_DIR/logs"
              env > "$OWNED_TEMP_DIR/logs/feature-environment.log"
              [[ -z "\${GH_TOKEN+x}" && -z "\${NATIVE_ARTIFACT_GITHUB_TOKEN+x}" ]] || return 89
              [[ "$*" == *"--native-inputs $OWNED_TEMP_DIR/native-inputs/native-inputs.json"* ]]
              [[ "$*" == *"--browser-executable $RENDERER_BROWSER_EXECUTABLE"* ]]
              test -f "$OWNED_TEMP_DIR/native-inputs/native-inputs.json"
              printf 'proof invoked' > "$OWNED_TEMP_DIR/proof-evidence.log"
              printf 'non-log proof' > "$OWNED_TEMP_DIR/logs/feature-dev-refresh.receipt.json.observations.json"
              if [[ "$FAILURE" == proof ]]; then return 31; fi
              if [[ "$*" == *"--emit-rows $RENDERER_FEATURE_ROWS"* ]]; then
                mkdir -p "$(dirname "$RENDERER_FEATURE_ROWS")"
                printf 'executed rows' > "$RENDERER_FEATURE_ROWS"
              fi
              ;;
            scripts/ultramodern-renderers/retain-feature-evidence.mjs)
              [[ -z "\${GH_TOKEN+x}" && -z "\${NATIVE_ARTIFACT_GITHUB_TOKEN+x}" ]] || return 89
              test -f "$OWNED_TEMP_DIR/proof-evidence.log"
              if [[ "$FAILURE" == retain ]]; then return 37; fi
              mkdir -p "$OWNED_TEMP_DIR/logs/retained-evidence"
              printf 'retained proof' > "$OWNED_TEMP_DIR/logs/retained-evidence/proof.json"
              ;;
            *) return 90 ;;
          esac
        }
        ${exercisedCommand}
      `,
        ],
        {
          env: {
            ...process.env,
            RUNNER_TEMP: root,
            FAILURE: failure,
            BLEEDINGDEV_RELEASE_MANIFEST: '/control/manifest.json',
            BLEEDINGDEV_RELEASE_DIR: '/control',
            PRODUCER_RUN_IDENTITY: 'control-run',
            NATIVE_ARTIFACT_GITHUB_TOKEN: 'native-control-token',
            RENDERER_FEATURE_ROWS: rows,
            RENDERER_BROWSER_EXECUTABLE: browserExecutable,
            RENDERER_AGENT_BROWSER_EXECUTABLE: browserCli,
            PATH: `${root}${path.delimiter}${process.env['PATH']}`,
          },
          encoding: 'utf8',
        },
      );
      assert.equal(child.error, undefined);
      assert.equal(
        child.status,
        failure === 'stage'
          ? 23
          : failure === 'proof'
            ? 31
            : failure === 'retain'
              ? 37
              : failure === 'token-leak'
                ? 89
                : 0,
        child.stderr,
      );
      // The source lane owns a fixed root so a second job can reconstruct it;
      // the published lane still mktemps one.
      const directory =
        mode === 'source'
          ? 'renderer-features'
          : fs
              .readdirSync(root)
              .find(name => name.startsWith('renderer-features-'));
      assert(directory);
      const featureRoot = path.join(root, directory);
      assert.equal(
        fs.existsSync(path.join(featureRoot, 'native-inputs')),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(featureRoot, 'proof-evidence.log')),
        !['stage', 'token-leak'].includes(failure),
      );
      assert.equal(
        fs.existsSync(
          path.join(featureRoot, 'logs/retained-evidence/proof.json'),
        ),
        mode === 'published' && failure === 'none',
      );
      assert.equal(
        fs.existsSync(rows),
        mode === 'source' && failure === 'none',
      );
      // The source upload is the whole logs root, so non-log evidence survives
      // to `seal` in place and nothing outside that root is carried.
      if (mode === 'source')
        assert.equal(
          fs.existsSync(
            path.join(
              featureRoot,
              'logs/feature-dev-refresh.receipt.json.observations.json',
            ),
          ),
          !['stage', 'token-leak'].includes(failure),
        );
      const leaked = fs
        .readdirSync(featureRoot, { recursive: true, encoding: 'utf8' })
        .map(name => path.join(featureRoot, name))
        .filter(
          file =>
            fs.statSync(file).isFile() &&
            fs.readFileSync(file, 'utf8').includes('native-control-token'),
        );
      assert.equal(
        leaked.length > 0,
        failure === 'token-leak',
        'The artifact token must never reach proof processes or evidence',
      );
    });

for (const mode of ['source', 'published'])
  test(`${mode} installed feature command consumes the fixed browser provisioner's exact output`, () => {
    const { steps, install, proof, command } = featureSteps(mode);
    const provision = install['run'];
    assert(typeof provision === 'string');
    const env = proof['env'];
    assert(isMapping(env));
    assert(
      steps.indexOf(install) < steps.indexOf(proof),
      'Fixed Chrome must be installed before renderer acceptance',
    );
    assert.match(
      provision,
      /node scripts\/ultramodern-renderers\/provision-browser\.mjs/u,
    );
    assert.equal(
      env['RENDERER_BROWSER_EXECUTABLE'],
      `\${{ steps.renderer-fixed-browser.outputs.executable_path }}`,
    );
    assert.match(
      command,
      /--browser-executable "\$RENDERER_BROWSER_EXECUTABLE"/u,
    );
    if (mode === 'source') assert.equal(install['if'], proof['if']);
    const missing = spawnSync(
      'bash',
      [
        '-e',
        '-o',
        'pipefail',
        '-c',
        `
      mktemp() { return 96; }
      mkdir() { return 96; }
      realpath() { return 96; }
      mise() { return 97; }
      ${command}
    `,
      ],
      {
        env: { ...process.env, RENDERER_BROWSER_EXECUTABLE: '' },
        encoding: 'utf8',
      },
    );
    assert.equal(missing.error, undefined);
    assert.equal(
      missing.status,
      1,
      'Empty browser output must fail before work or fallback',
    );
  });

test('npm trusted-publisher jobs retain GitHub-hosted OIDC publication', () => {
  for (const name of ['publish-sidecars', 'publish']) {
    const job = readJob('publish-bleedingdev', name);
    const permissions = job['permissions'];
    assert(isMapping(permissions));
    assert.equal(job['runs-on'], 'ubuntu-24.04');
    assert.equal(permissions['id-token'], 'write');
  }
});

test('the seal leg demands exactly the renderer result its inputs asked for', () => {
  const seal = readJob('ultramodern-release-acceptance', 'seal')['if'];
  assert(typeof seal === 'string');
  // GitHub treats hyphenated job ids as property names, not subtraction.
  const condition = seal
    .replaceAll('needs.accept-release', 'needs["accept-release"]')
    .replaceAll('needs.renderer-features', 'needs["renderer-features"]');
  /** @param {boolean} required @param {string} erp @param {string} renderer @param {Record<string,string>} [overrides] */
  function evaluate(required, erp, renderer, overrides = {}) {
    return runInNewContext(condition, {
      always: () => true,
      cancelled: () => false,
      inputs: {
        ...normalReleaseInputs,
        required_renderer_features: required,
        ...overrides,
      },
      needs: {
        'accept-release': { result: erp },
        'renderer-features': { result: renderer },
      },
    });
  }
  assert.equal(evaluate(true, 'success', 'success'), true);
  assert.equal(evaluate(false, 'success', 'skipped'), true);
  for (const name of Object.keys(normalReleaseInputs).filter(key =>
    key.startsWith('diagnostic_'),
  )) {
    assert.equal(evaluate(true, 'success', 'success', { [name]: '1' }), false);
  }
  /** @type {[boolean,string,string][]} */
  const rejected = [
    [true, 'success', 'skipped'],
    [true, 'success', 'failure'],
    [true, 'success', 'cancelled'],
    [true, 'failure', 'success'],
    [true, 'skipped', 'success'],
    [false, 'success', 'success'],
    [false, 'success', 'failure'],
    [false, 'failure', 'skipped'],
  ];
  for (const [required, erp, renderer] of rejected)
    assert.equal(
      evaluate(required, erp, renderer),
      false,
      `${required} ${erp} ${renderer}`,
    );
});
