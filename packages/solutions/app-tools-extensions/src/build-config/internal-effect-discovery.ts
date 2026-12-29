import {
  accessSync,
  constants,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { URL } from 'node:url';

// @effect/tsgo/lib/getExePath selects Go. The unversioned CLI can silently
// substitute a different tsrs release, which breaks the tsrs/sync protocol.
// Resolve the same versioned artifact as `effect-tsgo tsrs@<version>` directly.
export function resolveOfficialTsrs(from: string | URL) {
  const require = createRequire(from);
  const tsrs = require('tsrs/package.json');
  const effectManifest = require.resolve('@effect/tsgo/package.json');
  const effect = require(effectManifest);
  const platformName = `@effect/tsgo-${process.platform}-${process.arch}`;
  const platformManifest = createRequire(effectManifest).resolve(
    `${platformName}/package.json`,
  );
  const platform = require(platformManifest);
  const root = dirname(platformManifest);
  const upstream = JSON.parse(
    readFileSync(join(root, 'lib/upstream.json'), 'utf8'),
  );
  const component = upstream.components?.tsrs?.[tsrs.version];
  if (
    effect.name !== '@effect/tsgo' ||
    platform.name !== platformName ||
    platform.version !== effect.version ||
    !/^\d+\.\d+\.\d+$/u.test(effect.version) ||
    tsrs.name !== 'tsrs' ||
    !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(tsrs.version) ||
    upstream.schemaVersion !== 5 ||
    upstream.tags?.tsrs?.latest !== tsrs.version ||
    !/^[a-f\d]{40}$/u.test(component?.gitHead) ||
    !/^[a-f\d]{40}$/u.test(component?.typescript?.gitHead) ||
    typeof component.typescript.version !== 'string' ||
    component.typescript.version !== tsrs.tsrs?.typescriptVersion ||
    component.typescript.gitHead !== tsrs.tsrs?.typescriptCommit
  ) {
    throw new Error(
      `@effect/tsgo@${effect.version} requires matching tsrs@${upstream.tags?.tsrs?.latest}; found ${tsrs.version} at ${String(from)}`,
    );
  }
  const directory = join(root, 'artifacts', 'tsrs', tsrs.version);
  const executable = realpathSync(
    join(directory, process.platform === 'win32' ? 'tsrs.exe' : 'tsrs'),
  );
  const binary = statSync(executable);
  if (
    !binary.isFile() ||
    !Boolean(binary.size) ||
    !statSync(join(directory, 'lib.d.ts')).isFile()
  ) {
    throw new Error(
      `Incomplete official Effect tsrs installation: ${directory}`,
    );
  }
  accessSync(executable, constants.X_OK);
  for (const key of ['EFFECT_TSGO_BIN', 'TSRS_BINARY']) {
    const configured = process.env[key]?.trim();
    if (
      configured !== undefined &&
      configured !== '' &&
      realpathSync(configured) !== executable
    ) {
      throw new Error(
        `${key} must select the official Effect tsrs executable: ${executable}`,
      );
    }
  }
  return {
    executable,
    effectVersion: String(effect.version),
    tsrsVersion: String(tsrs.version),
    typescriptVersion: String(component.typescript.version),
    typescriptCommit: String(component.typescript.gitHead),
  };
}
