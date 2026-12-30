import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { SourceMap } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { RendererIdentity } from '@modern-js/renderer-core';
import { createRsbuild } from '@rsbuild/core';
import { validateSolidModuleManifest } from '../../src/manifest';
import { pluginSolidRenderer } from '../../src/plugin/compiler';

const packageRoot = path.resolve(__dirname, '../..');
const workerEnvironmentName = 'worker-under-test';
const identity: RendererIdentity = {
  renderer: 'solid',
  appId: 'solid-compiler-test',
  entryName: 'main',
  protocolVersion: 1,
  buildId: createHash('sha256').update('solid-compiler-test').digest('hex'),
};

const page = `import { createSignal, lazy, Loading } from 'solid-js';
const Lazy = lazy(() => import('./Lazy'));
interface Props { readonly label: string }
export function Page(props: Props) {
  const [count, setCount] = createSignal(1);
  return (
    <main>
      <button onClick={() => setCount(count() + 1)}>{props.label}{count()}</button>
      <Loading fallback={<i>wait</i>}><Lazy /></Loading>
    </main>
  );
}
export function fail(): never {
  throw new Error('mapped failure');
}
`;
const server = `import { renderToStream } from '@solidjs/web';
import { fail, Page } from './Page';
export { fail };
export const render = async (manifest: Record<string, never>) =>
  await renderToStream(() => <Page label="count " />, { manifest });
`;

let root: string;

beforeAll(async () => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'solid-compiler-')),
  );
  fs.mkdirSync(path.join(root, 'src'));
  fs.symlinkSync(
    path.join(packageRoot, 'node_modules'),
    path.join(root, 'node_modules'),
    'dir',
  );
  const files = {
    'Page.tsx': page,
    'Lazy.tsx': `export default () => <b>lazy content</b>;\n`,
    'client.tsx': `import { hydrate } from '@solidjs/web';
import { Page } from './Page';
hydrate(() => <Page label="count " />, document.body);
`,
    'server.tsx': server,
  };
  for (const [name, content] of Object.entries(files))
    fs.writeFileSync(path.join(root, 'src', name), content);
  const serverEntry = { source: { entry: { main: './src/server.tsx' } } };
  const rsbuild = await createRsbuild({
    cwd: root,
    rsbuildConfig: {
      mode: 'production',
      logLevel: 'error',
      plugins: [
        pluginSolidRenderer({
          rendererIdentities: () => ({ main: identity }),
          workerEnvironmentName,
        }),
      ],
      tools: { htmlPlugin: false },
      output: { minify: false, sourceMap: true, filenameHash: false },
      environments: {
        client: {
          source: { entry: { main: './src/client.tsx' } },
          output: { target: 'web', distPath: { root: 'dist/client' } },
        },
        node: {
          ...serverEntry,
          output: {
            target: 'node',
            module: true,
            distPath: { root: 'dist/node' },
          },
        },
        // Native workers are `web` module bundles with worker conditions.
        [workerEnvironmentName]: {
          ...serverEntry,
          output: {
            target: 'web',
            module: true,
            distPath: { root: 'dist/worker', js: '' },
          },
          tools: {
            bundlerChain(chain) {
              chain.output
                .library({ type: 'module' })
                .chunkFormat('module')
                .chunkLoading('import');
              chain.resolve.conditionNames.add('worker');
            },
          },
        },
      },
    },
  });
  const { close } = await rsbuild.build();
  await close();
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const clientManifest = () =>
  validateSolidModuleManifest(
    JSON.parse(
      fs.readFileSync(
        path.join(root, 'dist/client/solid-module-manifest.main.json'),
        'utf8',
      ),
    ),
    identity,
    ['src/Lazy.tsx'],
  );

describe.each(['node', 'worker'])('the %s server bundle', name => {
  const file = () => path.join(root, 'dist', name, 'main.js');
  const load = () =>
    import(/* webpackIgnore: true */ file()) as Promise<{
      render(manifest: object): Promise<string>;
    }>;

  it('server-renders hydratable markup and preloads the lazy client chunk', async () => {
    const { modules } = clientManifest();
    const html = await (await load()).render(modules);
    expect(html).toMatch(/<main _hk=\w+><button>/u);
    expect(html).toContain('lazy content');
    expect(html).toContain(modules['src/Lazy.tsx']?.file);
  });

  it('maps compiled output back to the authored TSX', () => {
    const lines = fs.readFileSync(file(), 'utf8').split('\n');
    const line = lines.findIndex(text => text.includes('mapped failure'));
    const column = lines[line]?.indexOf('new Error') ?? -1;
    const map = new SourceMap(
      JSON.parse(fs.readFileSync(`${file()}.map`, 'utf8')),
    );
    const origin = map.findEntry(line, column);
    if (!('originalSource' in origin)) throw new Error('No source mapping');
    expect(origin.originalSource).toMatch(/src\/Page\.tsx$/u);
    expect(origin.originalLine).toBe(
      page.split('\n').findIndex(text => text.includes('mapped failure')),
    );
  });
});

it('keeps the native browser import() of runtime module URLs', () => {
  const directory = path.join(root, 'dist/client/static/js');
  const bundles = fs
    .readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.js'))
    .map(name => fs.readFileSync(path.join(directory, name), 'utf8'))
    .join('\n');
  expect(bundles).toContain('import(entryUrl)');
});
