import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MICROVERTICAL_RELEASE_ENVELOPE_PATH } from '@modern-js/app-tools-extensions/release-envelope/framework-output';
import { releaseFixture } from '../../../solutions/app-tools-extensions/tests/release-static-delivery-fixture';
import { runCloudflareOutputVerify } from '../src/ultramodern-tooling/commands/cloudflare-output-verify';
import { addUltramodernVertical } from '../src/ultramodern-workspace';
import {
  createWorkspace,
  linkInstalledEffectCompiler,
} from './helpers/workspace-kit';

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

test('checks a generated workspace per app, including a Worker beside staged assets', async () => {
  const { tempRoot, workspaceDir } = await createWorkspace('mixed-cloudflare');
  try {
    linkInstalledEffectCompiler(workspaceDir);
    await addUltramodernVertical({
      workspaceRoot: workspaceDir,
      name: 'website',
      preset: 'ui-only',
      modernVersion: '3.2.1',
    });
    linkProvider(workspaceDir);
    const worker = await releaseFixture(
      path.join(tempRoot, 'worker'),
      'worker',
    );
    await worker.emit();
    const stagedWorker = await worker.stage();
    const workerRoot = path.join(
      workspaceDir,
      'apps/shell-super-app/.output/cloudflare',
    );
    const manifest = fs.readFileSync(
      path.join(worker.outputDirectory, 'server/modern-worker-manifest.json'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(worker.outputDirectory, 'server/index.mjs'),
      `export const modernWorkerManifest = ${manifest}; export default { fetch() {} };`,
    );
    await stagedWorker.emit();
    fs.cpSync(worker.outputDirectory, workerRoot, { recursive: true });

    const site = await releaseFixture(
      path.join(tempRoot, 'static'),
      'assets-only',
      { producer: true },
    );
    await site.emit();
    await (await site.stage()).emit();
    const siteRoot = path.join(
      workspaceDir,
      'verticals/website/.output/cloudflare',
    );
    fs.cpSync(site.outputDirectory, siteRoot, { recursive: true });
    const context = {
      workspaceRoot: workspaceDir,
      invocationCwd: path.dirname(siteRoot),
    };
    const log = rstest.spyOn(console, 'log').mockImplementation(() => {});
    const error = rstest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runCloudflareOutputVerify([], context)).toBe(0);
    expect(log).toHaveBeenCalledWith(
      '[ultramodern] Cloudflare output verified: shell-super-app',
    );
    expect(log).toHaveBeenCalledWith(
      '[ultramodern] Cloudflare output verified: website',
    );
    expect(
      await runCloudflareOutputVerify(['--output', 'cloudflare'], context),
    ).toBe(0);

    // Raw Workers have no release envelope, but still require a valid main.
    fs.rmSync(path.join(workerRoot, 'release'), { recursive: true });
    expect(
      await runCloudflareOutputVerify(['--app', 'shell-super-app'], context),
    ).toBe(0);
    const configPath = path.join(workerRoot, 'wrangler.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    delete config.main;
    fs.writeFileSync(configPath, JSON.stringify(config));
    log.mockClear();
    expect(await runCloudflareOutputVerify([], context)).toBe(1);
    expect(error).toHaveBeenCalledWith(
      '[ultramodern] Cloudflare output failed: shell-super-app',
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('invalid-wrangler: wrangler.json main'),
    );
    expect(log).toHaveBeenCalledWith(
      '[ultramodern] Cloudflare output verified: website',
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('only a verified staged Cloudflare release can select assets-only', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'um-cloudflare-release-'));
  try {
    linkProvider(root);
    const site = await releaseFixture(root, 'assets-only');
    await site.emit();
    await (await site.stage()).emit();
    const context = { workspaceRoot: root, invocationCwd: root };
    const verify = (directory: string) =>
      runCloudflareOutputVerify(['--output', directory], context);
    const error = rstest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await verify(site.distDirectory)).toBe(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        'invalid-release: Cloudflare static documents require a staged release',
      ),
    );

    // A real release selects the static verifier; it does not replace it.
    const entry = path.join(site.outputDirectory, 'server/index.mjs');
    fs.writeFileSync(entry, 'export default { fetch() {} };');
    expect(await verify(site.outputDirectory)).toBe(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        'invalid-static-output: Cloudflare assets-only output must not contain server/index.mjs',
      ),
    );
    fs.unlinkSync(entry);

    const file = path.join(
      site.outputDirectory,
      MICROVERTICAL_RELEASE_ENVELOPE_PATH,
    );
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...envelope, schemaVersion: 5 }));
    expect(await verify(site.outputDirectory)).toBe(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        'invalid-release: envelope.schemaVersion must be 6',
      ),
    );

    fs.writeFileSync(file, JSON.stringify(envelope));
    fs.appendFileSync(
      path.join(site.outputDirectory, 'public/index.html'),
      'tampered',
    );
    error.mockClear();
    expect(await verify(site.outputDirectory)).toBe(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('invalid-release:'),
    );

    fs.unlinkSync(file);
    expect(await verify(site.outputDirectory)).toBe(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        'missing-file: Cloudflare output is missing server/index.mjs',
      ),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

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
  const previous = names.map(name => [name, process.env[name]] as const);
  const context = { workspaceRoot: workspaceDir, invocationCwd: workspaceDir };
  try {
    for (const name of names) delete process.env[name];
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
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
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
