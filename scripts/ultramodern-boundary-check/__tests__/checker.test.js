const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  checkForkImportBoundary,
  createAllowlistSnapshot,
  writeAllowlist,
} = require('../checker');
const { createGitFixture } = require('../../lib/git-fixture');

const repoRoot = path.resolve(__dirname, '../../..');

test('loading checker modules and running divergence self-tests needs no parser installation', () => {
  const output = execFileSync(
    process.execPath,
    [
      '-e',
      `
        const Module = require('node:module');
        const load = Module._load;
        Module._load = function (specifier, ...args) {
          if (['@babel/core', 'yaml', 'js-yaml'].includes(specifier)) {
            throw new Error('Parser dependency unavailable: ' + specifier);
          }
          return load.call(this, specifier, ...args);
        };
        require(process.argv[1]);
        require(process.argv[2]);
        process.argv = [process.execPath, process.argv[3], '--self-test'];
        require(process.argv[1]);
      `,
      path.join(__dirname, '../checker.js'),
      path.join(__dirname, '../import-ownership.js'),
      path.join(__dirname, '../check-fork-import-boundary.js'),
    ],
    { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } },
  );
  assert.match(output, /checks passed/);
  assert.doesNotMatch(output, /FAIL/);
});

const makeGitFixture = () => {
  const {
    cleanup,
    git,
    repoDir: rootDir,
  } = createGitFixture({
    prefix: 'modern-fork-boundary-',
  });
  git(['init', '--quiet']);

  const sourceDir = path.join(rootDir, 'packages/runtime/src');
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(
    path.join(sourceDir, 'index.ts'),
    'export const runtimeValue = "upstream";\n',
  );

  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'base']);

  return {
    baseRef: git(['rev-parse', 'HEAD']),
    cleanup,
    git,
    rootDir,
  };
};

/**
 * @param {{
 *   rootDir: string,
 *   baseRef: string,
 *   violations?: { file: string, markers: string[], specifier: string }[],
 * }} options
 */
const writeFixtureAllowlist = ({ rootDir, baseRef, violations = [] }) => {
  const allowlistPath = path.join(rootDir, 'allowlist.json');
  fs.writeFileSync(
    allowlistPath,
    `${JSON.stringify(
      createAllowlistSnapshot({ baseRef, violations }),
      null,
      2,
    )}\n`,
  );
  return allowlistPath;
};

test('detects a new fork-only import in an upstream-owned source file', () => {
  const { rootDir, baseRef, cleanup } = makeGitFixture();

  try {
    const allowlistPath = writeFixtureAllowlist({ rootDir, baseRef });
    fs.writeFileSync(
      path.join(rootDir, 'packages/runtime/src/index.ts'),
      [
        "import tanstackPlugin from '@modern-js/plugin-tanstack';",
        'export const runtimeValue = tanstackPlugin;',
        '',
      ].join('\n'),
    );

    const report = checkForkImportBoundary({
      rootDir,
      baseRef,
      allowlistPath,
    });

    assert.equal(report.ok, false);
    assert.equal(report.added.length, 1);
    assert.deepEqual(report.added[0], {
      file: 'packages/runtime/src/index.ts',
      markers: ['@modern-js/plugin-tanstack'],
      specifier: '@modern-js/plugin-tanstack',
    });
  } finally {
    cleanup();
  }
});

test('ignores package source files that did not exist at the merge-base', () => {
  const { rootDir, baseRef, cleanup, git } = makeGitFixture();

  try {
    const allowlistPath = writeFixtureAllowlist({ rootDir, baseRef });
    fs.writeFileSync(
      path.join(rootDir, 'packages/runtime/src/new-file.ts'),
      "import '@modern-js/plugin-tanstack';\n",
    );
    git(['add', '.']);

    const report = checkForkImportBoundary({
      rootDir,
      baseRef,
      allowlistPath,
    });

    assert.equal(report.ok, true);
    assert.equal(report.added.length, 0);
  } finally {
    cleanup();
  }
});

test('writeAllowlist cannot permit existing governed imports', () => {
  const { rootDir, baseRef, cleanup } = makeGitFixture();

  try {
    fs.writeFileSync(
      path.join(rootDir, 'packages/runtime/src/index.ts'),
      [
        "import { createRequest } from './create-request';",
        'export const runtimeValue = createRequest;',
        '',
      ].join('\n'),
    );

    const allowlistPath = path.join(rootDir, 'allowlist.json');
    const writeReport = writeAllowlist({ rootDir, baseRef, allowlistPath });
    const checkReport = checkForkImportBoundary({
      rootDir,
      baseRef,
      allowlistPath,
    });

    assert.equal(writeReport.violations.length, 1);
    assert.equal(checkReport.ok, false);
    assert.equal(checkReport.added.length, 0);
  } finally {
    cleanup();
  }
});

