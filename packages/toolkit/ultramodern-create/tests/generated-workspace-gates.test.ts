import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { initializeGeneratedGitRepository } from '../src/cli/project-setup';
import { createWorkspace } from './helpers/workspace-kit';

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
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
