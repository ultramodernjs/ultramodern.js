import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { compileServerSources as compile } from '../../src/server-compiler';
import {
  createResolvedTsgoConfig,
  getTsgoBinPath,
} from '../../src/server-compiler/tsgo';
import { temporaryDirectory } from '../temporary-directory';

const writeFile = async (file: string, source: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, source);
};
const writeJson = (file: string, value: unknown) =>
  writeFile(file, JSON.stringify(value));

/** A server app whose roots and `paths` mirror a generated Modern.js app. */
const createIsolatedTsExample = async (prefix = 'server-compiler-tsgo-') => {
  const tempRoot = await fs.realpath(await temporaryDirectory(prefix));
  const example = path.join(tempRoot, 'ts-example');
  await writeJson(path.join(example, 'tsconfig.json'), {
    compilerOptions: {
      declaration: false,
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      paths: { '@/*': ['./src/*'], '@shared/*': ['./shared/*'] },
      types: [],
    },
    include: ['src', 'shared', 'server', 'api', 'modern-app-env.d.ts'],
  });
  await writeJson(path.join(example, 'nested/tsconfig.json'), {
    extends: '../tsconfig.json',
  });
  await writeFile(
    path.join(example, 'modern-app-env.d.ts'),
    "declare module '@modern-js/runtime/server' {}\n",
  );
  for (const file of [
    'api/index.ts',
    'shared/index.ts',
    'server/index.ts',
    'src/index.ts',
  ]) {
    await writeFile(path.join(example, file), 'export const value = 1;\n');
  }
  return example;
};

const require = createRequire(import.meta.url);

const createProject = async () =>
  fs.realpath(await temporaryDirectory('server-compiler-tsgo-'));

describe('getTsgoBinPath', () => {
  it('prefers the app-local stable TypeScript 7.1.2 compiler', async () => {
    const tmpDir = await createProject();
    const pkgDir = path.join(tmpDir, 'node_modules/typescript');
    await writeJson(path.join(pkgDir, 'package.json'), {
      name: 'typescript',
      version: '7.1.2',
      exports: { './package.json': './package.json' },
      bin: { tsc: './bin/tsc' },
    });
    await writeFile(path.join(pkgDir, 'bin/tsc'), '// stub\n');

    expect(getTsgoBinPath(tmpDir)).toBe(path.join(pkgDir, 'bin/tsc'));
  });

  it.each(['@typescript/native-preview', '@typescript/native'])(
    'does not select %s instead of the canonical stable package',
    async name => {
      const tmpDir = await createProject();
      const pkgDir = path.join(tmpDir, 'node_modules', name);
      await writeJson(path.join(pkgDir, 'package.json'), {
        name: 'typescript',
        version: '7.1.2',
        exports: { './package.json': './package.json' },
        bin: { tsc: './bin/tsc' },
      });
      await writeFile(path.join(pkgDir, 'bin/tsc'), '// stub\n');

      expect(() => getTsgoBinPath(tmpDir, [tmpDir])).toThrow(
        'Please install "typescript@7.1.2"',
      );
    },
  );

  it('uses the declared stable production compiler when the app has none', async () => {
    const tmpDir = await createProject();
    const binPath = getTsgoBinPath(tmpDir);
    const pkgPath = require.resolve('typescript/package.json');
    const pkg = require(pkgPath);

    expect(pkg.name).toBe('typescript');
    expect(binPath).toBe(path.resolve(path.dirname(pkgPath), pkg.bin.tsc));
    expect(existsSync(binPath)).toBe(true);
  });

  it.each(['5.9.3', '6.0.2', '7.0.0-dev.20260707.2'])(
    'rejects an app-local incompatible compiler %s without falling back',
    async version => {
      const tmpDir = await createProject();
      const pkgDir = path.join(tmpDir, 'node_modules/typescript');
      await writeJson(path.join(pkgDir, 'package.json'), {
        name: 'typescript',
        version,
        bin: { tsc: './bin/tsc' },
      });
      await writeFile(path.join(pkgDir, 'bin/tsc'), '// stub\n');

      expect(() => getTsgoBinPath(tmpDir)).toThrow(
        `requires typescript@7.1.2; found typescript@${version}`,
      );
    },
  );

  it('does not guess an undeclared compiler launcher', async () => {
    const tmpDir = await createProject();
    const pkgDir = path.join(tmpDir, 'node_modules/typescript');
    await writeJson(path.join(pkgDir, 'package.json'), {
      name: 'typescript',
      version: '7.1.2',
      bin: { tsgo: './bin/tsgo.js' },
    });
    await writeFile(path.join(pkgDir, 'bin/tsgo.js'), '// stub\n');

    expect(() => getTsgoBinPath(tmpDir)).toThrow('declares no tsc executable');
  });

  it('rejects a declared compiler launcher that is not present', async () => {
    const tmpDir = await createProject();
    const pkgDir = path.join(tmpDir, 'node_modules/typescript');
    await writeJson(path.join(pkgDir, 'package.json'), {
      name: 'typescript',
      version: '7.1.2',
      bin: { tsc: './bin/tsc' },
    });

    expect(() => getTsgoBinPath(tmpDir)).toThrow('executable is missing');
  });

  it('rejects a compiler launcher outside its declared package owner', async () => {
    const tmpDir = await createProject();
    const pkgDir = path.join(tmpDir, 'node_modules/typescript');
    await writeJson(path.join(pkgDir, 'package.json'), {
      name: 'typescript',
      version: '7.1.2',
      bin: { tsc: '../../outside-tsc' },
    });
    await writeFile(path.join(tmpDir, 'outside-tsc'), '// stub\n');

    expect(() => getTsgoBinPath(tmpDir)).toThrow('outside its package');
  });

  it('throws an actionable error when the stable compiler cannot be resolved', async () => {
    const tmpDir = await createProject();
    expect(() => getTsgoBinPath(tmpDir, [tmpDir])).toThrow(
      'Please install "typescript@7.1.2"',
    );
  });
});

