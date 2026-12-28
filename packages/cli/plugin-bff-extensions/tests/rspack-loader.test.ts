import os from 'node:os';
import path from 'node:path';
import { fs } from '@modern-js/utils';
import loader from '../src/effect-source-loader/rspack-loader';

async function fixture(
  source = 'export const value: number = 42;',
  extension = 'ts',
) {
  const appDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'effect-rspack-loader-'),
  );
  const entry = path.join(appDir, `api/index.${extension}`);
  await fs.outputFile(entry, source);
  await fs.outputJSON(path.join(appDir, 'package.json'), {
    name: 'effect-loader',
  });
  const run = async (resourceQuery: string, resourcePath = entry) => {
    const callback =
      rstest.fn<ReturnType<ThisParameterType<typeof loader>['async']>>();
    const dependencies: string[] = [];
    await loader.call(
      {
        resourcePath,
        resourceQuery,
        cacheable: () => {},
        async: () => callback,
        getOptions: () => ({
          appDir,
          apiDir: path.join(appDir, 'api'),
          effectEntry: entry,
          port: 8080,
          prefix: '/api',
          target: 'web',
        }),
        addDependency: (file: string) => dependencies.push(file),
      } as never,
      source,
    );
    expect(callback).toHaveBeenCalledTimes(1);
    const [call] = callback.mock.calls;
    if (call === undefined) throw new Error('Missing loader callback');
    return { call, dependencies };
  };
  return { appDir, entry, run };
}

test('source-runtime query strips TypeScript and returns compiled source through one callback', async () => {
  const { appDir, entry, run } = await fixture();
  try {
    const { call, dependencies } = await run('?modern-bff-runtime-source');
    expect(call[0]).toBeUndefined();
    expect(call[1]).toContain('42');
    expect(call[1]).not.toContain(': number');
    expect(dependencies).toContain(entry);
  } finally {
    await fs.remove(appDir);
  }
});

test('unexpected resources and failed code generation report one callback error', async () => {
  const { appDir, run } = await fixture();
  try {
    const sibling = path.join(appDir, 'api/sibling.ts');
    await fs.outputFile(sibling, 'export const value = 1;');
    const unexpected = await run('', sibling);
    expect(unexpected.call[0]?.message).toContain(
      'Unexpected Effect BFF loader resource',
    );
    const invalid = await run('');
    expect(invalid.call[0]).toBeInstanceOf(Error);
    expect(invalid.call[1]).toBeUndefined();
  } finally {
    await fs.remove(appDir);
  }
});

test('source-runtime query compiles TSX without importing a JSX runtime', async () => {
  const { appDir, run } = await fixture(
    `const React = { createElement: (tag: string) => tag };
     export const value = <div />;`,
    'tsx',
  );
  try {
    const { call } = await run('?modern-bff-runtime-source');
    const [error, code, map] = call;
    expect(error).toBeUndefined();
    expect(map).toBeUndefined();
    if (typeof code !== 'string') throw new Error('Expected compiled source');
    const dataUrl = `data:text/javascript,${encodeURIComponent(code)}`;
    await expect(import(dataUrl)).resolves.toMatchObject({ value: 'div' });
  } finally {
    await fs.remove(appDir);
  }
});

test('source-runtime query fails instead of bundling malformed TypeScript', async () => {
  const { appDir, run } = await fixture('export const = ;');
  try {
    const { call } = await run('?modern-bff-runtime-source');
    expect(call[0]?.message).toContain('Unexpected token');
    expect(call[1]).toBeUndefined();
  } finally {
    await fs.remove(appDir);
  }
});
