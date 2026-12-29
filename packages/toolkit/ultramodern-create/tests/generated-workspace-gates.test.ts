import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { initializeGeneratedGitRepository } from '../src/cli/project-setup';
import { shellApp } from '../src/ultramodern-workspace/descriptors';
import { createRootPackageJson } from '../src/ultramodern-workspace/package-json';
import { isRecord } from '../src/ultramodern-workspace/types';
import {
  NODE_VERSION,
  PNPM_VERSION,
} from '../src/ultramodern-workspace/versions';
import { createWorkspace } from './helpers/workspace-kit';

for (const renderer of ['react', 'solid', 'octane'] as const) {
  test(`${renderer} roots pin Node for pnpm scripts and keep hooks opt-in`, () => {
    const root = createRootPackageJson(
      'toolchain',
      { strategy: 'workspace', modernPackageVersion: '0.0.0' },
      [],
      undefined,
      [],
      { ...shellApp, renderer },
    );
    assert(isRecord(root));
    assert.equal(root['packageManager'], `pnpm@${PNPM_VERSION}`);
    assert.deepEqual(root['devEngines'], {
      runtime: { name: 'node', version: NODE_VERSION, onFail: 'download' },
    });
    const scripts = root['scripts'];
    assert(isRecord(scripts));
    assert.equal(
      scripts['postinstall'],
      'ultramodern-create ultramodern skills install --postinstall',
    );
    assert.match(String(scripts['hooks:install']), /lefthook install$/u);
    assert.match(String(scripts['check']), /pnpm format:check/u);
    // Lefthook and the workspace workflow use the same tools on every renderer.
    const dependencies = root['devDependencies'];
    assert(isRecord(dependencies));
    assert.equal(dependencies['@modern-js/code-tools'], 'workspace:*');
    assert.equal(scripts['i18n:boundaries'], 'modern-i18n-check');
    assert.equal(scripts['api:check'], 'modern-api-check');
  });
}

test('generated workspace gates run on pull requests and only default-branch pushes', async () => {
  const { tempRoot, workspaceDir } = await createWorkspace('generated-gates', {
    tempPrefix: 'um-generated-gates-',
  });

  try {
    assert.equal(initializeGeneratedGitRepository(workspaceDir), true);
    const defaultBranch = execFileSync(
      'git',
      ['symbolic-ref', '--short', 'HEAD'],
      { cwd: workspaceDir, encoding: 'utf-8' },
    ).trim();
    const workflow = parseYaml(
      fs.readFileSync(
        path.join(
          workspaceDir,
          '.github/workflows/ultramodern-workspace-gates.yml',
        ),
        'utf-8',
      ),
    );

    assert.deepEqual(workflow.on, {
      push: { branches: [defaultBranch] },
      pull_request: null,
    });
    const gate = workflow.jobs['workspace-gate'];
    assert.ok(
      gate.steps.some(
        (step: { run?: string }) =>
          step.run === 'mise exec -- pnpm install --frozen-lockfile',
      ),
    );
    assert.ok(
      gate.strategy.matrix.include.some(
        (job: { command: string }) => job.command === 'pnpm format:check',
      ),
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
