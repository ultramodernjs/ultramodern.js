#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// 维护者内部 skill 放在 scripts/skills/ 下（仓库根 skills/ 是「用户向」分发源，由标准
// `skills` CLI 消费；内部 skill 单独放 scripts/skills/ 避免被对外 CLI 默认发现）。
// 仅含 SKILL.md 的目录会被识别，README.md 等跳过。
const SOURCE_DIR = path.join(REPO_ROOT, 'scripts', 'skills');

const TARGETS = {
  claude: '.claude/skills',
  codex: '.agents/skills',
  cursor: '.cursor/skills',
};

function usage() {
  console.log(`Sync Modern.js maintainer skills into agent tool directories.

Usage:
  node scripts/sync-skills.mjs [--target=claude|codex|cursor|all] [--dry-run]

不带 --target 且在终端运行时，会交互式让你选择目标 Agent 目录；非交互环境默认 all.`);
}

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = {
    target: 'all',
    targetExplicit: false,
    dryRun: false,
  };

  for (const arg of argv.slice(2)) {
    if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    }
    if (arg === '--dry-run') {
      args.dryRun = true;
      continue;
    }
    if (arg.startsWith('--target=')) {
      args.target = arg.slice('--target='.length);
      args.targetExplicit = true;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return args;
}

// 交互式让开发者选择目标 Agent 目录
/** @returns {Promise<string>} */
function promptTarget() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise(resolve => {
    rl.question(
      '把维护者 skill 同步到哪个 Agent 目录？[claude/codex/cursor/all]（默认 all）: ',
      answer => {
        rl.close();
        const choice = answer.trim();
        resolve(choice === '' ? 'all' : choice);
      },
    );
  });
}

/** @param {string} target */
function resolveTargets(target) {
  const names =
    target === 'all'
      ? Object.keys(TARGETS)
      : target
          .split(',')
          .map(name => name.trim())
          .filter(Boolean);
  /**
   * @param {string} name
   * @returns {name is keyof typeof TARGETS}
   */
  const valid = name => Object.hasOwn(TARGETS, name);
  /** @type {(keyof typeof TARGETS)[]} */
  const selected = [];
  const unknown = [];
  for (const name of names) {
    if (valid(name)) selected.push(name);
    else unknown.push(name);
  }

  if (unknown.length > 0) {
    throw new Error(
      `Unknown target: ${unknown.join(', ')}. Expected claude, codex, cursor, or all.`,
    );
  }
  if (names.length === 0) {
    throw new Error('No target selected.');
  }

  return selected;
}

function listSkillDirs() {
  const entries = fs.existsSync(SOURCE_DIR)
    ? fs.readdirSync(SOURCE_DIR, { withFileTypes: true })
    : [];
  return new Set(
    entries
      .filter(
        entry =>
          entry.isDirectory() &&
          fs.existsSync(path.join(SOURCE_DIR, entry.name, 'SKILL.md')),
      )
      .map(entry => entry.name),
  );
}

/**
 * @param {keyof typeof TARGETS} name
 * @param {ReadonlySet<string>} skills
 * @param {boolean} dryRun
 */
function syncTarget(name, skills, dryRun) {
  const relativeRoot = TARGETS[name];
  const root = path.join(REPO_ROOT, relativeRoot);
  const host = fs.lstatSync(path.dirname(root), { throwIfNoEntry: false });
  const target =
    host?.isDirectory() === true
      ? fs.lstatSync(root, { throwIfNoEntry: false })
      : undefined;
  /** @param {string} message */
  const log = message => console.log(`${dryRun ? '[dry-run] ' : ''}${message}`);
  if (
    (host !== undefined && !host.isDirectory()) ||
    (target !== undefined && !target.isDirectory())
  ) {
    log(`skip occupied mirror directory: ${relativeRoot}`);
    return;
  }
  /** @param {string} skill */
  const linkTarget = skill => path.relative(root, path.join(SOURCE_DIR, skill));
  /** @param {import('node:fs').BigIntStats} stat */
  const identity = stat => `${stat.dev}:${stat.ino}`;
  const retired = new Set();
  const remove = [];
  for (const entry of target !== undefined
    ? fs.readdirSync(root, { withFileTypes: true })
    : []) {
    if (!entry.isSymbolicLink() || skills.has(entry.name)) continue;
    const dest = path.join(root, entry.name);
    if (fs.readlinkSync(dest) !== linkTarget(entry.name)) continue;
    retired.add(identity(fs.lstatSync(dest, { bigint: true })));
    remove.push(entry.name);
  }
  /** @type {[string, string][]} */
  const add = [];
  const occupied = [];
  for (const skill of skills) {
    const dest = path.join(root, skill);
    const expected = linkTarget(skill);
    const current = fs.lstatSync(dest, { throwIfNoEntry: false, bigint: true });
    // On a case-insensitive volume a renamed skill can still find the retired
    // link under its old spelling. A multiply linked entry isn't that alias.
    if (
      current !== undefined &&
      !(current.nlink === 1n && retired.has(identity(current)))
    ) {
      if (!current.isSymbolicLink() || fs.readlinkSync(dest) !== expected) {
        occupied.push(skill);
      }
      continue;
    }
    add.push([skill, expected]);
  }
  for (const skill of remove) {
    log(`remove retired mirror: ${path.join(relativeRoot, skill)}`);
    if (!dryRun) fs.unlinkSync(path.join(root, skill));
  }
  for (const skill of occupied) {
    log(`skip occupied destination: ${path.join(relativeRoot, skill)}`);
  }
  for (const [skill, expected] of add) {
    log(`${name}: ${path.join(relativeRoot, skill)} -> ${expected}`);
    if (!dryRun) {
      fs.mkdirSync(root, { recursive: true });
      fs.symlinkSync(expected, path.join(root, skill), 'dir');
    }
  }
}

async function main() {
  const { target, targetExplicit, dryRun } = parseArgs(process.argv);
  // 不带 --target 且在终端里运行 → 交互式选择；否则用默认/显式值
  const chosen =
    !targetExplicit && process.stdin.isTTY ? await promptTarget() : target;
  const targetNames = resolveTargets(chosen);
  const skills = listSkillDirs();

  for (const targetName of targetNames) {
    syncTarget(targetName, skills, dryRun);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
