import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import yaml from '../../packages/toolkit/utils/compiled/js-yaml/index.js';

const readWorkflow = name =>
  yaml.load(
    fs.readFileSync(
      new URL(`../../.github/workflows/${name}.yml`, import.meta.url),
      'utf8',
    ),
  );

const normalReleaseInputs = {
  producer_artifact_identity: 'run-11-attempt-1',
  diagnostic_producer_run_id: '',
  diagnostic_producer_run_attempt: '',
  diagnostic_bundle_artifact_id: '',
};

// The source lane emits rows for the `seal` job instead of a receipt, so only
// the published lane retains receipt-referenced copies before its upload.
for (const [mode, failures] of [
  ['source', ['none', 'stage', 'proof', 'token-leak']],
  ['published', ['none', 'stage', 'proof', 'retain', 'token-leak']],
])
  for (const failure of failures)
    test(`${mode} feature command preserves ${failure} result and retires only staged native archives`, t => {
      // Only the shell wiring is executed: fabricated mise commands never qualify archives or a consumer.
      assert(
        process.env.OWNED_TEMP_DIR,
        'Run filesystem controls through owned-temp-dir',
      );
      const root = fs.mkdtempSync(
        path.join(
          fs.realpathSync(process.env.OWNED_TEMP_DIR),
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
      const job =
        mode === 'source'
          ? readWorkflow('ultramodern-release-acceptance').jobs[
              'renderer-features'
            ]
          : readWorkflow('accept-bleedingdev-release').jobs['accept-published'];
      const command = job.steps.find(step =>
        step.name.includes('installed renderer features'),
      ).run;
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
            PATH: `${root}${path.delimiter}${process.env.PATH}`,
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
      const featureRoot = path.join(
        root,
        mode === 'source'
          ? 'renderer-features'
          : fs
              .readdirSync(root)
              .find(name => name.startsWith('renderer-features-')),
      );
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
        .readdirSync(featureRoot, { recursive: true })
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
    const job =
      mode === 'source'
        ? readWorkflow('ultramodern-release-acceptance').jobs[
            'renderer-features'
          ]
        : readWorkflow('accept-bleedingdev-release').jobs['accept-published'];
    const install = job.steps.findIndex(
      step => step.id === 'renderer-fixed-browser',
    );
    const proof = job.steps.findIndex(step =>
      step.name.includes('installed renderer features'),
    );
    assert(
      install >= 0 && install < proof,
      'Fixed Chrome must be installed before renderer acceptance',
    );
    assert.match(
      job.steps[install].run,
      /node scripts\/ultramodern-renderers\/provision-browser\.mjs/u,
    );
    assert.equal(
      job.steps[proof].env.RENDERER_BROWSER_EXECUTABLE,
      `\${{ steps.renderer-fixed-browser.outputs.executable_path }}`,
    );
    assert.match(
      job.steps[proof].run,
      /--browser-executable "\$RENDERER_BROWSER_EXECUTABLE"/u,
    );
    if (mode === 'source')
      assert.equal(job.steps[install].if, job.steps[proof].if);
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
      ${job.steps[proof].run}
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
  const jobs = readWorkflow('publish-bleedingdev').jobs;
  for (const name of ['publish-sidecars', 'publish']) {
    assert.equal(jobs[name]['runs-on'], 'ubuntu-24.04');
    assert.equal(jobs[name].permissions['id-token'], 'write');
  }
});

test('the seal leg demands exactly the renderer result its inputs asked for', () => {
  const seal = readWorkflow('ultramodern-release-acceptance').jobs.seal;
  // GitHub treats hyphenated job ids as property names, not subtraction.
  const condition = seal.if
    .replaceAll('needs.accept-release', 'needs["accept-release"]')
    .replaceAll('needs.renderer-features', 'needs["renderer-features"]');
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
  for (const [required, erp, renderer] of [
    [true, 'success', 'skipped'],
    [true, 'success', 'failure'],
    [true, 'success', 'cancelled'],
    [true, 'failure', 'success'],
    [true, 'skipped', 'success'],
    [false, 'success', 'success'],
    [false, 'success', 'failure'],
    [false, 'failure', 'skipped'],
  ])
    assert.equal(
      evaluate(required, erp, renderer),
      false,
      `${required} ${erp} ${renderer}`,
    );
});
