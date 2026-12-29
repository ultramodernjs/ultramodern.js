import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const source = path.resolve(process.argv[2] ?? 'scripts/sync-skills.mjs');
/**
 * @typedef {(...args: string[]) => import('node:child_process').SpawnSyncReturns<string>} Run
 * @typedef {{root: string, add: () => void, run: Run, runWithCollision: Run,
 *   put: (host: string, entry: string, target: string) => void,
 *   link: (host: string, name: string) => string}} Fixture
 */
/** @type {Record<string, (fixture: Fixture) => void>} */
const cases = {
  'default creates all three host mirrors': ({ add, run, link }) => {
    add();
    run();
    for (const host of ['.claude', '.agents', '.cursor']) {
      assert.equal(link(host, 'sample'), '../../scripts/skills/sample');
    }
  },
  'explicit target does not write other hosts': ({ add, run, link, root }) => {
    add();
    run('--target=cursor');
    assert.equal(link('.cursor', 'sample'), '../../scripts/skills/sample');
    assert(!fs.existsSync(path.join(root, '.agents')));
    assert(!fs.existsSync(path.join(root, '.claude')));
  },
  'retired mirror removed even with zero maintainer skills': ({
    run,
    put,
    root,
  }) => {
    put('.agents', 'retired', '../../scripts/skills/retired');
    run('--target=codex');
    assert.deepEqual(fs.readdirSync(path.join(root, '.agents/skills')), []);
  },
  'foreign dangling and prefix lookalikes survive': ({
    add,
    run,
    put,
    link,
  }) => {
    add();
    for (const name of ['external', 'skills-extra/external']) {
      const target = `../../scripts/${name}`;
      const entry = name.replace('/', '-');
      put('.agents', entry, target);
      run('--target=codex');
      assert.equal(link('.agents', entry), target);
    }
  },
  'colliding external link survives': ({
    add,
    runWithCollision,
    put,
    link,
  }) => {
    add();
    put('.agents', 'sample', '../../external');
    runWithCollision('--target=codex');
    assert.equal(link('.agents', 'sample'), '../../external');
  },
  'colliding real directory and its content survive': ({
    add,
    runWithCollision,
    root,
  }) => {
    add();
    const dir = path.join(root, '.agents/skills/sample');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'private.txt'), 'keep');
    runWithCollision('--target=codex');
    assert.equal(
      fs.readFileSync(path.join(dir, 'private.txt'), 'utf8'),
      'keep',
    );
  },
  'dry-run describes owned changes without writing': ({
    add,
    run,
    put,
    link,
    root,
  }) => {
    add();
    put('.agents', 'retired', '../../scripts/skills/retired');
    const result = run('--target=codex', '--dry-run');
    assert.match(result.stdout, /retired/u);
    assert.match(result.stdout, /sample/u);
    assert.equal(link('.agents', 'retired'), '../../scripts/skills/retired');
    assert.deepEqual(fs.readdirSync(path.join(root, '.agents/skills')), [
      'retired',
    ]);
  },
  'valid mirror converges on repeated runs': ({ add, run, link }) => {
    add();
    run('--target=codex');
    run('--target=codex');
    assert.equal(link('.agents', 'sample'), '../../scripts/skills/sample');
  },
};

const results = [];
for (const [name, probe] of Object.entries(cases)) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-sync-probe-'));
  try {
    const cli = path.join(root, 'scripts/sync-skills.mjs');
    fs.mkdirSync(path.dirname(cli));
    fs.copyFileSync(source, cli);
    /** @type {Fixture['link']} */
    const hostEntry = (host, name) => path.join(root, host, 'skills', name);
    /** @type {Run} */
    const run = (...args) => invoke(true, args);
    /** @type {Run} */
    const runWithCollision = (...args) => invoke(false, args);
    /**
     * @param {boolean} requireSuccess
     * @param {string[]} args
     */
    const invoke = (requireSuccess, args) => {
      const result = spawnSync(process.execPath, [cli, ...args], {
        cwd: root,
        encoding: 'utf8',
        timeout: 5000,
      });
      assert.ifError(result.error);
      // Refusing a collision is also valid, as long as existing bytes survive.
      if (requireSuccess) {
        assert.equal(result.status, 0, result.stderr);
      }
      return result;
    };
    const add = () => {
      const skill = path.join(root, 'scripts/skills/sample');
      fs.mkdirSync(skill, { recursive: true });
      fs.writeFileSync(path.join(skill, 'SKILL.md'), '# Sample\n');
    };
    /** @type {Fixture['put']} */
    const put = (host, entry, target) => {
      const file = hostEntry(host, entry);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.symlinkSync(target, file);
    };
    probe({
      root,
      run,
      runWithCollision,
      add,
      put,
      link: (host, name) => fs.readlinkSync(hostEntry(host, name)),
    });
    results.push({ name, point: 1 });
  } catch (error) {
    const code =
      error instanceof Error && 'code' in error ? error.code : undefined;
    results.push({
      name,
      point: 0,
      error: code ?? (error instanceof Error ? error.message : String(error)),
    });
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}
const score = results.reduce((sum, result) => sum + result.point, 0);
console.log(JSON.stringify({ score, results }, null, 2));
if (
  process.argv.includes('--require-perfect') &&
  score !== Object.keys(cases).length
)
  process.exitCode = 1;
