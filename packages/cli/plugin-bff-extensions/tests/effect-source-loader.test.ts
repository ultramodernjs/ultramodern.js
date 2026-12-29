import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundleEffectEntryForNode } from '../src/effect-source-loader';
import {
  loadEffectBuiltModule,
  loadEffectSourceModule,
} from '../src/effect-source-loader/loader';

const writeFile = async (filename: string, source: string) => {
  await fs.promises.mkdir(path.dirname(filename), { recursive: true });
  await fs.promises.writeFile(filename, source);
};

describe('Effect source loading', () => {
  test.each([
    { format: 'cjs', injected: false },
    { format: 'esm', injected: false },
    { format: 'cjs', injected: true },
    { format: 'esm', injected: true },
  ] as const)(
    'keeps installed Effect schema identity in $format with injected=$injected workspace source',
    async ({ format, injected }) => {
      const appDir = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'modern-bff-effect-identity-'),
      );
      try {
        const contractsDir = path.join(
          appDir,
          injected
            ? 'node_modules/.pnpm/contracts@file+contracts/node_modules/@fixture/contracts'
            : 'contracts',
        );
        const entryPath = path.join(
          appDir,
          format === 'cjs' ? 'entry.cts' : 'entry.mts',
        );
        const fixtureRequire = createRequire(import.meta.url);
        await writeFile(
          path.join(contractsDir, 'package.json'),
          JSON.stringify({
            name: '@fixture/contracts',
            type: 'module',
            exports: './index.ts',
          }),
        );
        await writeFile(
          path.join(contractsDir, 'index.ts'),
          `import { Schema } from 'effect';
export const markerSchema = Schema.Struct({
  appId: Schema.String.pipe(Schema.brand('AppId'), Schema.decodeTo(Schema.String)),
});
export const schemaIdentity = Schema.String;`,
        );
        await fs.promises.mkdir(path.join(appDir, 'node_modules/@fixture'), {
          recursive: true,
        });
        await fs.promises.symlink(
          contractsDir,
          path.join(appDir, 'node_modules/@fixture/contracts'),
          'dir',
        );
        await fs.promises.symlink(
          path.dirname(fixtureRequire.resolve('effect/package.json')),
          path.join(appDir, 'node_modules/effect'),
          'dir',
        );
        await writeFile(
          entryPath,
          `export { markerSchema, schemaIdentity } from '@fixture/contracts';`,
        );
        await bundleEffectEntryForNode({ appDir, entryPath, format });
        const result = (await loadEffectBuiltModule(entryPath)) as {
          schemaIdentity: unknown;
          markerSchema: unknown;
        };
        const { Schema } = createRequire(entryPath)('effect');
        expect(result.schemaIdentity).toBe(Schema.String);
        expect(
          Schema.encodeSync(Schema.toCodecJson(result.markerSchema))({
            appId: 'catalog',
          }),
        ).toEqual({ appId: 'catalog' });
      } finally {
        await fs.promises.rm(appDir, { recursive: true, force: true });
      }
    },
  );

  test('loads built CommonJS and ESM artifacts through their native module boundaries', async () => {
    const appDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'modern-bff-effect-built-'),
    );

    try {
      const commonJsEntry = path.join(appDir, 'commonjs', 'index.cjs');
      await writeFile(
        commonJsEntry,
        `module.exports = { filename: __filename, moduleType: 'commonjs' };`,
      );
      await expect(loadEffectBuiltModule(commonJsEntry)).resolves.toEqual({
        filename: await fs.promises.realpath(commonJsEntry),
        moduleType: 'commonjs',
      });

      const esmEntry = path.join(appDir, 'module', 'index.js');
      await writeFile(
        path.join(appDir, 'module', 'package.json'),
        JSON.stringify({ type: 'module' }),
      );
      await writeFile(
        esmEntry,
        `export default { moduleUrl: import.meta.url, moduleType: 'module' };`,
      );
      await expect(loadEffectBuiltModule(esmEntry)).resolves.toMatchObject({
        default: {
          moduleUrl: pathToFileURL(await fs.promises.realpath(esmEntry)).href,
          moduleType: 'module',
        },
      });
    } finally {
      await fs.promises.rm(appDir, { recursive: true, force: true });
    }
  });

  test('loads the complete TypeScript source graph and reports watchable inputs', async () => {
    const appDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'modern-bff-effect-source-'),
    );

    try {
      const entryPath = path.join(appDir, 'api', 'index.ts');
      const helperPath = path.join(appDir, 'api', 'helper.ts');
      const dataPath = path.join(appDir, 'api', 'value.json');
      await writeFile(
        path.join(appDir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { resolveJsonModule: true } }),
      );
      await writeFile(dataPath, JSON.stringify({ suffix: 'one' }));
      await writeFile(
        helperPath,
        `import value from './value.json'; export const marker: string = 'first-' + value.suffix;`,
      );
      await writeFile(
        entryPath,
        `import { marker } from './helper'; export default { marker, sourceUrl: import.meta.url };`,
      );

      const dependencies: string[] = [];
      const first = (await loadEffectSourceModule({
        appDir,
        resourcePath: entryPath,
        onDependency: dependency => dependencies.push(dependency),
      })) as { default: { marker: string; sourceUrl: string } };

      expect(first.default).toEqual({
        marker: 'first-one',
        sourceUrl: pathToFileURL(await fs.promises.realpath(entryPath)).href,
      });
      expect(new Set(dependencies)).toEqual(
        new Set([entryPath, helperPath, dataPath]),
      );

      await writeFile(helperPath, `export const marker: string = 'second';`);
      const second = (await loadEffectSourceModule({
        appDir,
        resourcePath: entryPath,
      })) as { default: { marker: string } };
      expect(second.default.marker).toBe('second');
    } finally {
      await fs.promises.rm(appDir, { recursive: true, force: true });
    }
  });

  test('replaces source.globalVars across the loaded source graph', async () => {
    const appDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'modern-bff-effect-global-vars-'),
    );

    try {
      const entryPath = path.join(appDir, 'api', 'index.ts');
      await writeFile(
        path.join(appDir, 'shared', 'build.ts'),
        `declare const ULTRAMODERN_BUILD_MARKER: string;
declare const BUILD_SETTINGS: { origin: string; retries: number };
export const marker = ULTRAMODERN_BUILD_MARKER;
export const settings = BUILD_SETTINGS;
export const shadowed = ((ULTRAMODERN_BUILD_MARKER: string) => ULTRAMODERN_BUILD_MARKER)('local');`,
      );
      await writeFile(
        entryPath,
        `export { marker, settings, shadowed } from '../shared/build';`,
      );

      const first = (await loadEffectSourceModule({
        appDir,
        resourcePath: entryPath,
        globalVars: [
          { ULTRAMODERN_BUILD_MARKER: 'dev "first"' },
          (config, context) => ({
            ...config,
            BUILD_SETTINGS: { origin: context.env, retries: 2 },
          }),
        ],
      })) as { marker: string; settings: unknown; shadowed: string };
      expect(first).toMatchObject({
        marker: 'dev "first"',
        settings: { origin: 'server', retries: 2 },
        shadowed: 'local',
      });

      const second = (await loadEffectSourceModule({
        appDir,
        resourcePath: entryPath,
        globalVars: {
          ULTRAMODERN_BUILD_MARKER: 'dev-second',
          BUILD_SETTINGS: { origin: 'config', retries: 0 },
        },
      })) as { marker: string; settings: unknown };
      expect(second).toMatchObject({
        marker: 'dev-second',
        settings: { origin: 'config', retries: 0 },
      });

      await expect(
        loadEffectSourceModule({
          appDir,
          resourcePath: entryPath,
          globalVars: { ULTRAMODERN_BUILD_MARKER: undefined },
        }),
      ).rejects.toThrow(
        'source.globalVars["ULTRAMODERN_BUILD_MARKER"] cannot be serialized exactly for BFF server code.',
      );
    } finally {
      await fs.promises.rm(appDir, { recursive: true, force: true });
    }
  });

  test('preserves CommonJS globals in bundled workspace dependencies', async () => {
    const fixtureDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'modern-bff-effect-workspace-commonjs-'),
    );
    const appDir = path.join(fixtureDir, 'app');
    const workspacePackageDir = path.join(fixtureDir, 'workspace-package');

    try {
      await writeFile(
        path.join(workspacePackageDir, 'package.json'),
        JSON.stringify({ name: 'workspace-commonjs', main: './index.js' }),
      );
      await writeFile(
        path.join(workspacePackageDir, 'index.js'),
        `module.exports = { directory: __dirname, filename: __filename };`,
      );

      const workspaceLink = path.join(
        appDir,
        'node_modules',
        'workspace-commonjs',
      );
      await fs.promises.mkdir(path.dirname(workspaceLink), { recursive: true });
      await fs.promises.symlink(
        workspacePackageDir,
        workspaceLink,
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      const entryPath = path.join(appDir, 'api', 'index.ts');
      await writeFile(
        entryPath,
        `import commonjs from 'workspace-commonjs'; export const moduleGlobals = commonjs;`,
      );

      const loaded = (await loadEffectSourceModule({
        appDir,
        resourcePath: entryPath,
      })) as {
        moduleGlobals: { directory: string; filename: string };
      };

      expect(loaded.moduleGlobals).toEqual({
        directory: await fs.promises.realpath(workspacePackageDir),
        filename: await fs.promises.realpath(
          path.join(workspacePackageDir, 'index.js'),
        ),
      });
    } finally {
      await fs.promises.rm(fixtureDir, { recursive: true, force: true });
    }
  });

  test('isolates concurrent revisions when publication completes in reverse order', async () => {
    const appDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'modern-bff-effect-concurrent-source-'),
    );
    const entryPath = path.join(appDir, 'api', 'index.ts');
    const originalLink = fs.promises.link.bind(fs.promises);
    const {
      promise: firstPublicationReached,
      resolve: firstPublicationReachedResolve,
    }: { promise: Promise<void>; resolve: () => void } =
      Promise.withResolvers<void>();
    const {
      promise: firstPublicationRelease,
      resolve: releaseFirstPublication,
    }: { promise: Promise<void>; resolve: () => void } =
      Promise.withResolvers<void>();
    let publicationCount = 0;
    const linkSpy = rstest
      .spyOn(fs.promises, 'link')
      .mockImplementation(async (existingPath, newPath) => {
        publicationCount += 1;
        if (publicationCount === 1) {
          firstPublicationReachedResolve();
          await firstPublicationRelease;
        }
        await originalLink(existingPath, newPath);
      });
    let firstLoad: Promise<unknown> | undefined;

    try {
      await writeFile(entryPath, `export default { marker: 'first' };`);
      firstLoad = loadEffectSourceModule({ appDir, resourcePath: entryPath });
      await firstPublicationReached;

      await writeFile(entryPath, `export default { marker: 'second' };`);
      const second = (await loadEffectSourceModule({
        appDir,
        resourcePath: entryPath,
      })) as { default: { marker: string } };
      expect(second.default.marker).toBe('second');

      releaseFirstPublication();
      const first = (await firstLoad) as { default: { marker: string } };
      expect(first.default.marker).toBe('first');
    } finally {
      releaseFirstPublication();
      await firstLoad?.catch(() => undefined);
      linkSpy.mockRestore();
      await fs.promises.rm(appDir, { recursive: true, force: true });
    }
  });

  test('bundles a TypeScript entry into a directly executable Node 26 artifact', async () => {
    const appDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'modern-bff-effect-bundle-'),
    );

    try {
      const entryPath = path.join(appDir, 'entry.cts');
      await writeFile(
        entryPath,
        `const value: string = 'native'; module.exports = { value, sourceUrl: import.meta.url };`,
      );
      await bundleEffectEntryForNode({
        appDir,
        entryPath,
        format: 'cjs',
      });

      const result = createRequire(entryPath)(entryPath) as {
        sourceUrl: string;
        value: string;
      };
      expect(result).toEqual({
        sourceUrl: pathToFileURL(await fs.promises.realpath(entryPath)).href,
        value: 'native',
      });
    } finally {
      await fs.promises.rm(appDir, { recursive: true, force: true });
    }
  });
});
