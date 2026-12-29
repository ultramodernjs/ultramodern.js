import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import tsgoInvocation from '../lib/tsgo-invocation.js';

const { createTsgoInvocation, resolveTsgoBin } = tsgoInvocation;

/**
 * @typedef {string | Record<string, string>} CompilerBin
 * @param {CompilerBin | undefined} bin
 */
function createTypeScriptFixture(bin, version = '7.1.2') {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'tsgo invocation ')),
  );
  const packageRoot = path.join(root, 'node_modules', 'typescript');
  mkdirSync(path.join(packageRoot, 'bin'), { recursive: true });
  writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({
      name: 'typescript',
      version,
      ...(bin === undefined ? {} : { bin }),
    }),
  );

  return {
    packageRoot,
    requireFrom: createRequire(path.join(root, 'consumer.mjs')),
    root,
  };
}

/** @type {[string, CompilerBin | undefined][]} */
const missingEntries = [
  ['missing bin', undefined],
  ['preview-only bin', { tsgo: './bin/tsgo.js' }],
];
for (const [label, bin] of missingEntries) {
  test(`rejects ${label} instead of inventing a compiler entry`, () => {
    const fixture = createTypeScriptFixture(bin);
    try {
      assert.throws(
        () => resolveTsgoBin({ requireFrom: fixture.requireFrom }),
        /does not expose its tsc CLI/,
      );
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

for (const version of ['7.1.1', '7.1.3']) {
  test(`rejects unsupported compiler ${version}`, () => {
    const fixture = createTypeScriptFixture({ tsc: './bin/tsc.js' }, version);
    try {
      assert.throws(
        () => resolveTsgoBin({ requireFrom: fixture.requireFrom }),
        /Native TypeScript 7\.1\.2 is required/,
      );
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

/** @type {[string, CompilerBin, string][]} */
const compilerEntries = [
  ['string', './bin/compiler.js', 'compiler.js'],
  ['named', { tsc: './bin/tsc.js' }, 'tsc.js'],
];
for (const [label, bin, entry] of compilerEntries) {
  test(`executes the ${label} bin with argv preserved exactly`, () => {
    const fixture = createTypeScriptFixture(bin);
    try {
      const binPath = path.join(fixture.packageRoot, 'bin', entry);
      writeFileSync(
        binPath,
        'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n',
      );
      const args = [
        '-p',
        'C:\\repo with spaces\\config.json',
        'literal&pipe|caret^percent%bang!',
        'quote"value',
        'semi;colon',
      ];
      const invocation = createTsgoInvocation({
        args,
        platform: 'win32',
        requireFrom: fixture.requireFrom,
      });

      const result = spawnSync(invocation.command, invocation.argv, {
        encoding: 'utf8',
        shell: invocation.shell,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), args);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}
