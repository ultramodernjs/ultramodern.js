import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readReleaseManifest } from '../../ultramodern-publish/lib/source-create-proof/release-manifest.mjs';
import { startEphemeralRegistry } from '../../ultramodern-publish/lib/source-create-proof/runtime-proof/registry.mjs';
import {
  assertCohortResolutionProvenance,
  configureAcceptanceWorkspaceGit,
  createAcceptanceRuntimeContext,
  requiredPnpmCommands,
  resolveExactPnpmExecutable,
  snapshotAcceptanceWorkspaceSource,
} from '../published-create-proof/acceptance-profile.mjs';
import {
  createProcessEnv,
  repoRoot,
  runCommand,
} from '../published-create-proof/constants.mjs';
import { assertGeneratedCohort } from '../published-create-proof/package-cohort.mjs';
import {
  createAcceptanceWorkspaceEnv,
  run,
} from '../published-create-proof/process.mjs';
import { configureStaticSite, generateStaticSite } from './fixture.mjs';
import { serveAndVerify } from './serve.mjs';
import { verifyStandalone } from './standalone.mjs';

/**
 * Break an authored route, not a compiled artifact. Neither a CSR fallback
 * nor the previous build's document may turn this into a successful release.
 * @param {string} projectDir
 * @param {{appDir:string, env:NodeJS.ProcessEnv}} context
 */
