import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MICROVERTICAL_RELEASE_ENVELOPE_PATH } from '@modern-js/app-tools-extensions/release-envelope/framework-output';
import { rs } from '@rstest/core';
import { runCloudflareOutputVerify } from '../src/ultramodern-tooling/commands/cloudflare-output-verify';
import { addUltramodernVertical } from '../src/ultramodern-workspace';
import {
  createWorkspace,
  linkInstalledEffectCompiler,
} from './helpers/workspace-kit';
import {
  deliveryUnit,
  type StaticMode,
  stageProofApp,
} from './workerd-proof-fixture';

const require = createRequire(import.meta.url);

function linkProvider(workspaceRoot: string) {
  const scope = path.join(workspaceRoot, 'node_modules/@modern-js');
  fs.mkdirSync(scope, { recursive: true });
  fs.symlinkSync(
    path.resolve(__dirname, '../../../solutions/app-tools-extensions'),
    path.join(scope, 'app-tools-extensions'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
}

afterEach(() => {
  rstest.restoreAllMocks();
});

test('Cloudflare command resolves the native provider and reports output diagnostics', () => {
  const workspaceRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'um-cloudflare-command-'),
  );
  try {
    fs.writeFileSync(
      path.join(workspaceRoot, 'package.json'),
      '{"private":true}\n',
    );
    linkProvider(workspaceRoot);
    const commandUrl = pathToFileURL(
      path.resolve(
        __dirname,
        '../src/ultramodern-tooling/commands/cloudflare-output-verify.ts',
      ),
    ).href;
    const runner = path.join(workspaceRoot, 'run-command.mts');
    fs.writeFileSync(
      runner,
      `import { runCloudflareOutputVerify } from ${JSON.stringify(commandUrl)};\nprocess.exit(await runCloudflareOutputVerify(process.argv.slice(2), { workspaceRoot: process.cwd(), invocationCwd: process.cwd() }));\n`,
    );
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        pathToFileURL(require.resolve('tsx')).href,
        runner,
        '--output',
        'missing-output',
      ],
      { cwd: workspaceRoot, encoding: 'utf8' },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      '[ultramodern] Cloudflare output failed: missing-output',
    );
    expect(result.stderr).toContain(
      '- missing-file: Cloudflare output is missing',
    );
    expect(result.stderr).not.toContain('MODULE_NOT_FOUND');
    expect(result.stderr).not.toContain('ERR_PACKAGE_PATH_NOT_EXPORTED');
  } finally {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

// Use the same installed provider to build and to check these artifacts.
function stageSite(root: string, mode: StaticMode, producer = false) {
  const id = 'website';
  const app = {
    id,
    kind: 'vertical',
    path: `verticals/${id}`,
    surfaceProfile: 'ui-only',
    deliveryUnit: deliveryUnit(id),
    moduleFederation: { name: id, exposes: producer ? ['./Route'] : [] },
  };
  fs.mkdirSync(path.join(root, 'topology'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'topology/reference-topology.json'),
    JSON.stringify({
      schemaVersion: 1,
      shell: { id: 'shell', kind: 'shell', path: 'apps/shell' },
      verticals: [app],
    }),
  );
  return stageProofApp(root, app, { staticMode: mode }).then(() => ({
    distDirectory: path.join(root, app.path, 'compiled'),
    outputDirectory: path.join(root, app.path, '.output/cloudflare'),
  }));
}

test('checks a generated workspace per app, including a Worker beside staged assets', () =>
  createWorkspace('mixed-cloudflare').then(({ tempRoot, workspaceDir }) => {
    const workerRoot = path.join(
      workspaceDir,
      'apps/shell-super-app/.output/cloudflare',
    );
    const siteRoot = path.join(
      workspaceDir,
      'verticals/website/.output/cloudflare',
    );
    const context = {
      workspaceRoot: workspaceDir,
      invocationCwd: path.dirname(siteRoot),
    };
    const log = rstest.spyOn(console, 'log').mockImplementation(() => {});
    const error = rstest.spyOn(console, 'error').mockImplementation(() => {});
    return Promise.try(() => {
      linkInstalledEffectCompiler(workspaceDir);
      linkProvider(workspaceDir);
      return addUltramodernVertical({
        workspaceRoot: workspaceDir,
        name: 'website',
        preset: 'ui-only',
        modernVersion: '3.2.1',
      });
    })
      .then(() => stageSite(path.join(tempRoot, 'worker'), 'worker'))
      .then(worker => {
        fs.cpSync(worker.outputDirectory, workerRoot, { recursive: true });
        return stageSite(path.join(tempRoot, 'static'), 'assets-only', true);
      })
      .then(site => {
        fs.cpSync(site.outputDirectory, siteRoot, { recursive: true });
        return runCloudflareOutputVerify([], context);
      })
      .then(code => {
        expect(code).toBe(0);
        expect(log).toHaveBeenCalledWith(
          '[ultramodern] Cloudflare output verified: shell-super-app',
        );
        expect(log).toHaveBeenCalledWith(
          '[ultramodern] Cloudflare output verified: website',
        );
        return runCloudflareOutputVerify(['--output', 'cloudflare'], context);
      })
      .then(code => {
        expect(code).toBe(0);
        // Raw Workers have no release envelope, but still require a valid main.
        fs.rmSync(path.join(workerRoot, 'release'), { recursive: true });
        return runCloudflareOutputVerify(['--app', 'shell-super-app'], context);
      })
      .then(code => {
        expect(code).toBe(0);
        const configPath = path.join(workerRoot, 'wrangler.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        delete config.main;
        fs.writeFileSync(configPath, JSON.stringify(config));
        log.mockClear();
        return runCloudflareOutputVerify([], context);
      })
      .then(code => {
        expect(code).toBe(1);
        expect(error).toHaveBeenCalledWith(
          '[ultramodern] Cloudflare output failed: shell-super-app',
        );
        expect(error).toHaveBeenCalledWith(
          expect.stringContaining('invalid-wrangler: wrangler.json main'),
        );
        expect(log).toHaveBeenCalledWith(
          '[ultramodern] Cloudflare output verified: website',
        );
      })
      .finally(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  }));

test.each([
  [
    'build',
    'invalid-release: Cloudflare static documents require a staged release',
  ],
  [
    'worker',
    'invalid-static-output: Cloudflare assets-only output must not contain server/index.mjs',
  ],
  ['old', 'invalid-release: envelope.schemaVersion must be 6'],
  ['tampered', 'invalid-release:'],
  ['absent', 'missing-file: Cloudflare output is missing server/index.mjs'],
] as const)(
  'only a verified staged Cloudflare release can select assets-only (%s)',
  (damage, message) => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'um-cloudflare-release-'),
    );
    const error = rstest.spyOn(console, 'error').mockImplementation(() => {});
    return stageSite(root, 'assets-only')
      .then(({ distDirectory, outputDirectory }) => {
        linkProvider(root);
        const file = path.join(
          outputDirectory,
          MICROVERTICAL_RELEASE_ENVELOPE_PATH,
        );
        if (damage === 'worker')
          fs.writeFileSync(
            path.join(outputDirectory, 'server/index.mjs'),
            'export default { fetch() {} };',
          );
        if (damage === 'old') {
          const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
          fs.writeFileSync(
            file,
            JSON.stringify({ ...envelope, schemaVersion: 5 }),
          );
        }
        if (damage === 'tampered')
          fs.appendFileSync(
            path.join(outputDirectory, 'public/index.html'),
            'tampered',
          );
        if (damage === 'absent') fs.unlinkSync(file);
        const directory = damage === 'build' ? distDirectory : outputDirectory;
        return runCloudflareOutputVerify(['--output', directory], {
          workspaceRoot: root,
          invocationCwd: root,
        });
      })
      .then(code => {
        expect(code).toBe(1);
        expect(error).toHaveBeenCalledWith(expect.stringContaining(message));
      })
      .finally(() => fs.rmSync(root, { recursive: true, force: true }));
  },
);

