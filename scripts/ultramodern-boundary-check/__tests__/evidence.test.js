const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  collectLedgerEvidence,
  createDivergenceSnapshot,
  runDivergenceOperation,
  validateDivergenceAllowlist,
  measureRule5Changes,
  parseLedgerEvidenceRows,
  renderLedgerEvidence,
  validateLedgerEvidenceForFile,
} = require('../divergence');
const { scanUpstreamOwnedForkImports } = require('../checker');

const entry = {
  path: 'packages/runtime/src/index.ts',
  owner: 'bleedingdev',
  reason: 'Preserve the native extension seam.',
  dispositions: ['inline-patch'],
};
const document = (entries = [entry]) =>
  `<!-- fork-evidence:v1 -->\n\`\`\`json\n${JSON.stringify({ schemaVersion: 1, entries })}\n\`\`\`\n<!-- /fork-evidence:v1 -->\n<!-- fork-evidence:table -->\n<!-- /fork-evidence:table -->\n`;
const legacy =
  '| Upstream-owned path | Owner | Reason | Disposition |\n| --- | --- | --- | --- |\n' +
  `| \`${entry.path}\` | ${entry.owner} | ${entry.reason} | \`inline-patch\` |\n`;
/**
 * @param {string} root
 * @param {...string} args
 */
const git = (root, ...args) =>
  execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
/** @param {import('node:test').TestContext} t */
const fixture = t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, 'init');
  git(root, 'config', 'user.email', 'fixture@example.test');
  git(root, 'config', 'user.name', 'Fixture');
  /**
   * @param {string} file
   * @param {string} text
   */
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const commit = () => {
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'fixture');
    return git(root, 'rev-parse', 'HEAD');
  };
  return { root, write, commit };
};

const faultableDivergence = () => {
  /**
   * @typedef {{ error: Error } | { status: number, stdout: string, stderr: string }} GitFailure
   * @typedef {(args: readonly string[]) => GitFailure | undefined} GitFault
   * @typedef {import('node:child_process').SpawnSyncOptionsWithStringEncoding} GitOptions
   * @type {{ spawnSync: (command: string, args: readonly string[], options: GitOptions) => GitFailure | import('node:child_process').SpawnSyncReturns<string> }}
   */
  const child = require('node:child_process');
  const filename = require.resolve('../divergence');
  const savedModule = require.cache[filename];
  const savedSpawn = child.spawnSync;
  /** @type {GitFault | undefined} */
  let fault;
  delete require.cache[filename];
  child.spawnSync = (command, args, options) => {
    if (command === 'git') {
      const failure = fault?.(args);
      if (failure !== undefined) return failure;
    }
    return savedSpawn(command, args, options);
  };
  /** @type {typeof import('../divergence')} */
  let api;
  try {
    api = require(filename);
  } finally {
    child.spawnSync = savedSpawn;
    delete require.cache[filename];
    if (savedModule !== undefined) require.cache[filename] = savedModule;
  }
  return {
    ...api,
    /** @param {GitFault | undefined} value */
    setFault: value => {
      fault = value;
    },
  };
};

/** @param {import('node:test').TestContext} t */
const historyFixture = t => {
  const repo = fixture(t);
  repo.write('packages/native/src/index.ts', 'export const native = true;\n');
  const base = repo.commit();
  /** @type {[string, string]} */
  const files = ['packages/native/src/gone.ts', 'packages/native/src/old.ts'];
  for (const file of files) repo.write(file, 'export const value = 1;\n');
  repo.commit();
  fs.rmSync(path.join(repo.root, files[0]));
  git(repo.root, 'mv', files[1], 'packages/native/src/renamed.ts');
  const head = repo.commit();
  return { ...repo, base, head, files };
};
/** @param {{ base: string, files: string[] }} repo */
const snapshotFor = repo =>
  createDivergenceSnapshot({
    baseRef: repo.base,
    upstreamRef: repo.base,
    pathspec: ['packages'],
    files: repo.files.map(file => ({ file, hunks: 1, changedLines: 1 })),
  });