function rejectFailedPrerender(projectDir, { appDir, env }) {
  const releases = ['node', 'cloudflare'].map(target => {
    const file = path.join(
      appDir,
      '.output',
      target,
      'release/microvertical-release-envelope.json',
    );
    return { file, bytes: fs.readFileSync(file) };
  });
  fs.writeFileSync(
    path.join(appDir, 'src/routes/en/blog/hello/page.tsx'),
    `export default function Post(): never { throw new Error('Cannot render this post'); }\n`,
  );
  snapshotAcceptanceWorkspaceSource(projectDir, env);
  const result = runCommand('pnpm', ['node:build'], {
    cwd: appDir,
    env: createProcessEnv(env),
    stdio: 'pipe',
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.notEqual(result.exitCode, 0, 'Published a failed prerender');
  assert.match(
    `${result.stdout}\n${result.stderr}`,
    /(?:SSG render failed for|Skipping SSG route) \/en\/blog\/hello\b/u,
  );
  for (const { file, bytes } of releases) {
    assert(fs.readFileSync(file).equals(bytes), `Replaced ${file}`);
  }
}

/** @param {string} workDir @param {string} storeDir */
async function verifyCandidate(workDir, storeDir) {
  const release = readReleaseManifest({
    manifestPath: path.join(
      repoRoot,
      '.modern/bleedingdev-publish/manifest.json',
    ),
  });
  assert.equal(release.source.commit, process.env['GITHUB_SHA']);
  const projectDir = path.join(workDir, 'static-workspace');
  const pnpmExecutable = resolveExactPnpmExecutable(
    run,
    release.tools.pnpm,
    process.env,
    workDir,
  );
  const registry = await startEphemeralRegistry({
    release,
    releaseDir: release.artifactRoot,
    rootDir: path.join(workDir, 'registry'),
    storeDir,
    pnpmExecutable,
  });
  try {
    const runtime = createAcceptanceRuntimeContext({
      workDir,
      storeDir,
      expectedPnpmVersion: release.tools.pnpm,
      registryEnv: registry.env,
    });
    const env = createAcceptanceWorkspaceEnv(runtime.env, {
      mode: 'source',
      release,
      registryEnv: registry.env,
    });
    for (const key of Object.keys(process.env)) {
      if (
        /^(?:ULTRAMODERN_(?:PUBLIC_URL_|CLOUDFLARE_|SOURCE_REVISION|ASSET_PREFIX)|MODERN(?:JS_DEPLOY|_ASSET_PREFIX|_PUBLIC_SITE_URL)|VERTICAL_.*_MF_MANIFEST|CLOUDFLARE_|ZE_CI_TOKEN|GIT_)/u.test(
          key,
        )
      )
        env[key] = undefined;
    }
    function install() {
      run('pnpm', requiredPnpmCommands.lockfileOnly, { cwd: projectDir, env });
      run('pnpm', requiredPnpmCommands.install, { cwd: projectDir, env });
      assertGeneratedCohort(projectDir, release);
      assertCohortResolutionProvenance(
        projectDir,
        release,
        registry.registryUrl,
      );
      assert(
        !fs.existsSync(path.join(projectDir, '.git/hooks/pre-commit')),
        'Install enabled hooks without consent',
      );
    }
    generateStaticSite({ projectDir, release, env });
    install();
    // Exactly the first command in the scaffold: no commit, remote URL,
    // deployment credentials or asset prefix. Local outputs are not releases.
    const warnings = path.join(workDir, 'first-build-warnings.log');
    run('pnpm', ['build'], {
      cwd: projectDir,
      env: { ...env, NODE_REDIRECT_WARNINGS: warnings },
    });
    if (fs.existsSync(warnings)) {
      const log = fs.readFileSync(warnings, 'utf8');
      process.stderr.write(log);
      assert.doesNotMatch(log, /\[DEP0155\][^\n]*\beffect\b/u);
    }
    configureAcceptanceWorkspaceGit(projectDir, env);
    const { appDir, writeVariant } = configureStaticSite({
      projectDir,
      release,
    });
    const app = { cwd: appDir, env };
    const context = { appDir, workDir, env };
    assert(!fs.existsSync(path.join(appDir, '.output/node')));
    install();
    snapshotAcceptanceWorkspaceSource(projectDir, env);
    run('pnpm', ['build'], app);
    const promotion = runCommand(
      'pnpm',
      [
        'exec',
        'ultramodern',
        'deploy',
        '--skip-build',
        '--deploy-target',
        'node',
      ],
      {
        cwd: appDir,
        env: createProcessEnv(env),
        stdio: 'pipe',
        encoding: 'utf8',
      },
    );
    assert.notEqual(promotion.exitCode, 0);
    assert.match(
      `${promotion.stdout}\n${promotion.stderr}`,
      /workspace.*promotable/u,
    );
    assert(!fs.existsSync(path.join(appDir, '.output/node')));
    // Serve both siblings *after* the second deploy, in both build orders.
    run('pnpm', ['node:build'], app);
    run('pnpm', ['cloudflare:build'], app);
    await serveAndVerify(context, 'node', 'default');
    await serveAndVerify(context, 'worker', 'default');
    writeVariant({ hydration: 'mixed', htmlHandling: 'none' });
    snapshotAcceptanceWorkspaceSource(projectDir, env);
    run('pnpm', ['cloudflare:build'], app);
    await serveAndVerify(context, 'worker', 'mixed');
    writeVariant({ hydration: 'none', mode: 'assets-only' });
    snapshotAcceptanceWorkspaceSource(projectDir, env);
    run('pnpm', ['cloudflare:build'], app);
    run('pnpm', ['node:build'], app);
    rejectFailedPrerender(projectDir, context);
    await serveAndVerify(context, 'assets-only', 'none');
    await serveAndVerify(context, 'assets-only', 'none', 'custom404');
    await serveAndVerify(context, 'node', 'none');
    verifyStandalone(
      path.join(workDir, 'standalone'),
      release,
      registry.registryUrl,
      env,
    );
  } finally {
    await registry.stop();
  }
}

const temp = process.env['RUNNER_TEMP'];
const store = process.env['PNPM_STORE_PATH'];
assert(temp && path.isAbsolute(temp) && store && path.isAbsolute(store));
const workDir = fs.mkdtempSync(path.join(temp, 'static-site-'));
try {
  await verifyCandidate(workDir, store);
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
