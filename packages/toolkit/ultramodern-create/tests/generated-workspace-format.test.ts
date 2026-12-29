import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { formatGeneratedWorkspaceFiles } from '../src/ultramodern-workspace/fs-io';
import {
  createWorkspace,
  linkWorkspaceFormatterDependencies,
} from './helpers/workspace-kit';

const packageRoot = path.resolve(__dirname, '..');
// Resolve Oxfmt through Ultracite's installed peer dependency graph.
const oxfmtPackageJsonPath = createRequire(
  path.join(
    fs.realpathSync(path.join(packageRoot, 'node_modules/ultracite')),
    'package.json',
  ),
).resolve('oxfmt/package.json');
const oxfmtCliPath = path.join(
  path.dirname(oxfmtPackageJsonPath),
  (
    JSON.parse(fs.readFileSync(oxfmtPackageJsonPath, 'utf-8')) as {
      bin: { oxfmt: string };
    }
  ).bin.oxfmt,
);

function runGeneratedFormat(workspaceDir: string, command: string) {
  const [bin, ...args] = command.split(' ');
  assert.equal(bin, 'oxfmt');
  return spawnSync(process.execPath, [oxfmtCliPath, ...args], {
    cwd: workspaceDir,
    encoding: 'utf-8',
    env: {
      ...process.env,
      FORCE_COLOR: '0',
    },
  });
}

function assertFormatStatus(
  result: ReturnType<typeof runGeneratedFormat>,
  expectedStatus: number,
  state: string,
) {
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(
    result.error,
    undefined,
    `${state} failed to execute.\n${output}`,
  );
  assert.equal(result.status, expectedStatus, `${state} failed.\n${output}`);
}

test('generation formats its own docs; format, check and pre-commit preserve consumer Markdown and enforce code style', () =>
  createWorkspace('generated-format', {
    tempPrefix: 'um-generated-format-',
  }).then(({ tempRoot, workspaceDir }) => {
    const relativePath = path.join('packages', 'format-probe.tsx');
    const probePath = path.join(workspaceDir, relativePath);
    const unsortedProbe =
      'export const Probe = () => <div className="p-4 flex items-center">probe</div>;\n';

    try {
      linkWorkspaceFormatterDependencies(workspaceDir);
      const { scripts } = JSON.parse(
        fs.readFileSync(path.join(workspaceDir, 'package.json'), 'utf8'),
      );
      const hook = parseYaml(
        fs.readFileSync(path.join(workspaceDir, 'lefthook.yml'), 'utf8'),
      );
      assert.equal(hook['pre-commit'].commands.format.run, 'pnpm format');
      assert.equal(hook['pre-push'].commands.format.run, 'pnpm format:check');
      const read = (file: string) =>
        fs.readFileSync(path.join(workspaceDir, file), 'utf8');
      const generated = ['README.md', 'AGENTS.md', 'CLAUDE.md'];
      const docs = generated.map(read);
      formatGeneratedWorkspaceFiles(workspaceDir, generated);
      assert.deepEqual(generated.map(read), docs);

      const markdown = '#   Local notes\n\n-   Keep  \n    these lines\n';
      const notes = ['notes.md', 'packages/local.markdown', 'apps/intro.mdx'];
      for (const file of notes)
        fs.writeFileSync(path.join(workspaceDir, file), markdown);
      assertFormatStatus(
        runGeneratedFormat(workspaceDir, scripts['format:check']),
        0,
        'unformatted Markdown',
      );

      fs.writeFileSync(probePath, unsortedProbe, 'utf-8');
      const check = runGeneratedFormat(workspaceDir, scripts['format:check']);
      assertFormatStatus(check, 1, 'unformatted TSX');
      assert.match(`${check.stdout}${check.stderr}`, /format-probe\.tsx/u);
      assertFormatStatus(
        runGeneratedFormat(workspaceDir, scripts.format),
        0,
        'workspace formatter',
      );
      const formattedProbe = read(relativePath);
      assert.notEqual(formattedProbe, unsortedProbe);
      for (const file of notes) assert.equal(read(file), markdown);

      fs.writeFileSync(probePath, unsortedProbe, 'utf-8');
      formatGeneratedWorkspaceFiles(workspaceDir, [relativePath]);
      assert.equal(read(relativePath), formattedProbe);
      assertFormatStatus(
        runGeneratedFormat(workspaceDir, scripts['format:check']),
        0,
        'generation preformat compatibility check',
      );
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }));