test('Cloudflare command rejects conflicting selectors before loading a provider', () =>
  expect(
    runCloudflareOutputVerify(
      ['--app', 'shell-super-app', '--output', 'missing-output'],
      {
        workspaceRoot: '/nonexistent',
        invocationCwd: '/nonexistent',
      },
    ),
  ).rejects.toThrow('Use either --app or --output, not both.'));

test('--require-public-urls fails an app without a public origin before verifying output', async () => {
  const { tempRoot, workspaceDir } = await createWorkspace(
    'require-public-urls',
    {
      tempPrefix: 'um-cloudflare-public-urls-',
    },
  );
  const names = [
    'ULTRAMODERN_PUBLIC_URL_SHELL_SUPER_APP',
    'MODERN_PUBLIC_SITE_URL',
    'ULTRAMODERN_CLOUDFLARE_WORKERS_DEV_SUBDOMAIN',
  ];
  const context = { workspaceRoot: workspaceDir, invocationCwd: workspaceDir };
  try {
    using environment = new DisposableStack();
    for (const name of names) environment.use(rs.stubEnv(name, undefined));
    process.env['ULTRAMODERN_CLOUDFLARE_WORKERS_DEV_SUBDOMAIN'] = '  ';
    await expect(
      runCloudflareOutputVerify(
        ['--app', 'shell-super-app', '--require-public-urls'],
        context,
      ),
    ).rejects.toThrow(
      `Cloudflare deploy for shell-super-app needs ${names.join(', ')}.`,
    );

    process.env['MODERN_PUBLIC_SITE_URL'] = 'https://shop.example';
    linkProvider(workspaceDir);
    const error = rstest.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      await runCloudflareOutputVerify(
        ['--app', 'shell-super-app', '--require-public-urls'],
        context,
      ),
    ).toBe(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        path.join(
          workspaceDir,
          'apps/shell-super-app/.output/cloudflare/wrangler.json',
        ),
      ),
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('--require-public-urls needs --app to know the public URL env', () =>
  expect(
    runCloudflareOutputVerify(
      ['--output', 'missing-output', '--require-public-urls'],
      {
        workspaceRoot: '/nonexistent',
        invocationCwd: '/nonexistent',
      },
    ),
  ).rejects.toThrow('--require-public-urls needs --app, not --output'));
