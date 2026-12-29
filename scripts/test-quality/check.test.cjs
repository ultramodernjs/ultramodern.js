const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');

const check = join(__dirname, 'check.cjs');
const tests = 'packages/example/tests';
const sourceText = `import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const text = readFileSync('../src/service.ts', 'utf8');
assert.match(text, /token/);
`;

/** @param {import('node:test').TestContext} t */
function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'test-quality-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  /** @param {string[]} args */
  const git = (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test Quality');
  git('config', 'user.email', 'test-quality@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', '/dev/null');
  /**
   * @param {string} name
   * @param {string} text
   */
  function write(name, text) {
    const path = join(cwd, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  function commit() {
    git('add', '-A');
    git('commit', '-qm', 'Fixture', '--allow-empty');
    return git('rev-parse', 'HEAD');
  }
  /**
   * @param {string} base
   * @param {0 | 1} status
   */
  function run(base, status) {
    git('add', '-A');
    const result = spawnSync(process.execPath, [check, '--base', base], {
      cwd,
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, status, output);
    return output;
  }
  return { cwd, write, commit, run };
}

/**
 * @param {string} output
 * @param {string} name
 * @param {number} line
 * @param {'source-text' | 'package-version' | 'file-count'} rule
 */
function diagnostic(output, name, line, rule) {
  const prefix = `${name}:${line}: ${rule}: `;
  assert.ok(
    output
      .split('\n')
      .some(row => row.startsWith(prefix) && row.slice(prefix.length).trim()),
    output,
  );
}

test('reports newly introduced source, version and directory-count assertions', t => {
  const repo = repository(t);
  const base = repo.commit();
  repo.write(`${tests}/source.test.ts`, sourceText);
  repo.write(
    `${tests}/version.test.ts`,
    `import { readFileSync } from 'node:fs';
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
expect(pkg.version).toBe('1.2.3');
`,
  );
  repo.write(
    `${tests}/count.test.ts`,
    `import { readdirSync } from 'node:fs';
const files = readdirSync('src').filter(x => x.endsWith('.ts'));
expect(files).toHaveLength(3);
`,
  );
  const output = repo.run(base, 1);
  diagnostic(output, `${tests}/source.test.ts`, 4, 'source-text');
  diagnostic(output, `${tests}/version.test.ts`, 3, 'package-version');
  diagnostic(output, `${tests}/count.test.ts`, 3, 'file-count');
});

test('allows assertions on parsed output, fixture versions and runtime results', t => {
  const repo = repository(t);
  const base = repo.commit();
  repo.write(
    `${tests}/behavior.test.ts`,
    `import { readFileSync } from 'node:fs';
import { render, findMatches } from '../src/service';
const output = JSON.parse(readFileSync('output.json', 'utf8'));
expect(output.status).toBe('ready');
const fixture = JSON.parse(readFileSync('fixtures/package.json', 'utf8'));
expect(render(fixture).version).toBe('1.2.3');
expect(fixture.version).toBe('1.2.3');
const matches = findMatches(['a', 'b', 'c']);
expect(matches).toHaveLength(3);
`,
  );
  repo.run(base, 0);
});

test('ignores historical assertions moved, reformatted, or removed relative to base', t => {
  const repo = repository(t);
  const before = repo.commit();
  const reformatted = `${tests}/reformatted.test.ts`;
  const removed = `${tests}/removed.test.ts`;
  const deleted = `${tests}/deleted.test.ts`;
  const moved = `${tests}/old-name.test.ts`;
  /** @type {[file: string, marker: string][]} */
  const fixtures = [
    [reformatted, 'format'],
    [removed, 'remove'],
    [deleted, 'delete'],
    [moved, 'move'],
  ];
  for (const [file, marker] of fixtures) {
    repo.write(file, `${sourceText}// ${marker}\n`);
  }
  const base = repo.commit();
  diagnostic(repo.run(before, 1), reformatted, 4, 'source-text');
  repo.write(
    reformatted,
    sourceText.replace(
      'assert.match(text, /token/);',
      '\n// Existing assertion\nassert.match( text,\n  /token/ );',
    ),
  );
  repo.write(removed, 'expect(2 + 2).toBe(4);\n');
  rmSync(join(repo.cwd, deleted));
  renameSync(join(repo.cwd, moved), join(repo.cwd, tests, 'new-name.test.ts'));
  repo.run(base, 0);
});
