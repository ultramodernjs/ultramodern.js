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
import {
  isRecord,
  type ResolvedPackageSource,
} from '../src/ultramodern-workspace/types';

const source: ResolvedPackageSource = {
  strategy: 'workspace',
  modernPackageVersion: '3.8.3',
};

test('generated application projects own their emitted build configuration inputs', () => {
  const config = JSON.parse(JSON.stringify(createAppTsConfig(shellApp)));
  assert.ok(config.include.includes('*.config.ts'));
  const apiConfig = JSON.parse(
    JSON.stringify(
      createAppTsConfig(createVerticalDescriptor('catalog', 4101)),
    ),
  );
  assert.ok(apiConfig.include.includes('*.config.ts'));
});

test('generated manifests leave workerd under Miniflare ownership', () => {
  const workspace = createRootPackageJson('cohort', source);
  const app = createAppPackage('cohort', shellApp, source, true);
  for (const manifest of [workspace, app]) {
    assert(isRecord(manifest));
    assert(isRecord(manifest['devDependencies']));
    assert.equal(Object.hasOwn(manifest['devDependencies'], 'workerd'), false);
    const dependencies = manifest['dependencies'] ?? {};
    assert(isRecord(dependencies));
    assert.equal(Object.hasOwn(dependencies, 'workerd'), false);
  }
  assert(isRecord(app) && isRecord(app['dependencies']));
  assert.equal(app['dependencies']['@modern-js/runtime'], 'workspace:*');
});

test('generated workspace lint runs the semantic policy in both modes', () => {
  const root = createRootPackageJson('cohort', source);
  assert(isRecord(root) && isRecord(root['scripts']));
  const scripts = root['scripts'];
  assert(typeof scripts['lint'] === 'string');
  assert(typeof scripts['lint:fix'] === 'string');
  assert(typeof scripts['lint:semantic'] === 'string');
  assert.match(scripts['lint'], /\bpnpm lint:semantic\b/u);
  assert.match(scripts['lint:fix'], /\bpnpm lint:semantic\b/u);
  assert.match(
    scripts['lint:semantic'],
    /\bultramodern-create ultramodern semantic-lint\b/u,
  );
});

test('stock Ultracite presets retain the shipped seven-line MIT notice', () => {
  const packageRoot = path.resolve(__dirname, '..');
  const manifest = JSON.parse(
    fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'),
  );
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
      assert.equal(
        Object.hasOwn(manifest.devDependencies, 'rstack'),
        !options.isSubproject,
      );
      assert.equal(
        Object.hasOwn(manifest.dependencies, '@module-federation/enhanced'),
        options.mf,
      );
      assert.equal(
        Object.hasOwn(
          manifest.devDependencies,
          '@module-federation/modern-js-v3',
        ),
        options.mf,
      );
      for (const name of [
        '@modelcontextprotocol/server',
        '@modelcontextprotocol/ext-apps',
        'zod',
      ]) {
        assert.equal(
          Object.hasOwn(manifest.dependencies, name),
          options.template === 'mcp-apps',
        );
      }
      if (!options.isSubproject) {
        const nodeVersion = fs
          .readFileSync(path.join(root, '.nvmrc'), 'utf8')
          .trim();
        assert.equal(manifest.engines.node, `>=${nodeVersion}`);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test('workspace policy leaves the nested workerd runtime under Miniflare ownership', () => {
  assert.equal(
    Object.hasOwn(ULTRAMODERN_WORKSPACE_POLICY.pnpm.overrides, 'workerd'),
    false,
  );
});

test('generated dependency policy applies current fixes only within each reviewed major', () => {
  const overrides = ULTRAMODERN_WORKSPACE_POLICY.pnpm.overrides;
  for (const [selector, target] of Object.entries({
    '@rspack/core@>=2.3.2 <2.3.7': '2.3.7',
    '@rsbuild/core@>=2.3.2 <2.3.10': '2.3.10',
    'axios@>=1.0.0 <1.23.0': '1.23.0',
    'brace-expansion@>=5.0.0 <5.1.2': '5.1.2',
    'tar@>=7.0.0 <7.5.24': '7.5.24',
    'undici@>=8.0.0 <8.14.1': '8.14.1',
    'seroval@>=1.0.0 <1.9.11': '1.9.11',
    'seroval-plugins@>=1.0.0 <1.9.4': '1.9.4',
    'qs@>=6.0.0 <6.17.1': '6.17.1',
    'smol-toml@>=1.0.0 <1.9.1': '1.9.1',
    'dompurify@>=3.0.0 <3.5.1': '3.5.1',
    'serialize-javascript@>=7.0.0 <7.1.5': '7.1.5',
    'ws@>=8.0.0 <8.23.4': '8.23.4',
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
