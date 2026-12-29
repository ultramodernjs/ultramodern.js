import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertCohortResolutionProvenance,
  requiredPnpmCommands,
} from '../published-create-proof/acceptance-profile.mjs';
import { run } from '../published-create-proof/process.mjs';
import { consumerInputs } from '../renderer-mf-lifecycle-proof/contract.mjs';

/**
 * A generated vertical always has exposes. Build a separate, ordinary app
 * outside its topology: even with the native MF packages installed, nothing
 * should activate a container or bootstrap the federation runtime.
 * @param {string} root
 * @param {ReturnType<typeof import('../../ultramodern-publish/lib/source-create-proof/release-manifest.mjs').readReleaseManifest>} release
 * @param {string} registryUrl
 * @param {NodeJS.ProcessEnv} env
 */
export function verifyStandalone(root, release, registryUrl, env) {
  const { manifest, workspaceYaml } = consumerInputs(release);
  const ssg = release.packages.find(
    item => item.sourceName === '@modern-js/plugin-ssg',
  );
  assert(ssg);
  fs.mkdirSync(path.join(root, 'src/routes'), { recursive: true });
  const files = {
    'package.json': JSON.stringify({
      ...manifest,
      name: '@ultramodern-proof/standalone-static',
      devDependencies: {
        ...manifest.devDependencies,
        '@modern-js/plugin-ssg': `npm:${ssg.targetName}@${ssg.version}`,
      },
    }),
    'pnpm-workspace.yaml': workspaceYaml,
    'tsconfig.json': JSON.stringify({
      extends: '@modern-js/tsconfig/base',
      compilerOptions: { jsx: 'preserve', moduleResolution: 'Bundler' },
      include: ['src', 'modern.config.ts'],
    }),
    'src/modern-app-env.d.ts':
      '/// <reference types="@modern-js/ultramodern-app-tools/react-types" />\n',
    'modern.config.ts': `import { defineConfig, presetUltramodern } from '@modern-js/ultramodern-app-tools';
import { ssgPlugin } from '@modern-js/plugin-ssg';
export default defineConfig(presetUltramodern({
  renderer: 'react',
  output: { ssg: true },
  plugins: [ssgPlugin()],
}));\n`,
    'src/routes/layout.tsx': `import { Outlet } from '@modern-js/runtime/router';
export default function Layout() { return <main><Outlet /></main>; }\n`,
    'src/routes/page.tsx':
      'export default function Home() { return <h1>Independent site</h1>; }\n',
  };
  for (const [file, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, file), text, { flag: 'wx' });
  }
  const app = { cwd: root, env };
  run('pnpm', requiredPnpmCommands.lockfileOnly, app);
  run('pnpm', requiredPnpmCommands.install, app);
  assertCohortResolutionProvenance(root, release, registryUrl);
  run('pnpm', ['exec', 'ultramodern', 'build'], app);
  const dist = path.join(root, 'dist');
  const spec = JSON.parse(
    fs.readFileSync(path.join(dist, 'route.json'), 'utf8'),
  );
  const [document] = spec.ssg.expected;
  assert.equal(document.urlPath, '/');
  assert.equal(spec.ssg.skipped.length, 0);
  const html = fs.readFileSync(path.join(dist, document.entryPath), 'utf8');
  assert.match(html, /<h1>Independent site<\/h1>/u);
  assert.match(html, /<script\b[^>]*\bsrc=/u);
  const output = fs.readdirSync(dist, { recursive: true, encoding: 'utf8' });
  assert.deepEqual(
    output.filter(file =>
      /(?:^|\/)(?:mf-(?:manifest|stats)\.json|remoteEntry(?:\.[^/]+)?\.js)$/u.test(
        file,
      ),
    ),
    [],
  );
  const browser = output.filter(file => /^static\/js\/.+\.js$/u.test(file));
  assert(browser.length > 0);
  for (const file of browser) {
    assert.doesNotMatch(
      fs.readFileSync(path.join(dist, file), 'utf8'),
      /__FEDERATION__|__FEDERATION_PLUGIN__/u,
      `Unexpected federation runtime in ${file}`,
    );
  }
}