describe('createResolvedTsgoConfig', () => {
  it('bases the resolved config beside the tsconfig, including nested tsconfig paths', async () => {
    const example = await createIsolatedTsExample();
    const nestedDir = path.join(example, 'nested');
    const tsconfigPath = path.join(nestedDir, 'tsconfig.json');
    const sourceDirs = [
      path.join(example, 'shared'),
      path.join(example, 'api'),
      path.join(example, 'server'),
    ];

    const { config, resolvedConfigPath } = await createResolvedTsgoConfig(
      example,
      tsconfigPath,
      sourceDirs,
      getTsgoBinPath(example),
    );

    // The temp config lives beside the tsconfig so the relative `files`
    // emitted by --showConfig keep their base directory.
    expect(path.dirname(resolvedConfigPath)).toBe(nestedDir);
    expect(existsSync(resolvedConfigPath)).toBe(true);

    // `files` are relative to the tsconfig directory and must survive the
    // source-dir filtering even when the tsconfig sits in a subdirectory.
    const resolvedFiles = (config.files ?? []).map(file =>
      path.resolve(nestedDir, file),
    );
    expect(resolvedFiles).toContain(path.join(example, 'api/index.ts'));
    expect(resolvedFiles).toContain(path.join(example, 'shared/index.ts'));
    expect(resolvedFiles).toContain(path.join(example, 'server/index.ts'));
  });

  it.each([
    { name: 'missing', excludeFiles: undefined },
    { name: 'empty', excludeFiles: [] },
  ])(
    'retains declaration roots with $name exclusions',
    async ({ excludeFiles }) => {
      const example = await createIsolatedTsExample();
      const tsconfigPath = path.join(example, 'tsconfig.json');
      const declaration = path.join(example, 'src/client/register.gen.d.ts');

      await writeFile(declaration, 'export interface Client {}\n');
      const { config } = await createResolvedTsgoConfig(
        example,
        tsconfigPath,
        [path.join(example, 'api')],
        getTsgoBinPath(example),
        excludeFiles,
      );
      const resolvedFiles = (config.files ?? []).map(file =>
        path.resolve(example, file),
      );
      expect(resolvedFiles).toContain(declaration);
      expect(resolvedFiles).toContain(
        path.join(example, 'modern-app-env.d.ts'),
      );
      expect(resolvedFiles).toContain(path.join(example, 'api/index.ts'));
    },
  );

  it('excludes only exact root paths when the tsconfig is nested', async () => {
    const example = await createIsolatedTsExample();
    const tsconfigDir = path.join(example, 'nested');
    const excluded = path.join(example, 'src/client/register.gen.d.ts');
    const neighbors = [
      path.join(example, 'src/client/register-extra.gen.d.ts'),
      path.join(example, 'src/another-client/register.gen.d.ts'),
    ];
    for (const file of [excluded, ...neighbors]) {
      await writeFile(file, 'export interface Client {}\n');
    }
    const { config } = await createResolvedTsgoConfig(
      example,
      path.join(tsconfigDir, 'tsconfig.json'),
      [path.join(example, 'api'), path.join(example, 'shared')],
      getTsgoBinPath(example),
      [excluded],
    );
    const resolvedFiles = (config.files ?? []).map(file =>
      path.resolve(tsconfigDir, file),
    );
    expect(resolvedFiles).not.toContain(excluded);
    for (const file of neighbors) expect(resolvedFiles).toContain(file);
    expect(resolvedFiles).toContain(path.join(example, 'api/index.ts'));
    expect(resolvedFiles).toContain(path.join(example, 'shared/index.ts'));
    expect(resolvedFiles).toContain(path.join(example, 'modern-app-env.d.ts'));
  });

  it('emits executable output for concurrent consumers with app build flags', async () => {
    const example = await createIsolatedTsExample(
      'server-compiler-tsgo-consumer-',
    );
    const consumerDir = path.join(example, 'consumer');
    const tsconfigPath = path.join(example, 'tsconfig.consumer.json');

    await writeFile(
      path.join(consumerDir, 'dependency.ts'),
      'export const value = 41;\n',
    );
    await writeFile(
      path.join(consumerDir, 'entry.ts'),
      "import { value } from './dependency.ts';\nexport default value + 1;\n",
    );
    await writeJson(tsconfigPath, {
      compilerOptions: {
        allowImportingTsExtensions: true,
        composite: true,
        declaration: true,
        declarationMap: true,
        emitDeclarationOnly: true,
        incremental: true,
        module: 'preserve',
        moduleResolution: 'Bundler',
        noEmit: true,
      },
      include: ['consumer'],
    });

    const build = (distName: string) =>
      compile(example, { alias: {} } as any, {
        sourceDirs: [consumerDir],
        distDir: path.join(example, distName),
        moduleType: 'commonjs',
        throwErrorInsteadOfExit: true,
        tsconfigPath,
      });

    await Promise.all([build('dist-a'), build('dist-b')]);

    for (const distName of ['dist-a', 'dist-b']) {
      const outputPath = path.join(example, distName, 'consumer/entry.js');
      expect(existsSync(outputPath)).toBe(true);
      expect(require(outputPath).default).toBe(42);
      expect(await fs.readFile(outputPath, 'utf8')).toContain(
        './dependency.js',
      );
    }
  });
});
