import { createPnpmDlxArgs } from './package-cohort.mjs';
import { run } from './process.mjs';

/**
 * @param {string} workDir
 * @param {string} projectName
 * @param {Parameters<typeof createPnpmDlxArgs>[0]} createPackage
 * @param {Record<string, string | undefined>} env
 * @param {(...args: Parameters<typeof run>) => void} [runImpl]
 */
function createWorkspace(
  workDir,
  projectName,
  createPackage,
  env,
  runImpl = run,
) {
  runImpl(
    'pnpm',
    createPnpmDlxArgs(createPackage, [projectName, '--lang', 'en'], env),
    {
      cwd: workDir,
      env,
    },
  );
}

/**
 * @param {string} projectDir
 * @param {string} vertical
 * @param {Parameters<typeof createPnpmDlxArgs>[0]} createPackage
 * @param {Record<string, string | undefined>} env
 * @param {(...args: Parameters<typeof run>) => void} [runImpl]
 */
function addVertical(projectDir, vertical, createPackage, env, runImpl = run) {
  runImpl(
    'pnpm',
    createPnpmDlxArgs(
      createPackage,
      [vertical, '--vertical', '--lang', 'en'],
      env,
    ),
    { cwd: projectDir, env },
  );
}

export { addVertical, createWorkspace };