test('deleted and renamed identities require exact paths and matching totals', t => {
  const repo = historyFixture(t);
  const snapshot = snapshotFor(repo);
  /** @param {typeof snapshot} input */
  const validate = input =>
    validateDivergenceAllowlist(input, {
      rootDir: repo.root,
      identityRef: repo.head,
    });
  runDivergenceOperation(() => {
    assert.deepEqual(validate(snapshot), snapshot);
    assert.throws(
      () => validate({ ...snapshot, totalChangedLines: 99 }),
      /mismatch/,
    );
    for (const file of [
      'packages/native/src/Old.ts',
      'packages/native/src/old.ts/nested',
      'packages/native/src',
    ]) {
      const invalid = snapshotFor({ base: repo.base, files: [file] });
      assert.throws(() => validate(invalid), /neither a canonical/);
    }
  });
});

test('a merge can retain a file deleted at provenance without authorizing unknown paths', t => {
  const repo = fixture(t);
  const inherited = 'packages/native/src/inherited.ts';
  const unknown = 'packages/native/src/unknown.ts';
  repo.write('packages/native/src/index.ts', 'export const native = true;\n');
  repo.commit();
  repo.write(inherited, 'export const value = 1;\n');
  const older = repo.commit();
  git(repo.root, 'rm', inherited);
  const base = repo.commit();
  // The target branched before provenance deleted the file and kept its copy.
  git(repo.root, 'checkout', '--detach', older);
  repo.write('packages/native/src/fork.ts', 'export const fork = 1;\n');
  repo.commit();
  git(repo.root, 'merge', '--no-commit', '--no-ff', '-s', 'ours', base);
  const head = repo.commit();
  /** @param {string[]} files */
  const validate = files =>
    validateDivergenceAllowlist(snapshotFor({ base, files }), {
      rootDir: repo.root,
      identityRef: head,
    });
  assert.doesNotThrow(() =>
    validate(['packages/native/src/fork.ts', inherited]),
  );
  assert.throws(() => validate([unknown]), /neither a canonical/);
});

test('moving HEAD back to provenance revokes post-provenance identities immediately', t => {
  const repo = historyFixture(t);
  const snapshot = snapshotFor(repo);
  const validate = () =>
    validateDivergenceAllowlist(snapshot, {
      rootDir: repo.root,
      identityRef: 'HEAD',
    });
  runDivergenceOperation(() => {
    assert.deepEqual(validate(), snapshot);
    git(repo.root, 'checkout', '--detach', repo.base);
    assert.throws(validate, /neither a canonical/);
  });
});

test('divergence operations reject asynchronous callbacks', () => {
  assert.throws(
    () => runDivergenceOperation(() => Promise.resolve()),
    /must be synchronous/,
  );
});

test('failed Git queries fail closed and can be retried within the operation', t => {
  const repo = historyFixture(t);
  const api = faultableDivergence();
  const snapshot = snapshotFor(repo);
  const validate = () =>
    api.validateDivergenceAllowlist(snapshot, {
      rootDir: repo.root,
      identityRef: repo.head,
    });
  for (const kind of ['ancestry', 'history', 'spawn']) {
    api.setFault(args => {
      const matches =
        kind === 'ancestry'
          ? args.includes('merge-base') && args.includes(repo.head)
          : args.includes('log') && args.includes(repo.files[0]);
      if (!matches) return undefined;
      return kind === 'spawn'
        ? { error: new Error('simulated Git spawn failure') }
        : { status: 1, stdout: '', stderr: 'simulated Git query failure' };
    });
    api.runDivergenceOperation(() => {
      assert.throws(
        validate,
        kind === 'ancestry'
          ? /identity target does not incorporate/
          : /simulated Git/,
      );
      api.setFault(undefined);
      assert.deepEqual(validate(), snapshot);
    });
  }
});

