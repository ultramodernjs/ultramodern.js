import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire, findPackageJSON } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL, type URL } from 'node:url';

// Resolve the uncompiled payload helper through this package's actual published
// name. Both output formats must share its CJS identity, including renamed packs.
const owningModuleUrl =
  process.env.MODERN_LIB_FORMAT === 'esm'
    ? import.meta.url
    : pathToFileURL(__filename).href;
const owningManifest = findPackageJSON(owningModuleUrl, owningModuleUrl);
if (!owningManifest)
  throw new Error('Cannot find owning Effect discovery package manifest');
const owningName: unknown = JSON.parse(
  readFileSync(owningManifest, 'utf8'),
).name;
if (typeof owningName !== 'string' || owningName.length === 0)
  throw new Error(
    `Invalid owning Effect discovery package name: ${owningManifest}`,
  );

const {
  resolveOwnedEffectCompiler,
}: typeof import('../../compiler/resolve.cjs') = createRequire(owningModuleUrl)(
  `${owningName}/internal-effect-payload`,
);
export type EffectCompilerSelection =
  | { kind: 'owned'; executable: string }
  | { kind: 'official'; executable: string };

const EFFECT_TSGO_PACKAGE = '@effect/tsgo';
const EFFECT_TSGO_BIN = 'effect-tsgo';
const NATIVE_TYPESCRIPT_PACKAGES = ['typescript', '@typescript/native'];
type PackageJson = {
  name?: string;
  bin?: Record<string, string> | string;
  version?: string;
  gitHead?: string;
};
const failureStages = new WeakMap<object, string>();
export function effectCompilerDiscoveryFailureStage(
  error: unknown,
): string | undefined {
  return error && typeof error === 'object'
    ? failureStages.get(error)
    : undefined;
}

function resolveEffectTsgoPackage(from: string | URL): {
  packageJsonPath: string;
  packageJson: PackageJson;
  cliPath: string;
} {
  const projectRequire = createRequire(from);
  const packageJsonPath = projectRequire.resolve(
    `${EFFECT_TSGO_PACKAGE}/package.json`,
  );
  const packageJson = JSON.parse(
    readFileSync(packageJsonPath, 'utf-8'),
  ) as PackageJson;
  const bin =
    typeof packageJson.bin === 'string'
      ? packageJson.bin
      : packageJson.bin?.[EFFECT_TSGO_BIN];

  if (!bin) {
    throw new Error(
      `Resolved ${EFFECT_TSGO_PACKAGE} package has no ${EFFECT_TSGO_BIN} bin: ${packageJsonPath}`,
    );
  }

  const cliPath = realpathSync(resolve(dirname(packageJsonPath), bin));
  if (!lstatSync(cliPath).isFile())
    throw new Error(`Effect TS-Go CLI is not a regular file: ${cliPath}`);
  return { packageJsonPath, packageJson, cliPath };
}

function isAbsentPackage(
  projectRequire: NodeJS.Require,
  from: string | URL,
  packageName: string,
  error: unknown,
): boolean {
  const filename =
    typeof from === 'string' && !from.startsWith('file:')
      ? from
      : fileURLToPath(from);
  if (
    !(error instanceof Error) ||
    !('code' in error) ||
    error.code !== 'MODULE_NOT_FOUND' ||
    ('path' in error && error.path !== undefined) ||
    error.message.split('\n')[0] !==
      `Cannot find module '${packageName}/package.json'` ||
    !('requireStack' in error) ||
    !Array.isArray(error.requireStack) ||
    error.requireStack[0] !== filename
  ) {
    return false;
  }
  for (const searchDirectory of projectRequire.resolve.paths(packageName) ??
    []) {
    try {
      lstatSync(join(searchDirectory, packageName));
      return false;
    } catch (presenceError) {
      if (
        !(presenceError instanceof Error) ||
        !('code' in presenceError) ||
        !['ENOENT', 'ENOTDIR'].includes(String(presenceError.code))
      ) {
        throw presenceError;
      }
    }
  }
  return true;
}

