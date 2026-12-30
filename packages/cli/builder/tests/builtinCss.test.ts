import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, rs, test } from '@rstest/core';
import { type BuilderConfig, createBuilder } from '../src';

const roots: string[] = [];

afterEach(async () => {
  rs.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map(root => rm(root, { recursive: true, force: true })),
  );
});

async function build(
  sources: Record<string, string>,
  config: BuilderConfig = {},
) {
  // Class names hash the path from the app root, so the root must be real.
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'modern-builtin-css-')),
  );
  roots.push(root);
  await Promise.all(
    Object.entries({ 'package.json': '{}', ...sources }).map(
      async ([name, content]) => {
        const file = join(root, name);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, content);
      },
    ),
  );
  const builder = await createBuilder({
    bundlerType: 'rspack',
    cwd: root,
    config: {
      ...config,
      source: { entry: { main: join(root, 'index.js') } },
      environments: {
        client: {
          output: { target: 'web' },
          ...config.environments?.['client'],
        },
        server: {
          output: { target: 'node', distPath: { root: 'dist/server' } },
          ...config.environments?.['server'],
        },
      },
      output: {
        distPath: { root: 'dist' },
        filenameHash: false,
        polyfill: 'off',
        disableTsChecker: true,
        overrideBrowserslist: ['chrome 87'],
        ...config.output,
      },
      splitChunks: false,
      tools: { htmlPlugin: false },
      performance: { buildCache: false, printFileSize: false },
    },
  });
  const { close } = await builder.build();
  await close();

  const dist = join(root, 'dist');
  const files: Record<string, string> = {};
  for (const entry of await readdir(dist, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isFile()) {
      const file = join(entry.parentPath, entry.name);
      files[relative(dist, file).replace(/\\/g, '/')] = await readFile(
        file,
        'utf8',
      );
    }
  }
  const run = (name: string) => {
    const context: Record<string, unknown> = { module: { exports: {} } };
    context['self'] = context;
    context['globalThis'] = context;
    runInNewContext(files[name] ?? '', context);
    return JSON.parse(JSON.stringify(context['result'])) as Record<
      string,
      Record<string, string>
    >;
  };
  return {
    files,
    css: files['static/css/main.css'] ?? '',
    client: () => run('static/js/main.js'),
    server: () => run('server/main.js'),
  };
}

const modes = [
  { name: 'css-loader', css: false },
  { name: 'built-in CSS', css: true },
];

