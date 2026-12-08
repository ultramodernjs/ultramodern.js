import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as actual from 'node:module' with { rstest: 'importActual' };
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rs } from '@rstest/core';
import {
  resolveEffectCompilerSelection,
  resolveInstalledEffectCompiler,
  validateConfiguredEffectCompiler,
} from '../../src/build-config/internal-effect-discovery';

// This matrix models the official provider, not the host's owned carrier.
rs.mock('node:module', () => {
  return {
    ...actual,
    createRequire: (from: string | URL) => {
      const require = actual.createRequire(from);
      return Object.assign((id: string) => {
        const exports = require(id);
        return id === '@modern-js/app-tools-extensions/internal-effect-payload'
          ? {
              ...exports,
              resolveOwnedEffectCompiler: () => ({ kind: 'absent' }),
            }
          : exports;
      }, require);
    },
  };
});

rs.mock('node:child_process', () => ({ execFileSync: rs.fn() }));

const effectVersion = '0.74.2';
const nativeCommit = '2bd066d87f5bafd315be9f40889d0a60b9e58e0b';
const nativeName = `@typescript/typescript-${process.platform}-${process.arch}`;
const effectName = `@effect/tsgo-${process.platform}-${process.arch}`;
const binaryName = process.platform === 'win32' ? 'tsc.exe' : 'tsc';

function writeFile(filename: string, content: string): void {
  mkdirSync(dirname(filename), { recursive: true });
  writeFileSync(filename, content);
}

function writeJson(filename: string, content: unknown): void {
  writeFile(filename, JSON.stringify(content));
}

function fixture() {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'effect-platform-capability-')),
  );
  const provider = join(root, 'node_modules/@effect/tsgo');
  const platform = join(root, 'node_modules', effectName);
  writeJson(join(provider, 'package.json'), {
    name: '@effect/tsgo',
    version: effectVersion,
    bin: { 'effect-tsgo': 'dist/effect-tsgo.cjs' },
  });
  writeFile(
    join(provider, 'dist/effect-tsgo.cjs'),
    'throw new Error("Discovery must not execute the provider CLI");',
  );
  writeJson(join(platform, 'package.json'), {
    name: effectName,
    version: effectVersion,
  });
  const upstream = {
    schemaVersion: 5,
    tags: { typescript: { latest: '7.0.2' } },
    components: {
      typescript: {
        '7.0.2': { gitHead: nativeCommit, provider: 'typescript-go' },
      },
    },
  };
  const metadataPath = join(platform, 'lib/upstream.json');
  writeJson(metadataPath, upstream);
  writeJson(join(root, 'node_modules/typescript/package.json'), {
    name: 'typescript',
    version: '7.0.2',
    gitHead: nativeCommit,
  });
  writeJson(join(root, 'node_modules', nativeName, 'package.json'), {
    name: nativeName,
    version: '7.0.2',
    gitHead: nativeCommit,
  });
  writeFile(
    join(root, 'node_modules', nativeName, 'lib', binaryName),
    'upstream native TypeScript',
  );
  const effectGo = join(platform, 'lib', binaryName);
  writeFile(effectGo, 'Effect-enabled TypeScript-Go');
  return {
    root,
    from: join(root, 'modern.config.ts'),
    metadataPath,
    upstream,
    effectGo,
  };
}

let current: ReturnType<typeof fixture>;
beforeEach(() => {
  current = fixture();
  rs.stubEnv('TSRS_BINARY', '');
  rs.mocked(execFileSync).mockReset();
  rs.mocked(execFileSync).mockReturnValue(
    `Version 7.0.2+effect-tsgo.${effectVersion}`,
  );
});
afterEach(() => {
  rmSync(current.root, { recursive: true, force: true });
  rs.unstubAllEnvs();
  rs.restoreAllMocks();
});

test('ordinary discovery selects official Effect-Go without optional tsrs', () => {
  assert.equal(resolveInstalledEffectCompiler(current.from), current.effectGo);
  assert.equal(rs.mocked(execFileSync).mock.calls.length, 0);
});

test('ordinary discovery does not inspect an unrelated tsrs private platform API', () => {
  const owner = join(current.root, 'node_modules/tsrs');
  writeJson(join(owner, 'package.json'), {
    name: 'tsrs',
    version: '7.1.0-rc.1',
  });
  writeFile(
    join(owner, 'lib/platform.js'),
    'throw new Error("Not a public capability API");',
  );
  rs.stubEnv('TSRS_BINARY', process.execPath);
  assert.equal(resolveInstalledEffectCompiler(current.from), current.effectGo);
  assert.equal(rs.mocked(execFileSync).mock.calls.length, 0);
});

test('strict tsrs discovery requires an owned payload even with official Effect-Go available', () => {
  assert.throws(
    () => resolveInstalledEffectCompiler(current.from, 'tsrs'),
    /owned .*payload.*required/u,
  );
  assert.equal(rs.mocked(execFileSync).mock.calls.length, 0);
});

test.each(['go', 'tsrs'])(
  'strict configured %s requires an owned payload',
  backend => {
    if (backend === 'tsrs')
      rs.mocked(execFileSync).mockReturnValue(
        'Version 7.1.1-rc+effect-tsgo.0.74.2 (tsrs 7.1.0-rc.1, microsoft/TypeScript@752806420946)',
      );
    assert.throws(
      () =>
        validateConfiguredEffectCompiler(
          current.effectGo,
          current.from,
          'tsrs',
        ),
      /owned .*payload.*required/u,
    );
    assert.equal(rs.mocked(execFileSync).mock.calls.length, 0);
  },
);

test('strict selection cannot bypass owned validation with a configured executable', () => {
  assert.throws(
    () =>
      resolveEffectCompilerSelection(current.from, current.effectGo, 'tsrs'),
    /owned .*payload.*required/u,
  );
});

test('ordinary configured foreign tsrs also requires an owned payload', () => {
  rs.mocked(execFileSync).mockReturnValue(
    'Version 7.1.1-rc+effect-tsgo.0.74.2 (tsrs 7.1.0-rc.1, microsoft/TypeScript@752806420946)',
  );
  assert.throws(
    () => validateConfiguredEffectCompiler(current.effectGo, current.from),
    /owned .*payload.*required/u,
  );
});

test('ordinary configured official Effect-Go retains native stamp validation', () => {
  validateConfiguredEffectCompiler(current.effectGo, current.from);
  rs.mocked(execFileSync).mockReturnValue('Version 7.0.2');
  assert.throws(
    () => validateConfiguredEffectCompiler(current.effectGo, current.from),
    /must select an Effect-enabled native compiler/u,
  );
});

test('official Effect-Go metadata mismatch remains fatal', () => {
  current.upstream.components.typescript['7.0.2'].gitHead = '0'.repeat(40);
  writeJson(current.metadataPath, current.upstream);
  assert.throws(
    () => resolveInstalledEffectCompiler(current.from),
    /Effect replacement metadata does not match the selected native TypeScript backend/u,
  );
});