test('strict current data rejects Markdown-only, malformed schema and policy smuggling', () => {
  assert.throws(() => parseLedgerEvidenceRows(legacy), /exactly one/);
  for (const update of [
    { path: 'packages/**/index.ts' },
    { path: 'packages/runtime/{a,b}.ts' },
    { owner: '\u200b' },
    { owner: '<!-- hidden -->' },
    { owner: '**<b></b>**' },
    { reason: '****' },
    { reason: 'n/a' },
    { dispositions: ['inline-patch extra'] },
    { dispositions: ['inline-patch', 'inline-patch'] },
    { extra: true },
  ])
    assert.throws(() =>
      parseLedgerEvidenceRows(document([{ ...entry, ...update }])),
    );
  assert.throws(
    () => parseLedgerEvidenceRows(document() + document()),
    /exactly one/,
  );
  assert.throws(
    () =>
      parseLedgerEvidenceRows(
        document().replace('"schemaVersion":1', '"schemaVersion":2'),
      ),
    /schema/,
  );
  const formatted = document([
    { ...entry, reason: ' Preserve  the native\n extension seam. ' },
  ]);
  const [formattedRow] = parseLedgerEvidenceRows(formatted);
  const [originalRow] = parseLedgerEvidenceRows(document());
  assert.ok(formattedRow);
  assert.ok(originalRow);
  assert.equal(formattedRow.key, originalRow.key);
  const rendered = renderLedgerEvidence(
    document([{ ...entry, reason: 'a | <b> `c`' }]),
  );
  assert.match(rendered, /a &#124; c/);
  assert.equal(renderLedgerEvidence(rendered), rendered);
});

test('historical migration does not launder old rows; only one changed semantic row authorizes', t => {
  const { root, write, commit } = fixture(t);
  write('FORK-DIVERGENCE.md', legacy);
  const base = commit();
  write('FORK-DIVERGENCE.md', document());
  let head = commit();
  let evidence = collectLedgerEvidence({
    rootDir: root,
    mergeBaseRef: base,
    headRef: head,
  });
  assert.equal(evidence.rows.length, 0);
  const missing = validateLedgerEvidenceForFile({ evidence, file: entry.path });
  assert.ok(missing !== null);
  assert.match(missing, /requires/);
  const structuredBase = head;
  write(
    'FORK-DIVERGENCE.md',
    document([
      {
        ...entry,
        owner: `_${entry.owner}_`,
        reason: `**${entry.reason}** <!-- no new review -->`,
      },
    ]),
  );
  head = commit();
  for (const mergeBaseRef of [base, structuredBase]) {
    evidence = collectLedgerEvidence({
      rootDir: root,
      mergeBaseRef,
      headRef: head,
    });
    assert.equal(
      evidence.rows.length,
      0,
      'formatting grants no historical or structured evidence rights',
    );
    const unchanged = validateLedgerEvidenceForFile({
      evidence,
      file: entry.path,
    });
    assert.ok(unchanged !== null);
    assert.match(unchanged, /requires/);
  }
  write(
    'FORK-DIVERGENCE.md',
    document([{ ...entry, reason: 'Review the changed implementation.' }]),
  );
  head = commit();
  evidence = collectLedgerEvidence({
    rootDir: root,
    mergeBaseRef: base,
    headRef: head,
  });
  assert.equal(
    validateLedgerEvidenceForFile({ evidence, file: entry.path }),
    null,
  );
  write(
    'FORK-DIVERGENCE.md',
    document([
      { ...entry, reason: 'One reason.' },
      { ...entry, reason: 'Another reason.' },
    ]),
  );
  head = commit();
  evidence = collectLedgerEvidence({
    rootDir: root,
    mergeBaseRef: base,
    headRef: head,
  });
  const ambiguous = validateLedgerEvidenceForFile({
    evidence,
    file: entry.path,
  });
  assert.ok(ambiguous !== null);
  assert.match(ambiguous, /ambiguous/);
});

test('every sidecar is fork-owned, so deleting one (even an empty file) is no Rule 5 change', t => {
  const { root, write, commit } = fixture(t);
  write(entry.path, 'export const value = "native";\n');
  const base = commit();
  write('packages/sidecar/vendored/package.json', '{}\n');
  write('packages/sidecar/vendored/dist/empty.mjs', '');
  const before = commit();
  fs.rmSync(path.join(root, 'packages/sidecar'), { recursive: true });
  const head = commit();
  assert.deepEqual(
    measureRule5Changes({
      rootDir: root,
      auditedBaseRef: base,
      upstreamRef: base,
      mergeBaseRef: before,
      headRef: head,
      pathspec: ['packages'],
    }),
    [],
  );
});

test('import and Rule 5 ownership survive renames; equal metrics do not count as shrink', t => {
  const { root, write, commit } = fixture(t);
  const stable =
    'export const preservedNativeOne = 1;\nexport const preservedNativeTwo = 2;\nexport const preservedNativeThree = 3;\n';
  write(entry.path, stable + 'export const value = "native";\n');
  const base = commit();
  write(entry.path, stable + 'export const value = "fork-a";\n');
  const before = commit();
  write(entry.path, stable + 'export const value = "fork-b";\n');
  let head = commit();
  const changes = () =>
    measureRule5Changes({
      rootDir: root,
      auditedBaseRef: base,
      upstreamRef: base,
      mergeBaseRef: before,
      headRef: head,
      pathspec: ['packages'],
    });
  const [replacement] = changes();
  assert.ok(replacement);
  assert.equal(replacement.genuineShrink, false);
  const renamed = 'packages/runtime/src/renamed.ts';
  git(root, 'mv', entry.path, renamed);
  head = commit();
  const [change] = changes();
  assert.ok(change);
  assert.equal(change.file, entry.path);
  assert.equal(change.renamed, true);
  assert.equal(change.genuineShrink, false);
  write(renamed, stable + 'import "@modern-js/plugin-tanstack";\n');
  const [working] = scanUpstreamOwnedForkImports({
    rootDir: root,
    baseRef: base,
  }).violations;
  assert.ok(working);
  assert.equal(working.file, renamed);
  head = commit();
  const [committed] = scanUpstreamOwnedForkImports({
    rootDir: root,
    baseRef: base,
    headRef: head,
  }).violations;
  assert.ok(committed);
  assert.equal(committed.file, renamed);
});

test('native request ownership preserves policy, alias, unknown-file and symlink rejection', t => {
  const { root, write, commit } = fixture(t);
  const {
    DEFAULT_BASE_REF,
    isNativeCreateRequestPackage,
  } = require('../checker');
  const repository = path.resolve(__dirname, '../../..');
  const packageRoot = 'packages/server/create-request';
  const files = git(
    repository,
    'ls-tree',
    '-r',
    '--name-only',
    DEFAULT_BASE_REF,
    '--',
    `${packageRoot}/src`,
    `${packageRoot}/package.json`,
  ).split('\n');
  for (const file of files)
    write(file, git(repository, 'show', `${DEFAULT_BASE_REF}:${file}`));
  write(entry.path, 'export const native = true;');
  const baseRef = commit();
  for (const file of fs.readdirSync(
    path.join(repository, packageRoot, 'src'),
  )) {
    write(
      `${packageRoot}/src/${file}`,
      fs.readFileSync(path.join(repository, packageRoot, 'src', file), 'utf8'),
    );
  }
  const manifest = fs.readFileSync(
    path.join(repository, packageRoot, 'package.json'),
    'utf8',
  );
  write(`${packageRoot}/package.json`, manifest);
  const check = () => isNativeCreateRequestPackage({ rootDir: root, baseRef });
  assert.equal(check(), true);
  const imports = () =>
    scanUpstreamOwnedForkImports({
      rootDir: root,
      baseRef,
      files: [entry.path],
    });
  write(
    entry.path,
    "export { createRequest } from '@modern-js/create-request';",
  );
  assert.equal(imports().violations.length, 0);
  for (const reference of [
    "import * as request from '@modern-js/create-request';",
    "import('@modern-js/create-request');",
    "import { createRequest } from '@modern-js/create-request/src/node';",
  ]) {
    write(entry.path, reference);
    assert.equal(imports().violations.length, 1);
  }
  const source = `${packageRoot}/src/node.ts`;
  const original = fs.readFileSync(path.join(root, source), 'utf8');
  write(source, original + '\nconst policy = { ["identityBinding"]: true };');
  assert.equal(check(), false);
  write(source, original);
  const aliased = JSON.parse(manifest);
  aliased.dependencies.qs = 'npm:some-fork-policy@1';
  write(`${packageRoot}/package.json`, JSON.stringify(aliased));
  assert.equal(check(), false);
  write(`${packageRoot}/package.json`, manifest);
  write(`${packageRoot}/src/unreviewed.ts`, 'export const policy = true;');
  assert.equal(check(), false);
  fs.rmSync(path.join(root, packageRoot, 'src/unreviewed.ts'));
  fs.rmSync(path.join(root, source));
  fs.symlinkSync('browser.ts', path.join(root, source));
  assert.equal(check(), false);
});