test('an unresolvable ownership base fails closed instead of reporting clean', () => {
  const { rootDir, baseRef, cleanup } = makeGitFixture();
  try {
    const allowlistPath = writeFixtureAllowlist({ rootDir, baseRef });
    assert.throws(
      () =>
        checkForkImportBoundary({
          rootDir,
          baseRef: 'missing-ref',
          allowlistPath,
        }),
      /ownership base.*does not resolve/,
    );
  } finally {
    cleanup();
  }
});

test('an actual import scan fails closed when its source parser is unavailable', () => {
  const { rootDir, baseRef, cleanup } = makeGitFixture();
  try {
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            '-e',
            `
              const Module = require('node:module');
              const load = Module._load;
              Module._load = function (specifier, ...args) {
                if (specifier === '@babel/core') {
                  throw new Error('Source parser unavailable');
                }
                return load.call(this, specifier, ...args);
              };
              require(process.argv[1]).scanUpstreamOwnedForkImports({
                rootDir: process.argv[2], baseRef: process.argv[3],
              });
            `,
            path.join(__dirname, '../checker.js'),
            rootDir,
            baseRef,
          ],
          { cwd: repoRoot, stdio: 'pipe' },
        ),
      error => {
        assert.ok(error instanceof Error);
        assert.ok('status' in error);
        assert.equal(error.status, 1);
        assert.ok('stderr' in error && Buffer.isBuffer(error.stderr));
        assert.match(error.stderr.toString(), /Source parser unavailable/);
        return true;
      },
    );
  } finally {
    cleanup();
  }
});

test('inherited Git repository redirection cannot empty the import scan', () => {
  const { rootDir, baseRef, cleanup } = makeGitFixture();
  const previous = process.env['GIT_DIR'];
  try {
    const allowlistPath = writeFixtureAllowlist({ rootDir, baseRef });
    fs.writeFileSync(
      path.join(rootDir, 'packages/runtime/src/index.ts'),
      "import '@modern-js/plugin-tanstack';\n",
    );
    process.env['GIT_DIR'] = path.join(rootDir, 'missing-git-directory');
    assert.equal(
      checkForkImportBoundary({ rootDir, baseRef, allowlistPath })
        .currentViolations.length,
      1,
    );
  } finally {
    if (previous === undefined) delete process.env['GIT_DIR'];
    else process.env['GIT_DIR'] = previous;
    cleanup();
  }
});

test('verification CLI drains the complete error to a pipe before exiting', () => {
  const cli = path.join(__dirname, '../check-fork-import-boundary.js');
  // Construct the argument in the child so the test exceeds the pipe buffer,
  // not the OS command line limit.
  const invalidMode = '診断🙂'.repeat(80_000);
  const expected = `[ultramodern-boundary] Unknown --mode ${invalidMode}; expected one of all, imports, divergence, allowlist-governance\n`;
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          '-e',
          `process.argv.push('--mode', '診断🙂'.repeat(80_000));
           require(process.argv[1]);`,
          cli,
        ],
        { cwd: repoRoot, stdio: 'pipe', maxBuffer: 2 * 1024 * 1024 },
      ),
    error => {
      assert.ok(error instanceof Error);
      assert.ok('status' in error && error.status === 1);
      assert.ok('stdout' in error && Buffer.isBuffer(error.stdout));
      assert.equal(error.stdout.length, 0);
      assert.ok('stderr' in error && Buffer.isBuffer(error.stderr));
      assert.equal(error.stderr.length, Buffer.byteLength(expected));
      assert.equal(error.stderr.toString(), expected);
      return true;
    },
  );
});

test('import verification CLI rejects caller-narrowed scope', () => {
  const cli = path.join(
    repoRoot,
    'scripts/ultramodern-boundary-check/check-fork-import-boundary.js',
  );
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [cli, '--mode', 'imports', '--pathspec', 'packages/runtime'],
        { cwd: repoRoot, stdio: 'pipe' },
      ),
    error => {
      assert.ok(error instanceof Error);
      assert.ok('status' in error);
      assert.equal(error.status, 1);
      assert.ok('stderr' in error && Buffer.isBuffer(error.stderr));
      assert.match(
        error.stderr.toString(),
        /is not accepted in verification modes/,
      );
      return true;
    },
  );
});