function resolveNativeTypeScriptPackage(from: string | URL): string {
  const projectRequire = createRequire(from);
  for (const packageName of NATIVE_TYPESCRIPT_PACKAGES) {
    let packageJsonPath: string;
    try {
      packageJsonPath = projectRequire.resolve(`${packageName}/package.json`);
    } catch (error) {
      if (isAbsentPackage(projectRequire, from, packageName, error)) {
        continue;
      }
      throw error;
    }
    const packageJson = JSON.parse(
      readFileSync(packageJsonPath, 'utf-8'),
    ) as PackageJson;
    const major = packageJson.version?.match(
      /^(\d+)\.\d+\.\d+(?:[-+].*)?$/u,
    )?.[1];
    if (!major) {
      throw new Error(
        `Resolved TypeScript package has no valid version: ${packageJsonPath}`,
      );
    }
    if (Number(major) >= 7) {
      return packageJsonPath;
    }
  }
  throw new Error(
    `No native TypeScript backend is installed for ${String(from)}. Install typescript >=7 or @typescript/native.`,
  );
}

function resolveNativeTypeScriptManifest(from: string | URL): string {
  const packageJsonPath = resolveNativeTypeScriptPackage(from);
  const directory = dirname(packageJsonPath);
  // Keep the selected backend bound to its own installation, including the
  // canonical-package precedence used by the provider.
  const discoveryPackage = resolveNativeTypeScriptPackage(
    join(directory, '__ultramodern_effect_backend__.cjs'),
  );
  if (realpathSync(discoveryPackage) !== realpathSync(packageJsonPath)) {
    throw new Error(
      `Effect discovery would select a different native TypeScript installation from ${directory}: ${discoveryPackage}`,
    );
  }
  return packageJsonPath;
}

function readCompilerArtifact(filename: string): string {
  const canonicalPath = realpathSync(filename);
  const stats = lstatSync(canonicalPath);
  if (!stats.isFile())
    throw new Error(`Compiler artifact is not a regular file: ${filename}`);
  if (stats.size === 0)
    throw new Error(`Compiler artifact is empty: ${filename}`);
  return canonicalPath;
}

function compilerVersion(compiler: string): string {
  return execFileSync(compiler, ['--version'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      TSRS_CHECKER_ASSIGNMENT: process.env.TSRS_CHECKER_ASSIGNMENT || 'go',
    },
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
  }).trim();
}

function validateTsrsVersion(
  version: string,
  compiler: string,
  effectVersion: string | undefined,
  tsrsVersion: string,
  typescriptCommit: string,
): void {
  const stamp =
    /\+effect-tsgo\.([\d.]+)\s+\(tsrs ([^,]+), microsoft\/TypeScript@([a-f\d]+)\)$/u.exec(
      version,
    );
  if (
    !stamp ||
    stamp[1] !== effectVersion ||
    stamp[2] !== tsrsVersion ||
    stamp[3].length < 12 ||
    !typescriptCommit.startsWith(stamp[3])
  ) {
    throw new Error(
      `Effect-enabled tsrs matching ${tsrsVersion} and @effect/tsgo@${effectVersion} is required: ${compiler}. Install matching packages or select a matching Effect-enabled candidate with EFFECT_TSGO_BIN.`,
    );
  }
}

/** One selection path for configured, strict API, and ordinary build consumers. */
export function resolveEffectCompilerSelection(
  from: string | URL,
  configuredExecutable?: string,
  requiredBackend?: 'tsrs',
): EffectCompilerSelection {
  const owned = resolveOwnedEffectCompiler({
    from:
      typeof from === 'string' && from.startsWith('file:')
        ? fileURLToPath(from)
        : from,
    configuredExecutable,
  });
  if (owned.kind === 'owned') {
    validateTsrsVersion(
      compilerVersion(owned.executable),
      owned.executable,
      owned.effectVersion,
      owned.tsrsVersion,
      owned.typescriptCommit,
    );
    return owned;
  }
  if (requiredBackend === 'tsrs') {
    throw new Error(
      `An owned Effect tsrs payload is required for ${String(from)}.`,
    );
  }
  return {
    kind: 'official',
    executable: configuredExecutable ?? resolveOfficialEffectCompiler(from),
  };
}

/** Selects a path for callers that do not need the artifact's ownership. */
export function resolveInstalledEffectCompiler(
  from: string | URL,
  requiredBackend?: 'tsrs',
): string {
  return resolveEffectCompilerSelection(from, undefined, requiredBackend)
    .executable;
}

