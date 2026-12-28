import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createAppEnvDts } from '../../../toolkit/ultramodern-create/src/ultramodern-workspace/app-files';
import { shellApp } from '../../../toolkit/ultramodern-create/src/ultramodern-workspace/descriptors';

const repoRoot = join(__dirname, '../../../..');
const compilerManifestPath = createRequire(import.meta.url).resolve(
  'typescript/package.json',
);
const compilerManifest = JSON.parse(
  readFileSync(compilerManifestPath, 'utf-8'),
);
const compilerLauncher = join(
  dirname(compilerManifestPath),
  compilerManifest.bin.tsc,
);

describe('app-tools types', () => {
  it('typechecks generated app environment globals and asset modules under strict settings', () => {
    const fixture = mkdtempSync(
      join(__dirname, '.tmp-app-tools-types-contract-'),
    );
    try {
      const packageScope = join(fixture, 'node_modules/@modern-js');
      mkdirSync(packageScope, { recursive: true });
      symlinkSync(
        join(repoRoot, 'packages/solutions/ultramodern-app-tools'),
        join(packageScope, 'ultramodern-app-tools'),
        'junction',
      );
      writeFileSync(
        join(fixture, 'modern-app-env.d.ts'),
        createAppEnvDts(shellApp, [], 'tractor-store'),
      );
      writeFileSync(join(fixture, 'icon.svg'), '<svg></svg>');
      writeFileSync(join(fixture, 'styles.module.css'), '.root {}');
      writeFileSync(
        join(fixture, 'consumer.ts'),
        [
          `/// <reference path="${join(repoRoot, 'packages/solutions/app-tools/lib/types.d.ts')}" />`,
          "import icon from './icon.svg';",
          "import styles from './styles.module.css';",
          "import type { ServerResponse } from 'http';",
          "import type { ServerResponse as NodeResponse } from 'node:http';",
          'export function respond(response: ServerResponse): NodeResponse {',
          "  response.setHeader('content-type', 'text/plain');",
          "  return response.end('ok');",
          '}',
          'export const acceptNodeResponse: (response: NodeResponse) => ServerResponse = respond;',
          'const siteUrl: string = ULTRAMODERN_SITE_URL;',
          'const iconUrl: string = icon;',
          'const className: string = styles.root;',
          'void siteUrl;',
          'void iconUrl;',
          'void className;',
        ].join('\n'),
      );
      writeFileSync(
        join(fixture, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            module: 'Preserve',
            moduleResolution: 'Bundler',
            noEmit: true,
            noUnusedLocals: true,
            strict: true,
            target: 'ESNext',
          },
          include: ['consumer.ts', 'modern-app-env.d.ts'],
        }),
      );

      const result = spawnSync(
        process.execPath,
        [compilerLauncher, '-p', 'tsconfig.json'],
        {
          cwd: fixture,
          encoding: 'utf8',
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('exposes public root types through standard export conditions', () => {
    const appToolsPackage = JSON.parse(
      readFileSync(
        join(repoRoot, 'packages/solutions/app-tools/package.json'),
        'utf-8',
      ),
    ) as {
      exports: Record<
        string,
        {
          default?: string;
          import?: string;
          node?: unknown;
          require?: string;
          types?: string;
        }
      >;
    };

    expect(appToolsPackage.exports['.']).toMatchObject({
      types: './dist/types/index.d.ts',
      node: {
        import: './dist/esm-node/index.mjs',
        require: './dist/cjs/index.js',
      },
      default: './dist/cjs/index.js',
    });
  });
});
