import path from 'node:path';
import type { Rspack } from '@rsbuild/core';
import loader from '../../../packages/cli/plugin-data-loader/src/cli/loader';

const serverSource = 'export const loader = () => process.env.SECRET;';

function compilerContext(target: string | string[], clientData = true) {
  const resolved: string[] = [];
  const context = {
    _compiler: { options: { target } },
    resourcePath: '/app/routes/page.data.ts',
    resourceQuery: `?loaderId=item&routeId=item&inline=true&action=true${clientData ? '&clientData=true' : ''}`,
    cacheable() {},
    getOptions: () => ({}),
    getResolve:
      ({ extensions = [] }: Rspack.ResolveOptions) =>
      async (directory: string, request: string) => {
        const file = `${path.posix.join(directory, request)}${extensions[0]}`;
        resolved.push(file);
        return file;
      },
  };
  return {
    context: context as unknown as Rspack.LoaderContext<any>,
    resolved,
  };
}

test.each(['node', 'async-node', 'webworker', ['webworker', 'es2024']])(
  'keeps .data server exports on target %s without resolving clientData',
  async target => {
    const { context, resolved } = compilerContext(target);
    expect(await loader.call(context, serverSource)).toBe(serverSource);
    expect(resolved).toEqual([]);
  },
);

test('replaces .data with its sibling .data.client module in the browser', async () => {
  const { context, resolved } = compilerContext('web');
  expect(await loader.call(context, serverSource)).toBe(
    'export * from "/app/routes/page.data.client.ts";',
  );
  expect(resolved).toEqual(['/app/routes/page.data.client.ts']);
});

test('browser server-only .data emits loader/action request proxies without its original source', async () => {
  const { context, resolved } = compilerContext('web', false);
  const result = await loader.call(context, serverSource);
  expect(result).toContain("loader = createRequest('item')");
  expect(result).toContain("action = createActionRequest('item')");
  expect(result).not.toContain('process.env.SECRET');
  expect(resolved).toEqual([]);
});
