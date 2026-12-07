import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProject } from '../../create/src/template';
import {
  createVerticalDescriptor,
  shellApp,
} from '../src/ultramodern-workspace/descriptors';
import {
  createAppPackage,
  createRootPackageJson,
} from '../src/ultramodern-workspace/package-json';
import { ULTRAMODERN_WORKSPACE_POLICY } from '../src/ultramodern-workspace/policy';
import { createAppTsConfig } from '../src/ultramodern-workspace/tsconfigs';
import type { ResolvedPackageSource } from '../src/ultramodern-workspace/types';
import {
  CLOUDFLARE_WORKERS_TYPES_VERSION,
  MINIFLARE_VERSION,
  WORKERD_VERSION,
} from '../src/ultramodern-workspace/versions';

const source: ResolvedPackageSource = {
  strategy: 'workspace',
  modernPackageVersion: '3.8.3',
};

test('generated application projects own their emitted build configuration inputs', () => {
  const config = JSON.parse(JSON.stringify(createAppTsConfig(shellApp)));
  assert.ok(config.include.includes('*.config.ts'));
  const apiConfig = JSON.parse(
    JSON.stringify(createAppTsConfig(createVerticalDescriptor('catalog'))),
  );
  assert.ok(apiConfig.include.includes('*.config.ts'));
});

test('workspace manifest producers emit the reviewed toolchain and dependency cohort', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'um-pin-contract-'));
  try {
    const writeManifest = (name: string, value: unknown) => {
      const filename = path.join(root, name);
      fs.writeFileSync(filename, JSON.stringify(value));
      return JSON.parse(fs.readFileSync(filename, 'utf8'));
    };
    const workspace = writeManifest(
      'package.json',
      createRootPackageJson('cohort', source),
    );
    const app = writeManifest(
      'app.json',
      createAppPackage('cohort', shellApp, source, true),
    );
    assert.equal(workspace.packageManager, 'pnpm@12.21.0');
    assert.equal(app.engines.node, '>=26.13.1');
    for (const manifest of [workspace, app]) {
      assert.equal(manifest.devDependencies['@effect/tsgo'], '0.73.2');
      assert.equal(manifest.devDependencies.tsrs, '7.1.0-beta.tsrs3');
      assert.equal(manifest.devDependencies.typescript, '7.0.2');
      assert.equal(manifest.devDependencies['@types/node'], '26.6.11');
      assert.equal(manifest.devDependencies.wrangler, '4.162.0');
      assert.equal(Object.hasOwn(manifest.devDependencies, 'workerd'), false);
      assert.equal(
        Object.hasOwn(manifest.dependencies ?? {}, 'workerd'),
        false,
      );
      assert.equal(
        manifest.dependencies?.effect ?? manifest.devDependencies.effect,
        '4.1.4',
      );
    }
    assert.equal(workspace.devDependencies.miniflare, '5.20261113.0-beta');
    assert.equal(workspace.devDependencies.oxlint, '1.97.0');
    assert.equal(workspace.devDependencies.oxfmt, '0.82.0');
    assert.equal(workspace.devDependencies.ultracite, '8.3.2');
    assert.equal(
      workspace.scripts.lint,
      'oxlint apps verticals packages && pnpm lint:semantic',
    );
    assert.equal(
      workspace.scripts['lint:fix'],
      'oxlint apps verticals packages --fix && pnpm lint:semantic',
    );
    assert.equal(
      workspace.scripts['lint:semantic'],
      'ultramodern-create ultramodern semantic-lint "apps/*" "verticals/*" "packages/*"',
    );
    assert.equal(app.dependencies['@tanstack/react-router'], '1.170.46');
    assert.equal(app.dependencies.i18next, '27.2.11');
    assert.equal(app.dependencies.react, '19.3.1');
    assert.equal(app.dependencies['react-dom'], '19.3.1');
    assert.equal(app.devDependencies.tailwindcss, '^4.3.5');
    assert.equal(app.devDependencies['@rsbuild/plugin-tailwindcss'], '^2.0.4');
    assert.equal(app.devDependencies['zephyr-rspack-plugin'], '1.10.0');
    assert.equal(workspace.devDependencies['zephyr-agent'], '1.10.0');
    assert.equal(app.dependencies['@modern-js/runtime'], 'workspace:*');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stock Ultracite presets retain the shipped seven-line MIT notice', () => {
  const packageRoot = path.resolve(__dirname, '..');
  const manifest = JSON.parse(
    fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
  );
  const workspace = createRootPackageJson('ultracite-notice', source);
  assert.equal(manifest.dependencies.ultracite, '8.3.2');
  assert.equal(workspace.devDependencies.ultracite, '8.3.2');
  assert.ok(manifest.files.includes('third-party-licenses'));
  const notice = fs
    .readFileSync(
      path.join(packageRoot, 'third-party-licenses/ultracite-MIT.txt'),
      'utf8',
    )
    .replaceAll('\r\n', '\n');
  assert.equal(notice.trimEnd().split('\n').length, 7);
  assert.equal(
    createHash('sha256').update(notice).digest('hex'),
    '1489f7f3f3a315714a5499c0edd932102db31228dfc17eebf4c89a620988a813',
  );
});

