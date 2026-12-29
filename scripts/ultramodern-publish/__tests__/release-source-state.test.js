// Consumer: publish-bleedingdev.yml clean-source qualification.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { createGitFixture } = require('../../lib/git-fixture');

/** @param {import('node:test').TestContext} t */
const makeRepository = t => {
  const fixture = createGitFixture({ prefix: 'ultramodern-release-source-' });
  t.after(fixture.cleanup);
  fixture.git(['init', '--quiet']);
  fs.writeFileSync(path.join(fixture.repoDir, 'tracked.txt'), 'committed\n');
  fixture.git(['add', 'tracked.txt']);
  fixture.git(['commit', '--quiet', '-m', 'fixture']);
  return fixture;
};

test('release source accepts a clean committed worktree and ignored outputs', async t => {
  const { assertCleanCommittedSource } = await import(
    '../lib/release-source-state.mjs'
  );
  const { git, repoDir: root } = makeRepository(t);

  fs.writeFileSync(path.join(root, '.gitignore'), 'dist/\n');
  git(['add', '.gitignore']);
  git(['commit', '--quiet', '-m', 'ignore build outputs']);
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist/artifact.js'), 'ignored\n');

  assert.doesNotThrow(() => assertCleanCommittedSource(root));
});

test('publication checks support metadata before staging and again on fresh and recovered archives', async t => {
  const { env, git, repoDir: root } = makeRepository(t);
  const fsKit = require('../../lib/fs-kit');
  t.mock.property(fsKit, 'repoRoot', root);
  const {
    createTemplateRequiredFiles,
    trustedPublishRepository,
    trustedPublishRepositoryId,
  } = await import('../lib/prepare-bleedingdev-packages/constants.mjs');
  t.mock.property(process, 'env', {
    ...env,
    GITHUB_ACTIONS: 'false',
    GITHUB_REPOSITORY: trustedPublishRepository,
    GITHUB_REPOSITORY_ID: trustedPublishRepositoryId,
  });
  const { prepareBleedingdevPackages } = await import(
    '../lib/prepare-bleedingdev-packages/workflow.mjs'
  );
  const { parseArgs } = await import('../prepare-bleedingdev-packages.mjs');
  const {
    name,
    ultramodern,
  } = require('../../../packages/toolkit/ultramodern-create/package.json');
  const generator = path.join(root, 'packages/generator');
  fs.writeFileSync(path.join(root, '.gitignore'), '.modern/\n');
  fs.writeFileSync(
    path.join(root, 'pnpm-workspace.yaml'),
    'packages: ["packages/*"]\n',
  );
  fsKit.writeJsonFile(path.join(root, 'packages/create/package.json'), {
    name: '@modern-js/create',
    version: '3.2.0',
  });
  const manifest = { name, version: '1.0.0' };
  const source = path.join(generator, 'package.json');
  fsKit.writeJsonFile(source, manifest);
  fsKit.writeJsonFile(path.join(generator, 'dist/package.json'), manifest);
  for (const file of createTemplateRequiredFiles) {
    const target = path.join(generator, 'dist', file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'fixture\n');
  }
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'stage generator without support metadata']);
  const out = path.join(root, '.modern/bleedingdev-publish');
  /** @param {string} mode */
  const prepare = mode =>
    prepareBleedingdevPackages(
      parseArgs(['--version', '3.2.0-ultramodern.1', '--out', out, mode]),
    );
  await assert.rejects(
    prepare('--publish'),
    /@modern-js\/ultramodern-create: support descriptor required/u,
  );
  assert.equal(fs.existsSync(out), false);

  // pnpm packs dist/package.json, not the now-correct source manifest.
  fsKit.writeJsonFile(source, {
    ...manifest,
    ultramodern,
    publishConfig: { directory: 'dist' },
  });
  git(['commit', '-am', 'restore support metadata only in source']);
  for (const mode of ['--publish', '--publish-existing']) {
    await assert.rejects(
      prepare(mode),
      /@bleedingdev\/modern-js-ultramodern-create: support descriptor required/u,
    );
  }
});

test('release source rejects tracked, staged, and untracked changes', async t => {
  const { assertCleanCommittedSource } = await import(
    '../lib/release-source-state.mjs'
  );

  for (const fixture of [
    {
      label: 'tracked modification',
      /** @param {string} root */
      mutate(root) {
        fs.writeFileSync(path.join(root, 'tracked.txt'), 'modified\n');
      },
      expected: 'tracked.txt',
    },
    {
      label: 'staged deletion',
      /** @param {string} _root @param {ReturnType<typeof makeRepository>['git']} git */
      mutate(_root, git) {
        git(['rm', '--quiet', 'tracked.txt']);
      },
      expected: 'tracked.txt',
    },
    {
      label: 'untracked file',
      /** @param {string} root */
      mutate(root) {
        fs.writeFileSync(path.join(root, 'untracked.txt'), 'untracked\n');
      },
      expected: 'untracked.txt',
    },
  ]) {
    await t.test(fixture.label, t => {
      const { git, repoDir: root } = makeRepository(t);
      fixture.mutate(root, git);

      assert.throws(
        () => assertCleanCommittedSource(root),
        error => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /release source worktree is not clean/i);
          assert.match(error.message, new RegExp(fixture.expected));
          return true;
        },
      );
    });
  }
});

test('release source rejects a repository without a committed HEAD', async t => {
  const { assertCleanCommittedSource } = await import(
    '../lib/release-source-state.mjs'
  );
  const fixture = createGitFixture({
    prefix: 'ultramodern-release-source-unborn-',
  });
  t.after(fixture.cleanup);
  fixture.git(['init', '--quiet']);

  assert.throws(
    () => assertCleanCommittedSource(fixture.repoDir),
    /release source must be a Git repository with a committed HEAD/i,
  );
});

test('release source rejects a clean HEAD that changed during preparation', async t => {
  const { assertCleanCommittedSource } = await import(
    '../lib/release-source-state.mjs'
  );
  const { git, repoDir: root } = makeRepository(t);
  const expectedCommit = assertCleanCommittedSource(root);

  fs.writeFileSync(path.join(root, 'tracked.txt'), 'second commit\n');
  git(['add', 'tracked.txt']);
  git(['commit', '--quiet', '-m', 'advance source']);

  assert.throws(
    () => assertCleanCommittedSource(root, { expectedCommit }),
    /release source HEAD changed during artifact preparation/i,
  );
});

test('release source inspects its cwd even when a git hook exported GIT_DIR', t => {
  const { env, git, repoDir: root } = makeRepository(t);
  const head = git(['rev-parse', 'HEAD']);
  const moduleUrl = pathToFileURL(
    path.join(__dirname, '..', 'lib', 'release-source-state.mjs'),
  ).href;
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { assertCleanCommittedSource } = await import(${JSON.stringify(moduleUrl)});
process.stdout.write(assertCleanCommittedSource(${JSON.stringify(root)}));`,
    ],
    {
      encoding: 'utf8',
      env: {
        ...env,
        GIT_DIR: path.join(root, 'missing-git-dir'),
        GIT_INDEX_FILE: path.join(root, 'missing-index'),
      },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, head);
});