/** Explicit native binaries must still report Effect diagnostics support. */
export function validateConfiguredEffectCompiler(
  compiler: string,
  from: string | URL,
  requiredBackend?: 'tsrs',
): void {
  const owned = resolveOwnedEffectCompiler({
    from:
      typeof from === 'string' && from.startsWith('file:')
        ? fileURLToPath(from)
        : from,
    configuredExecutable: compiler,
  });
  if (owned.kind !== 'owned' && requiredBackend === 'tsrs') {
    throw new Error(
      `An owned Effect tsrs payload is required for ${String(from)}: ${compiler}`,
    );
  }
  const version = compilerVersion(compiler);
  if (owned.kind === 'owned') {
    validateTsrsVersion(
      version,
      compiler,
      owned.effectVersion,
      owned.tsrsVersion,
      owned.typescriptCommit,
    );
    return;
  }
  if (version.includes('(tsrs ')) {
    throw new Error(
      `An owned Effect tsrs payload is required for ${String(from)}: ${compiler}`,
    );
  }
  if (
    !/^Version \d+\.\d+\.\d+[\w.-]*\+effect-tsgo\.\d+\.\d+\.\d+(?:\s|$)/u.test(
      version,
    )
  ) {
    throw new Error(
      `EFFECT_TSGO_BIN must select an Effect-enabled native compiler: ${compiler}`,
    );
  }
}

/** Selects the exact native replacement without invoking the provider CLI. */
function resolveOfficialEffectCompiler(from: string | URL): string {
  let stage = 'Package CLI resolution';
  try {
    const effect = resolveEffectTsgoPackage(from);
    stage = 'Native TypeScript package resolution';
    const typeScriptManifest = resolveNativeTypeScriptManifest(from);
    const typeScript = JSON.parse(
      readFileSync(typeScriptManifest, 'utf8'),
    ) as PackageJson;
    const nativeName = `@typescript/typescript-${process.platform}-${process.arch}`;
    const nativeManifest = createRequire(typeScriptManifest).resolve(
      `${nativeName}/package.json`,
    );
    const native = JSON.parse(
      readFileSync(nativeManifest, 'utf8'),
    ) as PackageJson;
    if (
      native.name !== nativeName ||
      native.version !== typeScript.version ||
      typeof native.version !== 'string' ||
      !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(native.version) ||
      typeof native.gitHead !== 'string' ||
      !/^[a-f\d]{40}$/u.test(native.gitHead) ||
      native.gitHead !== typeScript.gitHead
    ) {
      throw new Error(
        `Native TypeScript platform does not match its selected package: ${nativeManifest}`,
      );
    }
    const binaryName = process.platform === 'win32' ? 'tsc.exe' : 'tsc';
    readCompilerArtifact(join(dirname(nativeManifest), 'lib', binaryName));
    stage = 'Compiler backend lookup';
    const effectName = `@effect/tsgo-${process.platform}-${process.arch}`;
    const effectManifest = createRequire(effect.cliPath).resolve(
      `${effectName}/package.json`,
    );
    const platform = JSON.parse(
      readFileSync(effectManifest, 'utf8'),
    ) as PackageJson;
    if (
      platform.name !== effectName ||
      typeof effect.packageJson.version !== 'string' ||
      platform.version !== effect.packageJson.version
    ) {
      throw new Error(
        `Effect platform does not match its selected provider: ${effectManifest}`,
      );
    }
    const metadataPath = join(dirname(effectManifest), 'lib', 'upstream.json');
    const metadata = JSON.parse(readFileSync(metadataPath, 'utf8')) as {
      schemaVersion?: number;
      tags?: { typescript?: { latest?: string } };
      components?: {
        typescript?: Record<string, { gitHead?: string; provider?: string }>;
      };
    };
    const component = metadata.components?.typescript?.[native.version];
    const latestTypeScript = metadata.tags?.typescript?.latest;
    if (
      metadata.schemaVersion !== 5 ||
      typeof latestTypeScript !== 'string' ||
      component?.provider !== 'typescript-go' ||
      component.gitHead !== native.gitHead
    ) {
      throw new Error(
        `Effect replacement metadata does not match the selected native TypeScript backend: ${metadataPath}`,
      );
    }
    // Same layout rule as @effect/tsgo's getExePath: the latest TypeScript
    // replacement ships in lib/, every other version under artifacts/.
    const compilerDirectory =
      native.version === latestTypeScript
        ? join(dirname(effectManifest), 'lib')
        : join(
            dirname(effectManifest),
            'artifacts',
            'typescript',
            native.version,
          );
    return readCompilerArtifact(join(compilerDirectory, binaryName));
  } catch (error) {
    if (error && typeof error === 'object' && !failureStages.has(error))
      failureStages.set(error, stage);
    throw error;
  }
}