describe.each(modes)('styles with $name', ({ css }) => {
  test.each(['development', 'production'])(
    'server and client agree on CSS Modules class names in %s',
    async mode => {
      rs.stubEnv('NODE_ENV', mode);
      const {
        files,
        css: styles,
        client,
        server,
      } = await build(
        {
          'index.js': `import a from './a.module.css';
import s from './s.module.scss';
import l from './l.module.less';
globalThis.result = { a, s, l };`,
          'a.module.css': `.foo-bar { color: red; }
.composed { composes: shared from './b.module.css'; color: blue; }
:global(.plain) .foo-bar { color: lime; }
.outer { & .inner { user-select: none; } }`,
          'b.module.css': '.shared { color: orange; }',
          's.module.scss': '$c: #123456; .sass { .kid { color: $c; } }',
          'l.module.less': '@c: #654321; .less { .kid { color: @c; } }',
        },
        { css },
      );
      const { a, s, l } = client();
      expect(server()).toEqual({ a, s, l });
      expect(a?.['fooBar']).toBe(a?.['foo-bar']);
      expect(a?.['composed']?.split(' ')).toHaveLength(2);

      const compact = styles.replace(/\\/g, '').replace(/\s/g, '');
      const [composed, shared] = a?.['composed']?.split(' ') ?? [];
      for (const rule of [
        `.${a?.['foo-bar']}{color:red`,
        `.${composed}{color:`,
        `.${shared}{color:orange`,
        `.plain.${a?.['foo-bar']}{color:`,
        `.${a?.['outer']}.${a?.['inner']}{`,
        `.${s?.['sass']}.${s?.['kid']}{color:#123456`,
        `.${l?.['less']}.${l?.['kid']}{color:#654321`,
      ]) {
        expect(compact).toContain(rule);
      }
      expect(
        Object.keys(files).filter(
          file => file.startsWith('server/') && file.includes('.css'),
        ),
      ).toEqual([]);
    },
  );

  test('disableCssModuleExtension distinguishes application styles from dependency styles', async () => {
    rs.stubEnv('NODE_ENV', 'production');
    const {
      css: styles,
      client,
      server,
    } = await build(
      {
        'index.js': `import app from './app.css';
import './app.global.css';
import 'pkg/plain.css';
import dep from 'pkg/dep.module.css';
globalThis.result = { app, dep };`,
        'app.css': '.app { color: red; }',
        'app.global.css': '.global { color: green; }',
        'node_modules/pkg/package.json': '{"name":"pkg"}',
        'node_modules/pkg/plain.css': '.plain { color: blue; }',
        'node_modules/pkg/dep.module.css': '.dep { color: lime; }',
      },
      { css, output: { disableCssModuleExtension: true } },
    );
    const { app, dep } = client();
    expect(server()).toEqual({ app, dep });
    expect(app?.['app']).toMatch(/^app-.+/);
    expect(dep?.['dep']).toMatch(/^dep-.+/);
    expect(styles).toContain(`.${app?.['app']}{`);
    expect(styles).toContain(`.${dep?.['dep']}{`);
    expect(styles).toContain('.global{');
    expect(styles).toContain('.plain{');
  });

  test.each([
    { mode: 'development', sourceMap: undefined, js: true, css: true },
    { mode: 'production', sourceMap: undefined, js: true, css: false },
    { mode: 'production', sourceMap: { css: true }, js: true, css: true },
    { mode: 'development', sourceMap: { css: false }, js: true, css: false },
    { mode: 'production', sourceMap: false, js: false, css: false },
  ])(
    'emits JS and CSS source maps separately: $mode $sourceMap',
    async ({ mode, sourceMap, js, css: cssMap }) => {
      rs.stubEnv('NODE_ENV', mode);
      const { files } = await build(
        {
          'index.js': "import './a.css'; globalThis.result = {};",
          'a.css': '.a { color: red; }',
        },
        { css, output: sourceMap === undefined ? {} : { sourceMap } },
      );
      expect('static/js/main.js.map' in files).toBe(js);
      expect('server/main.js.map' in files).toBe(js);
      expect('static/css/main.css.map' in files).toBe(cssMap);
      if (mode === 'production') {
        // Browser maps stay hidden, server maps are linked.
        expect(files['static/js/main.js']).not.toContain('sourceMappingURL');
        expect(files['server/main.js']?.includes('sourceMappingURL')).toBe(js);
      }
    },
  );
});

test('an environment overrides the shared css option', async () => {
  rs.stubEnv('NODE_ENV', 'production');
  const sources = {
    'index.js': "import a from './a.module.css'; globalThis.result = { a };",
    'a.module.css': '.a { color: red; }',
  };
  const builtin = await build(sources, { css: true });
  const legacy = await build(sources);
  const mixed = await build(sources, {
    environments: { client: { css: true } },
  });
  expect(mixed.client()).toEqual(builtin.client());
  expect(mixed.server()).toEqual(legacy.server());
});

test.each(['development', 'production'])(
  'built-in CSS minifies injected styles only in production (%s)',
  async mode => {
    rs.stubEnv('NODE_ENV', mode);
    const { files } = await build(
      {
        'index.js': "import './a.css';",
        'a.css': '/* ordinary comment */ .a { color: red; }',
      },
      { css: { exportType: 'style' } },
    );
    expect(files['static/css/main.css']).toBeUndefined();
    expect(files['static/js/main.js']?.includes('ordinary comment')).toBe(
      mode === 'development',
    );
  },
);
