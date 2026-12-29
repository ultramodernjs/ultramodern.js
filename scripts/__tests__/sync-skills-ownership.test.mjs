import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const source = new URL('../sync-skills.mjs', import.meta.url);

/** @param {import('node:test').TestContext} t */
function mirrorFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-skills-ownership-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const cli = path.join(root, 'scripts/sync-skills.mjs');
  const skill = path.join(root, 'scripts/skills/available');
  fs.mkdirSync(skill, { recursive: true });
  fs.copyFileSync(source, cli);
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# Available\n');
  return {
    root,
    /** @param {...string} args */
    sync: (...args) =>
      execFileSync(process.execPath, [cli, ...args], { cwd: root }),
  };
}

test('cleanup preserves a dangling link that only normalizes to a managed path', t => {
  const { root, sync } = mirrorFixture(t);
  const mirrors = path.join(root, '.agents/skills');
  fs.mkdirSync(mirrors, { recursive: true });
  const foreign = path.join(mirrors, 'foreign');
  const foreignTarget = '../../scripts/skills/missing/../foreign';
  fs.symlinkSync(foreignTarget, foreign);

  sync('--target=codex');

  assert.equal(fs.readlinkSync(foreign), foreignTarget);
});

test('sync does not write through a user-owned host or skills directory link', t => {
  const { root, sync } = mirrorFixture(t);
  const personal = path.join(root, 'personal');
  const personalSkills = path.join(personal, 'skills');
  fs.mkdirSync(personalSkills, { recursive: true });
  for (const dir of [personal, personalSkills]) {
    fs.symlinkSync('../../scripts/skills/retired', path.join(dir, 'retired'));
  }
  fs.symlinkSync('personal', path.join(root, '.agents'));
  fs.mkdirSync(path.join(root, '.cursor'));
  fs.symlinkSync('../personal', path.join(root, '.cursor/skills'));

  sync();

  assert.deepEqual(fs.readdirSync(personal).sort(), ['retired', 'skills']);
  assert.deepEqual(fs.readdirSync(personalSkills), ['retired']);
  assert.equal(
    fs.readlinkSync(path.join(root, '.claude/skills/available')),
    '../../scripts/skills/available',
  );
});

test('dry-run and sync agree on a case-only skill rename', t => {
  const { root, sync } = mirrorFixture(t);
  const source = path.join(root, 'scripts/skills');
  fs.renameSync(path.join(source, 'available'), path.join(source, 'Available'));
  sync('--target=codex');
  fs.renameSync(path.join(source, 'Available'), path.join(source, 'available'));
  const mirrors = path.join(root, '.agents/skills');

  const preview = sync('--target=codex', '--dry-run').toString();
  assert.deepEqual(fs.readdirSync(mirrors), ['Available']);
  assert.ok(
    preview.includes(
      `remove retired mirror: ${path.join('.agents', 'skills', 'Available')}`,
    ),
  );
  assert.ok(
    preview.includes(`${path.join('.agents', 'skills', 'available')} ->`),
  );
  sync('--target=codex');
  assert.deepEqual(fs.readdirSync(mirrors), ['available']);
  assert.equal(
    fs.realpathSync(path.join(mirrors, 'available')),
    fs.realpathSync(path.join(source, 'available')),
  );
});