test.each(
  (['app', 'mcp-apps'] as const).flatMap(template =>
    [false, true].flatMap(mf =>
      [false, true].map(isSubproject => ({ template, mf, isSubproject })),
    ),
  ),
)(
  'native create template renders $template mf=$mf subproject=$isSubproject',
  options => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'um-native-template-'));
    try {
      createProject(root, {
        ...options,
        packageName: 'cohort-app',
        version: '3.8.3',
        noAgentsMd: true,
      });
      const manifest = JSON.parse(
        fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
      );
      assert.equal(manifest.engines.node, '>=26.13.1');
      assert.equal(manifest.dependencies.react, '^19.3.1');
      assert.equal(manifest.dependencies['react-dom'], '^19.3.1');
      assert.equal(manifest.devDependencies.typescript, '7.0.2');
      assert.equal(manifest.devDependencies['@types/node'], '^26.6.11');
      assert.equal(manifest.devDependencies['@types/react'], '^19.3.3');
      assert.equal(manifest.devDependencies['@types/react-dom'], '^19.3.0');
      assert.equal(
        manifest.devDependencies.rstack,
        options.isSubproject ? undefined : '0.9.1',
      );
      if (options.mf) {
        assert.equal(
          manifest.dependencies['@module-federation/enhanced'],
          '2.9.3',
        );
        assert.equal(
          manifest.devDependencies['@module-federation/modern-js-v3'],
          '2.9.3',
        );
      }
      if (options.template === 'mcp-apps') {
        assert.equal(
          manifest.dependencies['@modelcontextprotocol/server'],
          '2.4.0',
        );
        assert.equal(
          manifest.dependencies['@modelcontextprotocol/ext-apps'],
          '2.0.4',
        );
        assert.equal(manifest.dependencies.zod, '^4.6.7');
      }
      if (!options.isSubproject) {
        assert.equal(
          fs.readFileSync(path.join(root, '.nvmrc'), 'utf8').trim(),
          '26.13.1',
        );
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test('Cloudflare metadata records the nested Miniflare runtime without overriding its owner', () => {
  assert.equal(MINIFLARE_VERSION, '5.20261113.0-beta');
  assert.equal(WORKERD_VERSION, '1.20261113.1');
  assert.equal(CLOUDFLARE_WORKERS_TYPES_VERSION, '5.20261115.1');
  assert.equal(
    Object.hasOwn(ULTRAMODERN_WORKSPACE_POLICY.pnpm.overrides, 'workerd'),
    false,
  );
});

test('generated dependency policy applies current fixes only within each reviewed major', () => {
  const overrides = ULTRAMODERN_WORKSPACE_POLICY.pnpm.overrides;
  for (const [selector, target] of Object.entries({
    '@rspack/core@>=2.3.2 <2.3.6': '2.3.6',
    '@rsbuild/core@>=2.3.2 <2.3.8': '2.3.8',
    'axios@>=1.0.0 <1.22.0': '1.22.0',
    'brace-expansion@>=5.0.0 <5.1.2': '5.1.2',
    'tar@>=7.0.0 <7.5.24': '7.5.24',
    'undici@>=8.0.0 <8.14.1': '8.14.1',
    'seroval@>=1.0.0 <1.8.5': '1.8.5',
    'seroval-plugins@>=1.0.0 <1.8.1': '1.8.1',
    'qs@>=6.0.0 <6.17.1': '6.17.1',
    'smol-toml@>=1.0.0 <1.9.1': '1.9.1',
    'dompurify@>=3.0.0 <3.5.1': '3.5.1',
    'serialize-javascript@>=7.0.0 <7.1.5': '7.1.5',
    'ws@>=8.0.0 <8.23.1': '8.23.1',
    'isomorphic-ws@5.0.0>ws:peer': '*',
    'follow-redirects@>=1.0.0 <1.16.3': '1.16.3',
    'postcss-selector-parser@>=7.0.0 <7.2.1': '7.2.1',
    'react-router@>=8.0.0 <8.5.3': '8.5.3',
  })) {
    assert.equal(
      Object.entries(overrides).find(([key]) => key === selector)?.[1],
      target,
    );
  }
  assert.equal(overrides['undici@>=7.0.0 <7.30.5'], '7.30.5');
  assert.equal(
    overrides['braces@>=3.0.0 <3.0.4'],
    'npm:@bleedingdev/braces@3.0.4',
  );
  assert.equal(overrides['body-parser@>=2.0.0 <2.4.0'], '2.4.0');
});

test('dependency policy admits new releases without maintaining age exceptions', () => {
  const policy = ULTRAMODERN_WORKSPACE_POLICY.pnpm;
  assert.equal(policy.minimumReleaseAge, 0);
  for (const key of [
    'minimumReleaseAgeExclude',
    'minimumReleaseAgeStrict',
    'minimumReleaseAgeIgnoreMissingTime',
  ])
    assert.equal(Object.hasOwn(policy, key), false);
  const producer = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'),
  );
  assert.equal(
    Object.hasOwn(producer.ultramodern, 'bootstrapReleaseAgeExclude'),
    false,
  );
});
