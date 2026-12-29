import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createOctaneWorkerFederationFixtures } from '../../../../tests/ultramodern-renderers/octane-federation-workers/fixtures.mjs';
import {
  generatedWorkerConfig,
  generatedWorkerCoordinates,
} from '../../../../tests/ultramodern-renderers/octane-federation-workers/generated.mjs';
import { generateOctaneAppSources } from '../../../runtime/renderer-octane/src/plugin/create';
import { generateSolidAppSources } from '../../../runtime/renderer-solid/src/plugin/create';

const repoRoot = path.resolve(import.meta.dirname, '../../../..');
const require = createRequire(import.meta.url);
const compilerProvider = require(
  path.join(repoRoot, 'scripts/tsrs-dts/compiler.cjs'),
);

test('generated Worker widget passes the shipped strict compiler policy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-widget-policy-'));
  try {
    const descriptor = <T extends typeof generatedWorkerCoordinates.host>(
      coordinate: T,
    ) => ({
      ...coordinate,
      renderer: 'octane',
      packageName: `@proof/${coordinate.id}`,
      manifest: {
        name: `@proof/${coordinate.id}`,
        modernjs: { appId: coordinate.id },
      },
    });
    const fixture = createOctaneWorkerFederationFixtures({
      sharedCounterPackage: undefined,
      host: descriptor(generatedWorkerCoordinates.host),
      remotes: generatedWorkerCoordinates.remotes.map(descriptor),
      remoteOrigins: ['http://localhost:4101', 'http://localhost:4102'],
      services: [{ binding: 'A' }, { binding: 'B' }],
      remoteServices: { 'remote-a': [{ binding: 'B' }] },
      dependencies: Object.fromEntries(
        [
          '@modern-js/ultramodern-app-tools',
          '@modern-js/renderer-octane',
          '@modern-js/renderer-core',
          '@modern-js/i18n-runtime-extensions',
          '@tsrx/oxc',
          'octane',
          'i18next',
        ].map(name => [name, '1.0.0']),
      ),
    });
    const remote = fixture.applications[2];
    assert.ok(remote && 'exposes' in remote.app);
    for (const [relative, content] of Object.entries({
      ...Object.fromEntries(
        Object.entries(remote.files).map(([file, value]) => [
          path.join(remote.app.directory, file),
          value,
        ]),
      ),
      ...Object.fromEntries(
        Object.entries(fixture.shared).map(([file, value]) => [
          path.join('shared', file),
          value,
        ]),
      ),
    })) {
      const filename = path.join(root, relative);
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      assert(typeof content === 'string');
      fs.writeFileSync(filename, content);
    }
    const rendererRoot = path.join(
      repoRoot,
      'packages/runtime/renderer-octane',
    );
    for (const [name, target] of Object.entries({
      '@modern-js/ultramodern-app-tools': path.join(
        repoRoot,
        'packages/solutions/ultramodern-app-tools',
      ),
      '@modern-js/renderer-octane': rendererRoot,
      octane: fs.realpathSync(path.join(rendererRoot, 'node_modules/octane')),
    })) {
      const link = path.join(root, 'node_modules', name);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(target, link, 'dir');
    }
    fs.writeFileSync(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          ...policy.compilerOptions,
          types: ['@modern-js/ultramodern-app-tools/types'],
          jsxImportSource: 'octane',
          skipLibCheck: false,
          skipDefaultLibCheck: false,
        },
        files: [
          path.join(remote.app.directory, remote.app.exposes['./Widget']),
          path.join(remote.app.directory, 'src/modern-app-env.d.ts'),
        ],
      }),
    );
    for (const compiler of compilers) {
      const result = spawnSync(
        compiler,
        ['--project', root, '--pretty', 'false'],
        {
          cwd: root,
          encoding: 'utf8',
          timeout: 30_000,
          env: { ...process.env, TSRS_CHECKER_ASSIGNMENT: 'go' },
        },
      );
      if (result.error !== undefined) throw result.error;
      expect({
        status: result.status,
        output: `${result.stdout}${result.stderr}`,
      }).toEqual({ status: 0, output: '' });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// Resolve official Effect tsrs through the same provider as the launcher.
// Also check the official Go backend as an independent comparison lane.
const compilers: readonly string[] = [
  compilerProvider.getExePath(),
  path.join(
    path.dirname(
      createRequire(require.resolve('@effect/tsgo/package.json')).resolve(
        `@effect/tsgo-${process.platform}-${process.arch}/package.json`,
      ),
    ),
    'lib',
    process.platform === 'win32' ? 'tsc.exe' : 'tsc',
  ),
];
const policy = JSON.parse(
  fs.readFileSync(
    path.resolve(import.meta.dirname, '../templates/tsconfig.base.json'),
    'utf8',
  ),
);

test('complete generated Worker configs pass the shipped strict compiler policy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-routes-policy-'));
  try {
    const services = {
      host: [],
      remoteA: generatedWorkerCoordinates.remotes.slice(1).map(remote => ({
        binding: 'VERTICAL_REMOTE_B_WORKER',
        service: `proof-${remote.id}`,
        fragments: [
          {
            remote: remote.id,
            boundaryId: remote.moduleFederationName,
            expose: './Widget',
            path: '/{locale}/_mf/fragment/widget',
          },
        ],
      })),
    };
    const files = [
      generatedWorkerCoordinates.host,
      ...generatedWorkerCoordinates.remotes,
    ].map(app => {
      const filename = `${app.id}.config.ts`;
      fs.writeFileSync(
        path.join(root, filename),
        generatedWorkerConfig(app, services),
      );
      return filename;
    });
    const toolsRoot = path.join(
      repoRoot,
      'packages/solutions/ultramodern-app-tools',
    );
    const toolsLink = path.join(
      root,
      'node_modules/@modern-js/ultramodern-app-tools',
    );
    fs.mkdirSync(path.dirname(toolsLink), { recursive: true });
    fs.symlinkSync(toolsRoot, toolsLink, 'dir');
    fs.writeFileSync(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          ...policy.compilerOptions,
          typeRoots: [
            path.dirname(
              path.dirname(require.resolve('@types/node/package.json')),
            ),
          ],
          types: [
            path.join(
              path.dirname(require.resolve('@types/node/package.json')),
              'index.d.ts',
            ),
          ],
        },
        files,
      }),
    );
    for (const compiler of compilers) {
      const result = spawnSync(
        compiler,
        ['--project', root, '--pretty', 'false'],
        {
          cwd: root,
          encoding: 'utf8',
          timeout: 30_000,
          env: { ...process.env, TSRS_CHECKER_ASSIGNMENT: 'go' },
        },
      );
      if (result.error !== undefined) throw result.error;
      expect({
        status: result.status,
        output: `${result.stdout}${result.stderr}`,
      }).toEqual({ status: 0, output: '' });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  ['solid', generateSolidAppSources],
  ['octane', generateOctaneAppSources],
] as const)(
  '%s starter data handlers pass the shipped Effect compiler policy',
  (renderer, generate) => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), `native-${renderer}-policy-`),
    );
    try {
      const source = generate({
        appId: 'shell-super-app',
        title: 'Native starter',
        sourceExtension: '.tsx',
        jsxImportSource: renderer === 'octane' ? 'octane' : '@solidjs/web',
        capabilities: { ssr: true, federation: false },
      }).artifacts.find(
        artifact => artifact.path === 'src/routes/page.data.ts',
      );
      expect(source).toBeDefined();
      const dataPath = path.join(root, 'page.data.ts');
      fs.writeFileSync(dataPath, source!.content);
      fs.writeFileSync(
        path.join(root, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            ...policy.compilerOptions,
            types: [],
            skipLibCheck: false,
            skipDefaultLibCheck: false,
            // Match an installed consumer's real declaration entrypoint,
            // rather than checking unpublished framework implementation here.
            paths: {
              '@modern-js/renderer-core/data': [
                path.join(
                  repoRoot,
                  'packages/runtime/renderer-core/dist/types/data/index.d.ts',
                ),
              ],
            },
          },
          files: ['page.data.ts'],
        }),
      );
      const compile = (compiler: string) => {
        const result = spawnSync(
          compiler,
          ['--project', root, '--pretty', 'false'],
          {
            cwd: root,
            encoding: 'utf8',
            timeout: 30_000,
            env: {
              ...process.env,
              TSRS_CHECKER_ASSIGNMENT:
                process.env['TSRS_CHECKER_ASSIGNMENT'] || 'go',
            },
          },
        );
        if (result.error !== undefined) throw result.error;
        return {
          status: result.status,
          output: `${result.stdout}${result.stderr}`,
        };
      };
      for (const compiler of compilers) {
        expect(compile(compiler)).toEqual({ status: 0, output: '' });
      }
      fs.appendFileSync(
        dataPath,
        `
export async function invalidControl(flag: string): Promise<number> {
  if (flag) return 'invalid assignment';
  return 1;
}
`,
      );
      for (const compiler of compilers) {
        const invalid = compile(compiler);
        expect(invalid.status).toBe(2);
        for (const diagnostic of ['TS377081', 'TS377029', 'TS2322']) {
          expect(invalid.output).toContain(diagnostic);
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
