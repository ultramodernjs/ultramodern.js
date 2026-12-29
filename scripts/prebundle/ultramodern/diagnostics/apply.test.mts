import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { execaSync } from 'execa';
import fs from 'fs-extra';

test('the CLI binds disjoint shards to audited Git blobs and never reapplies stale coordinates', t => {
  const cwd = fs.mkdtempSync(`${tmpdir()}/diagnostic-edits-`);
  t.after(() => fs.removeSync(cwd));
  const git = (...args: string[]) =>
    execaSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd }).stdout;
  const run = (...args: string[]) =>
    execaSync(process.execPath, [`${import.meta.dirname}/apply.mts`, ...args], {
      cwd,
    }).stdout;
  git('init', '--object-format=sha1', '-q');
  fs.mkdirSync(`${cwd}/src`);
  const files = [
    'src/a.ts',
    'src/b [1].ts',
    'src/c.ts',
    'src/staged.ts',
    'other.ts',
  ];
  const raw = 'bag.count;';
  for (const file of files)
    fs.writeFileSync(`${cwd}/${file}`, `${raw} // ${file}\r\n`);
  git('add', '--', ...files);
  const summary = {
    revision: git('write-tree'),
    errors: files.length,
    warnings: 0,
    advisory: 0,
    missing: 0,
    lost: 0,
    trackedBlockingLocations: files.length,
  };
  fs.mkdirSync(`${cwd}/head`);
  fs.writeJsonSync(`${cwd}/head/summary.json`, summary);
  const lines = files.map(file =>
    JSON.stringify({
      file,
      name: 'sweep/src',
      line: 1,
      column: 5,
      code: 4111,
      severity: 'error',
      external: false,
      message:
        "Property 'count' comes from an index signature, so it must be accessed with ['count'].",
    }),
  );
  fs.writeFileSync(`${cwd}/head/diagnostics.jsonl`, lines.join('\n'));
  fs.appendFileSync(`${cwd}/src/c.ts`, '// concurrent changes');
  const staged = `${cwd}/src/staged.ts`;
  const original = fs.readFileSync(staged, 'utf8');
  fs.writeFileSync(staged, 'export const staged = true;');
  git('add', '--', 'src/staged.ts');
  fs.writeFileSync(staged, original);
  const expected = ['src/a.ts', 'src/b [1].ts'];
  const tree = () =>
    git('hash-object', '--no-filters', '--', ...files).split('\n');
  const before = tree();
  assert.deepEqual(run('head', 'src').split('\n'), expected);
  assert.deepEqual(tree(), before);
  const shards = ['1/2', '2/2'].flatMap(shard =>
    run(`--shard=${shard}`, 'head', 'src').split('\n').filter(Boolean),
  );
  assert.deepEqual(shards.sort(), expected);
  assert.throws(() => run('--write', 'head', '../'), /repo-relative/);
  assert.throws(() => run('--shard=3/2', 'head', 'src'), /Shard/);
  for (const invalid of [
    { missing: 1 },
    { lost: 1 },
    { warnings: 1, errors: files.length - 1 },
    { advisory: 1 },
  ]) {
    fs.writeJsonSync(`${cwd}/head/summary.json`, { ...summary, ...invalid });
    assert.throws(
      () => run('--write', 'head', 'src'),
      /inconsistent diagnostic inventory/,
    );
  }
  fs.writeJsonSync(`${cwd}/head/summary.json`, summary);
  fs.writeFileSync(`${cwd}/head/diagnostics.jsonl`, lines.slice(1).join('\n'));
  assert.throws(
    () => run('--write', 'head', 'src'),
    /inconsistent diagnostic inventory/,
  );
  fs.writeFileSync(
    `${cwd}/head/diagnostics.jsonl`,
    lines.toReversed().join('\n'),
  );
  assert.deepEqual(tree(), before);
  assert.deepEqual(run('--write', 'head', 'src').split('\n'), expected);
  const after = files.map((file, i) =>
    expected.includes(file)
      ? execaSync('git', ['hash-object', '--stdin'], {
          cwd,
          input: `bag['count']; // ${file}\r\n`,
        }).stdout
      : before[i],
  );
  assert.deepEqual(tree(), after);
  assert.equal(run('--write', 'head', 'src'), '');
  assert.deepEqual(tree(), after);
});
