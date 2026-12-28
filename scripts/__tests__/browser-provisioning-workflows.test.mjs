import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import * as yaml from 'js-yaml';

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function mapping(value) {
  assert.ok(isMapping(value), 'Expected a YAML mapping');
  return value;
}

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const workflowsDir = path.join(repoRoot, '.github/workflows');
const provisioner = 'scripts/lib/browser-provisioning.js';

// Command -> the workspace package whose playwright it launches.
/** @type {[RegExp, string][]} */
const browserCommands = [
  [/\btest:framework(?::prepared)?(?![\w:-])/u, 'tests'],
  [
    /\btest:rstest-adapter(?![\w:-])/u,
    'tests/integration/rstest/basic-app-rstest-browser',
  ],
  [
    /\btest:build-consumers(?![\w:-])/u,
    'tests/integration/ultramodern-sandpack-profile-smoke',
  ],
  // Runs tests/integration suites that launch puppeteer (tests/utils/launchOptions.js).
  [/\bvalidate:superapp-certification(?![\w-])/u, 'tests'],
];

function workflowJobs() {
  return fs
    .readdirSync(workflowsDir)
    .filter(file => /\.ya?ml$/u.test(file))
    .flatMap(file => {
      const workflow = yaml.load(
        fs.readFileSync(path.join(workflowsDir, file), 'utf8'),
      );
      return Object.entries(mapping(mapping(workflow)['jobs'])).map(
        ([id, job]) => {
          const steps = mapping(job)['steps'] ?? [];
          assert.ok(Array.isArray(steps));
          return {
            file,
            id,
            steps: steps.map(mapping),
          };
        },
      );
    });
}

/** @param {string} run */
function provisionedRuntimes(run) {
  if (!run.includes(`node ${provisioner} --install`)) {
    return [];
  }
  return [...run.matchAll(/--runtime\s+(\S+)/gu)].map(match => match[1]);
}

test('each browser-driving package declares the playwright it is provisioned for', () => {
  for (const runtime of new Set(browserCommands.map(([, dir]) => dir))) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(repoRoot, runtime, 'package.json'), 'utf8'),
    );
    assert.ok(
      manifest.dependencies?.playwright ?? manifest.devDependencies?.playwright,
      `${runtime} must depend on playwright directly`,
    );
  }
});

test('browser-driving steps run after the shared provisioner installed their runtime', () => {
  const unchecked = new Set(browserCommands.map(([command]) => command));
  for (const job of workflowJobs()) {
    const provisioned = new Set();
    for (const step of job.steps) {
      const run = typeof step['run'] === 'string' ? step['run'] : '';
      for (const [command, runtime] of browserCommands) {
        if (!command.test(run)) {
          continue;
        }
        unchecked.delete(command);
        assert.ok(
          provisioned.has(runtime),
          `${job.file} job ${job.id} step "${step['name']}" runs ${command.source} before \`node ${provisioner} --install --runtime ${runtime}\``,
        );
      }
      for (const runtime of provisionedRuntimes(run)) {
        provisioned.add(runtime);
      }
    }
  }
  assert.deepEqual([...unchecked], [], 'Unmatched browser commands');
});

test('no workflow installs playwright browsers outside the shared provisioner', () => {
  for (const job of workflowJobs()) {
    for (const step of job.steps) {
      const run = typeof step['run'] === 'string' ? step['run'] : '';
      assert.doesNotMatch(
        run,
        /playwright install|puppeteer.*postinstall/u,
        `${job.file} job ${job.id} step "${step['name']}" provisions browsers itself; use node ${provisioner}`,
      );
    }
  }
});

test('no dependency downloads a browser as an install side effect', () => {
  const workspace = yaml.load(
    fs.readFileSync(path.join(repoRoot, 'pnpm-workspace.yaml'), 'utf8'),
  );
  const allowBuilds = mapping(mapping(workspace)['allowBuilds']);
  for (const name of ['cypress', 'puppeteer']) {
    assert.equal(
      allowBuilds[name],
      false,
      `pnpm-workspace.yaml allowBuilds.${name} must be false: its postinstall downloads a browser outside node_modules, which a restored pnpm side-effects cache silently skips. Provision browsers with node ${provisioner}.`,
    );
  }
});
