import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  rs,
} from '@rstest/core';
import {
  type McpHttpServerConfig,
  mcpAppsPlugin,
  type PluginPackageOptions,
} from '../src/cli';
import { type UiManifest, validateUiManifest } from '../src/manifest';
import {
  createUiViewHandler,
  registerUiResources,
  resolveUiViews,
} from '../src/server/resources';

let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'modern-mcp-'));
  await mkdir(path.join(directory, 'ui'));
  await writeFile(
    path.join(directory, 'ui/card.html'),
    '<html><head></head><body>Hello</body></html>',
  );
});
afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});
const manifest = (): UiManifest => ({
  version: 1,
  assetBase: 'request',
  remotes: {
    app: { entry: 'static/mf-manifest.json', shell: './ui/card.html' },
  },
  views: {
    local: {
      html: './ui/card.html',
      ui: {
        prefersBorder: false,
        csp: { connectDomains: ['https://api.example'] },
        permissions: { clipboardWrite: {} },
      },
    },
    remote: { remote: 'app', expose: './Stats', ui: {} },
  },
});
async function connect(
  value: UiManifest | string | URL,
  options: Parameters<typeof registerUiResources>[1],
) {
  const server = new McpServer({ name: 'test', version: '1' });
  const filename = path.join(directory, `manifest-${crypto.randomUUID()}.json`);
  if (typeof value === 'object' && !(value instanceof URL))
    await writeFile(filename, JSON.stringify(value));
  const uris = await registerUiResources(server, {
    ...options,
    manifest:
      typeof value === 'string' || value instanceof URL ? value : filename,
  });
  const client = new Client({ name: 'test-client', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return {
    uris,
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}
it('resolves files relative to their manifest and keeps UI metadata', async () => {
  const filename = path.join(directory, 'ui-manifest.json');
  await writeFile(filename, JSON.stringify(manifest()));
  const session = await connect(filename, {
    request: new Request('https://app.example/api/mcp'),
  });
  try {
    expect(session.uris['local']).toBe('ui://app/local');
    const uri = session.uris['local'];
    assert(uri !== undefined);
    const result = await session.client.readResource({ uri });
    const [content] = result.contents;
    assert(content !== undefined && 'text' in content);
    expect(content).toMatchObject({
      mimeType: 'text/html;profile=mcp-app',
      text: expect.stringContaining('<base href="https://app.example/">'),
      _meta: {
        ui: {
          prefersBorder: false,
          permissions: { clipboardWrite: {} },
          csp: {
            connectDomains: ['https://api.example', 'https://app.example'],
          },
        },
      },
    });
  } finally {
    await session.close();
  }
});
it('injects fixed MF configuration in the resource, without a tool result', async () => {
  const session = await connect(manifest(), {
    assetBase: 'https://cdn.example/project',
  });
  try {
    const uri = session.uris['remote'];
    assert(uri !== undefined);
    const result = await session.client.readResource({ uri });
    const [content] = result.contents;
    assert(content !== undefined && 'text' in content);
    const html = String(content.text);
    expect(html).toContain(
      '"entry":"https://cdn.example/project/static/mf-manifest.json"',
    );
    expect(html).toContain('"expose":"./Stats"');
    expect(html).toContain('"view":"remote"');
    expect(content._meta).toMatchObject({
      ui: {
        csp: {
          connectDomains: ['https://cdn.example'],
          resourceDomains: ['https://cdn.example'],
        },
      },
    });
  } finally {
    await session.close();
  }
});
it('supports independent absolute remote entries and request HTTPS termination', async () => {
  const value = manifest();
  assert(value.remotes['app'] !== undefined);
  value.remotes['app'].entry = 'https://mf.example/mf-manifest.json';
  const session = await connect(value, {
    request: new Request('http://app.example/api/mcp', {
      headers: { 'x-forwarded-proto': 'https' },
    }),
  });
  try {
    const uri = session.uris['remote'];
    assert(uri !== undefined);
    const result = await session.client.readResource({ uri });
    const [content] = result.contents;
    assert(content !== undefined && 'text' in content);
    expect(String(content.text)).toContain(
      '<base href="https://app.example/">',
    );
    expect(content._meta).toMatchObject({
      ui: {
        csp: { connectDomains: ['https://app.example', 'https://mf.example'] },
      },
    });
  } finally {
    await session.close();
  }
});
it('rejects unsupported versions, missing remotes and path traversal', () => {
  expect(() => validateUiManifest({ ...manifest(), version: 2 })).toThrow(
    'version',
  );
  const value = manifest();
  value.remotes = {};
  expect(() => validateUiManifest(value)).toThrow('Invalid UI manifest view');
  value.views = { local: { html: '../secret', ui: {} } };
  expect(() => validateUiManifest(value)).toThrow('Invalid relative');
});

it('loads a hosted manifest and resolves relative HTML from its URL', async () => {
  const { createServer } = await import('node:http');
  const hosted: UiManifest = {
    version: 1,
    assetBase: 'https://cdn.example/assets/',
    remotes: {},
    views: { hosted: { html: './ui/card.html', ui: {} } },
  };
  const paths: string[] = [];
  const http = createServer((request, response) => {
    paths.push(request.url!);
    if (request.url === '/cards/ui-manifest.json')
      response.end(JSON.stringify(hosted));
    else if (request.url === '/cards/ui/card.html')
      response.end('<html><head></head><body>Hosted</body></html>');
    else response.writeHead(404).end();
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  assert(address !== null && typeof address !== 'string');
  try {
    const session = await connect(
      `http://127.0.0.1:${address.port}/cards/ui-manifest.json`,
      {},
    );
    try {
      const uri = session.uris['hosted'];
      assert(uri !== undefined);
      const result = await session.client.readResource({ uri });
      const [content] = result.contents;
      assert(content !== undefined && 'text' in content);
      expect(content.text).toContain(
        '<base href="https://cdn.example/assets/">',
      );
      expect(paths).toEqual(['/cards/ui-manifest.json', '/cards/ui/card.html']);
    } finally {
      await session.close();
    }
  } finally {
    http.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      http.close(error => (error !== undefined ? reject(error) : resolve())),
    );
  }
});

it('rejects missing or invalid manifests during resource registration', async () => {
  const server = new McpServer({ name: 'test', version: '1' });
  await expect(
    registerUiResources(server, {
      manifest: path.join(directory, 'missing.json'),
    }),
  ).rejects.toThrow('ENOENT');
  const filename = path.join(directory, 'invalid.json');
  await writeFile(filename, JSON.stringify({ ...manifest(), version: 2 }));
  await expect(
    registerUiResources(server, { manifest: filename }),
  ).rejects.toThrow('version');
});

it('keeps request origins isolated when servers share a cached manifest', async () => {
  const filename = path.join(directory, 'shared-origins.json');
  await writeFile(filename, JSON.stringify(manifest()));
  const first = await connect(filename, {
    request: new Request('https://first.example/api/mcp'),
  });
  const second = await connect(filename, {
    request: new Request('https://second.example/api/mcp'),
  });
  try {
    for (const [session, origin] of [
      [first, 'https://first.example'],
      [second, 'https://second.example'],
    ] as const) {
      const uri = session.uris['remote'];
      assert(uri !== undefined);
      const resource = await session.client.readResource({ uri });
      const [content] = resource.contents;
      assert(content !== undefined && 'text' in content);
      expect(String(content.text)).toContain(`<base href="${origin}/">`);
      expect(String(content.text)).toContain(
        `"entry":"${origin}/static/mf-manifest.json"`,
      );
    }
  } finally {
    await first.close();
    await second.close();
  }
});

it.each([
  [
    'development',
    'http://app.example:8088/api/mcp',
    {},
    'ws://app.example:8088',
  ],
  [
    'development',
    'http://app.example/api/mcp',
    { 'x-forwarded-proto': 'https' },
    'wss://app.example',
  ],
  ['production', 'https://app.example/api/mcp', {}, undefined],
])(
  'limits automatic HMR WebSocket permissions to development',
  async (mode, url, headers, expected) => {
    assert(mode === 'production' || mode === 'development');
    const previous = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = mode;
    try {
      const session = await connect(manifest(), {
        request: new Request(url, { headers }),
        mode,
      });
      try {
        const uri = session.uris['local'];
        assert(uri !== undefined);
        const resource = await session.client.readResource({ uri });
        const [content] = resource.contents;
        assert(content !== undefined && 'text' in content);
        const domains = (
          content._meta as {
            ui: { csp: { connectDomains: string[] } };
          }
        ).ui.csp.connectDomains;
        if (expected !== undefined) expect(domains).toContain(expected);
        else expect(domains.some(domain => /^wss?:/.test(domain))).toBe(false);
      } finally {
        await session.close();
      }
    } finally {
      if (previous === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = previous;
    }
  },
);

it('requires an explicit manifest instead of guessing from the working directory', async () => {
  const server = new McpServer({ name: 'missing-manifest', version: '1' });
  await expect(registerUiResources(server)).rejects.toThrow(
    'MCP UI manifest is required',
  );
});

describe('view page URLs', () => {
  async function resolve(
    value: UiManifest,
    options: Parameters<typeof resolveUiViews>[0] = {},
  ) {
    const filename = path.join(directory, `url-${crypto.randomUUID()}.json`);
    await writeFile(filename, JSON.stringify(value));
    return resolveUiViews({ ...options, manifest: filename });
  }

  it('resolves entry routes and encoded card paths against the application rather than the CDN', async () => {
    const value = manifest();
    value.assetBase = 'https://cdn.example/assets/';
    value.views['home'] = {
      entry: 'main',
      url: '/home?tab=todo#today',
      ui: {},
    };
    assert(value.views['remote'] !== undefined);
    assert(value.views['local'] !== undefined);
    value.views['local'].http = true;
    value.views['remote'].http = true;
    value.views['my tasks/一'] = value.views['local'];
    const views = await resolve(value, {
      request: new Request('http://100.96.5.42:8080/api/mcp', {
        headers: {
          'x-forwarded-host': 'app.example',
          'x-forwarded-proto': 'https',
        },
      }),
    });
    assert(views['local'] !== undefined);
    assert(views['remote'] !== undefined);
    assert(views['my tasks/一'] !== undefined);
    assert(views['home'] !== undefined);
    expect(views['home'].url).toBe('https://app.example/home?tab=todo#today');
    expect(views['my tasks/一'].url).toBe(
      'https://app.example/mcp-views/my%20tasks%2F%E4%B8%80',
    );
    expect(views['remote'].url).toBe('https://app.example/mcp-views/remote');
    expect(await views['local'].render()).toContain(
      '<base href="https://cdn.example/assets/">',
    );
  });

  it('uses the explicit application origin before the request origin', async () => {
    const value = manifest();
    value.views = { home: { entry: 'main', url: '/', ui: {} } };
    const views = await resolve(value, {
      request: new Request('http://internal.example/api/mcp'),
      publicBaseUrl: 'https://public.example',
    });
    assert(views['home'] !== undefined);
    expect(views['home'].url).toBe('https://public.example/');
  });

  it('supports absolute entry URLs without a request or application origin', async () => {
    const value = manifest();
    value.views = {
      home: { entry: 'main', url: 'https://app.example/home', ui: {} },
    };
    const home = (await resolve(value))['home'];
    assert(home !== undefined);
    expect(home.url).toBe('https://app.example/home');
  });

  it('keeps resource rendering available without an application origin and reports missing URL configuration on access', async () => {
    const value = manifest();
    value.assetBase = 'https://cdn.example/';
    value.views['home'] = { entry: 'main', ui: {} };
    assert(value.views['local'] !== undefined);
    value.views['local'].http = true;
    const views = await resolve(value);
    const { home, local } = views;
    assert(home !== undefined);
    assert(local !== undefined);
    expect(await local.render()).toContain('<body>Hello</body>');
    expect(() => local.url).toThrow(
      'View URLs require a request or publicBaseUrl',
    );
    expect(() => home.url).toThrow('Entry view home requires a configured URL');
  });

  it.each([
    '//other.example/',
    '/\\other.example/',
    '/with space',
    'javascript:alert(1)',
    'https://user:pass@app.example/',
  ])('rejects ambiguous or unsupported entry URL %s', async url => {
    const value = manifest();
    value.views = { home: { entry: 'main', url, ui: {} } };
    await expect(resolve(value)).rejects.toThrow();
  });

  it.each([
    'https://app.example/path',
    'https://app.example/?query=1',
    'https://app.example/#hash',
  ])(
    'rejects an application origin containing a path, query or fragment: %s',
    async publicBaseUrl => {
      const value = manifest();
      value.views = { home: { entry: 'main', url: '/', ui: {} } };
      const views = await resolve(value, { publicBaseUrl });
      const { home } = views;
      assert(home !== undefined);
      expect(() => home.url).toThrow(
        'publicBaseUrl must be an application origin',
      );
    },
  );
});

async function build(
  servers: Record<string, McpHttpServerConfig>,
  prefix?: string | string[],
  prepare?: (appDirectory: string) => Promise<void>,
  pluginOptions?: PluginPackageOptions,
) {
  const appDirectory = path.join(directory, crypto.randomUUID());
  const distDirectory = path.join(appDirectory, 'dist');
  await mkdir(path.join(appDirectory, 'plugin'), { recursive: true });
  await writeFile(
    path.join(appDirectory, 'plugin/plugin.json'),
    JSON.stringify({ name: 'tasks', version: '1.0.0' }),
  );
  const hooks: Array<() => Promise<void>> = [];
  await prepare?.(appDirectory);
  const plugin = mcpAppsPlugin({
    mcpServers: servers,
    ...(pluginOptions === undefined ? {} : { plugin: pluginOptions }),
  });
  type PluginApi = Parameters<NonNullable<typeof plugin.setup>>[0];
  await plugin.setup?.({
    getAppContext: () => ({ appDirectory, distDirectory }),
    getNormalizedConfig: () => ({ bff: { prefix } }),
    onAfterBuild: (hook: () => Promise<void>) => hooks.push(hook),
    _internalServerPlugins: () => {},
    addWatchFiles: () => {},
    modifyEntrypoints: () => {},
    modifyRsbuildConfig: () => {},
    onAfterCreateCompiler: () => {},
    onDevCompileDone: () => {},
  } as unknown as PluginApi);
  for (const hook of hooks) await hook();
  const result = JSON.parse(
    await readFile(path.join(distDirectory, 'plugin/mcp.json'), 'utf8'),
  ) as { mcpServers: Record<string, { type: string; url: string }> };
  return { ...result, output: path.join(distDirectory, 'plugin') };
}

describe('plugin package MCP endpoints', () => {
  it.each([
    { prefix: undefined, route: '/api/mcp' },
    { prefix: '/custom/', route: '/custom/mcp' },
    { prefix: '/', route: '/mcp' },
    { prefix: ['/first/', '/second'], route: '/first/mcp' },
  ])(
    'packages an origin using the conventional BFF route for prefix $prefix',
    async ({ prefix, route }) => {
      const result = await build(
        {
          tasks: {
            type: 'streamable-http',
            origin: 'https://todo.example.com',
          },
        },
        prefix,
      );
      expect(result.mcpServers).toEqual({
        tasks: {
          type: 'streamable-http',
          url: `https://todo.example.com${route}`,
        },
      });
    },
  );

  it('preserves explicit URL overrides and existing URL-only configurations', async () => {
    const result = await build(
      {
        tasks: {
          type: 'streamable-http',
          origin: 'https://todo.example.com',
          url: 'https://gateway.example.com/custom?tenant=tasks',
        },
        existing: {
          type: 'streamable-http',
          url: 'https://existing.example.com/mcp',
        },
      },
      '/ignored',
    );
    expect(result.mcpServers).toEqual({
      tasks: {
        type: 'streamable-http',
        url: 'https://gateway.example.com/custom?tenant=tasks',
      },
      existing: {
        type: 'streamable-http',
        url: 'https://existing.example.com/mcp',
      },
    });
  });

  it.each([
    'https://todo.example.com/path',
    'https://todo.example.com/?tenant=tasks',
    'https://todo.example.com/#home',
    '//todo.example.com',
    'https://user:pass@todo.example.com',
    'https://todo.example.com/with space',
  ])('rejects invalid deployment origin %s', async origin => {
    await expect(
      build({ tasks: { type: 'streamable-http', origin } }),
    ).rejects.toThrow();
  });
});

describe('optional card HTTP pages', () => {
  it('serves only opted-in cards while retaining resource rendering for all cards', async () => {
    const value = manifest();
    value.views['enabled'] = { html: './ui/card.html', http: true, ui: {} };
    value.views['disabled'] = { html: './ui/card.html', http: false, ui: {} };
    value.views['home'] = { entry: 'main', url: '/', ui: {} };
    const filename = path.join(directory, `http-${crypto.randomUUID()}.json`);
    await writeFile(filename, JSON.stringify(value));
    const handler = createUiViewHandler({ manifest: filename });
    const request = (name: string, method = 'GET') =>
      new Request(`https://app.example/mcp-views/${name}`, { method });
    for (const name of ['local', 'remote', 'disabled', 'home', 'missing']) {
      expect((await handler(request(name)))?.status).toBe(404);
      expect((await handler(request(name, 'POST')))?.status).toBe(404);
    }
    const response = await handler(request('enabled'));
    expect(response?.status).toBe(200);
    expect(await response?.text()).toContain('modern-mcp-bootstrap');
    const head = await handler(request('enabled', 'HEAD'));
    expect(head?.status).toBe(200);
    expect(await head?.text()).toBe('');
    expect((await handler(request('enabled', 'POST')))?.status).toBe(405);
    expect(
      await handler(new Request('https://app.example/other')),
    ).toBeUndefined();
    const views = await resolveUiViews({
      manifest: filename,
      request: request('enabled'),
    });
    const { disabled, local, enabled } = views;
    assert(disabled !== undefined);
    assert(local !== undefined);
    assert(enabled !== undefined);
    expect(enabled.url).toBe('https://app.example/mcp-views/enabled');
    expect(() => local.url).toThrow('requires http: true');
    expect(() => disabled.url).toThrow('requires http: true');
    expect(await local.render()).toContain('<body>Hello</body>');
    const session = await connect(filename, { request: request('enabled') });
    try {
      expect(Object.keys(session.uris)).toEqual([
        'local',
        'remote',
        'enabled',
        'disabled',
      ]);
      const uri = session.uris['local'];
      assert(uri !== undefined);
      const result = await session.client.readResource({ uri });
      const [content] = result.contents;
      assert(content !== undefined && 'text' in content);
      expect(String(content.text)).toContain('<body>Hello</body>');
    } finally {
      await session.close();
    }
  });

  it.each([undefined, ['skills'], ['skills/find/references']])(
    'automatically packages skills and their supporting files with resources %j',
    async resources => {
      const files = {
        'skills/find/SKILL.md':
          '---\nname: find\ndescription: Find tasks\n---\nRead references/guide.md.',
        'skills/find/references/guide.md': 'Use the task lookup tool.',
        'skills/find/scripts/check.mjs': 'console.log("check");',
        'skills/find/assets/icon.svg': '<svg></svg>',
        'skills/check/SKILL.md':
          '---\nname: check\ndescription: Check tasks\n---\nCheck task status.',
      };
      const result = await build(
        {
          tasks: {
            type: 'streamable-http',
            url: 'https://todo.example.com/mcp',
          },
        },
        undefined,
        async appDirectory => {
          for (const [filename, content] of Object.entries(files)) {
            const target = path.join(appDirectory, 'custom-plugin', filename);
            await mkdir(path.dirname(target), { recursive: true });
            await writeFile(target, content);
          }
          await rename(
            path.join(appDirectory, 'plugin/plugin.json'),
            path.join(appDirectory, 'custom-plugin/plugin.json'),
          );
          await writeFile(
            path.join(appDirectory, 'custom-plugin/private.txt'),
            'not a declared resource',
          );
        },
        {
          directory: 'custom-plugin',
          ...(resources === undefined ? {} : { resources }),
        },
      );
      expect(await readdir(result.output)).toEqual([
        'mcp.json',
        'plugin.json',
        'skills',
      ]);
      for (const [filename, content] of Object.entries(files))
        expect(await readFile(path.join(result.output, filename), 'utf8')).toBe(
          content,
        );
      expect(result.mcpServers).toEqual({
        tasks: { type: 'streamable-http', url: 'https://todo.example.com/mcp' },
      });
    },
  );

  it.each(['skills', 'skills/find/references'])(
    'rejects symbolic links at %s in automatically packaged skills',
    async link => {
      await expect(
        build(
          {
            tasks: {
              type: 'streamable-http',
              url: 'https://todo.example.com/mcp',
            },
          },
          undefined,
          async appDirectory => {
            const target = path.join(appDirectory, 'external');
            await mkdir(target);
            await writeFile(
              path.join(target, 'secret.txt'),
              'outside the package',
            );
            const filename = path.join(appDirectory, 'plugin', link);
            await mkdir(path.dirname(filename), { recursive: true });
            await symlink(target, filename);
          },
        ),
      ).rejects.toThrow('Plugin package does not support symbolic links');
    },
  );

  it('rejects a skills file instead of a directory', async () => {
    await expect(
      build(
        {
          tasks: {
            type: 'streamable-http',
            url: 'https://todo.example.com/mcp',
          },
        },
        undefined,
        async appDirectory => {
          await writeFile(
            path.join(appDirectory, 'plugin/skills'),
            'not a directory',
          );
        },
      ),
    ).rejects.toThrow('Plugin skills must be a directory');
  });

  it.each([
    { html: './ui/card.html', http: 'true', ui: {} },
    { entry: 'main', http: true, ui: {} },
  ])('rejects invalid card HTTP declarations $http', async view => {
    const filename = path.join(
      directory,
      `invalid-http-${crypto.randomUUID()}.json`,
    );
    await writeFile(
      filename,
      JSON.stringify({ ...manifest(), views: { card: view } }),
    );
    await expect(resolveUiViews({ manifest: filename })).rejects.toThrow();
  });
});

it.each([
  ['travel.example', 'https://travel.example'],
  ['travel.example:8443, internal.example', 'https://travel.example:8443'],
  ['[2001:db8::1]:8443', 'https://[2001:db8::1]:8443'],
])(
  'uses forwarded host %s for resource HTML, MF entry and CSP',
  async (host, origin) => {
    const session = await connect(manifest(), {
      request: new Request('http://100.96.5.42:8080/api/mcp', {
        headers: {
          'x-forwarded-host': host,
          'x-forwarded-proto': 'https, http',
        },
      }),
    });
    try {
      const uri = session.uris['remote'];
      assert(uri !== undefined);
      const result = await session.client.readResource({ uri });
      const [content] = result.contents;
      assert(content !== undefined && 'text' in content);
      expect(content.text).toContain(`<base href="${origin}/">`);
      expect(content.text).toContain(
        `"entry":"${origin}/static/mf-manifest.json"`,
      );
      expect(content._meta).toMatchObject({
        ui: {
          csp: {
            baseUriDomains: [origin],
            connectDomains: [origin],
            resourceDomains: [origin],
          },
        },
      });
    } finally {
      await session.close();
    }
  },
);

it('keeps an explicit asset base ahead of forwarded hosts', async () => {
  const session = await connect(manifest(), {
    assetBase: 'https://cdn.example/assets/',
    request: new Request('http://100.96.5.42:8080/api/mcp', {
      headers: { 'x-forwarded-host': 'travel.example' },
    }),
  });
  try {
    const uri = session.uris['remote'];
    assert(uri !== undefined);
    const result = await session.client.readResource({ uri });
    const [content] = result.contents;
    assert(content !== undefined && 'text' in content);
    expect(content.text).toContain('<base href="https://cdn.example/assets/">');
    expect(content.text).toContain(
      '"entry":"https://cdn.example/assets/static/mf-manifest.json"',
    );
  } finally {
    await session.close();
  }
});

describe('MCP card tool failure rendering', () => {
  beforeEach(() => {
    rs.resetAllMocks();
  });

  it('shows all error text as escaped text and keeps successful cards unmounted', async () => {
    const { createElement, useRef } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { useApp } = await import('@modelcontextprotocol/ext-apps/react');
    const { createMcpView } = await import('../src/ui/react');
    const result = {
      isError: true,
      content: [
        { type: 'text' as const, text: '<script>permission denied</script>' },
        { type: 'text' as const, text: 'Authorize Riff to continue.' },
      ],
      structuredContent: { code: 'FORBIDDEN', message: 'Permission denied' },
    };
    const app = {
      getHostContext: () => ({}),
    } as unknown as import('@modelcontextprotocol/ext-apps').App;
    rs.mocked(useApp).mockImplementation(options => {
      const delivered = useRef(false);
      options.onAppCreated?.(app);
      if (!delivered.current) {
        delivered.current = true;
        void app.ontoolresult?.(result);
      }
      return { app, isConnected: true, error: null };
    });
    const Card = rs.fn(() => createElement('div', null, 'success'));
    const View = createMcpView(Card, { name: 'test', version: '1' });
    const html = renderToStaticMarkup(createElement(View));
    expect(html).toContain('&lt;script&gt;permission denied&lt;/script&gt;');
    expect(html).toContain('Authorize Riff to continue.');
    expect(html).not.toContain('Tool execution failed');
    expect(Card).not.toHaveBeenCalled();

    const ErrorCard = rs.fn(
      ({
        result: failure,
        mcpApp,
      }: import('../src/ui/react').McpErrorViewProps) => {
        expect(failure).toBe(result);
        expect(mcpApp).toBe(app);
        const details = failure.structuredContent;
        assert(
          typeof details === 'object' &&
            details !== null &&
            'message' in details,
        );
        return createElement('div', null, String(details.message));
      },
    );
    const CustomView = createMcpView(
      Card,
      { name: 'test', version: '1' },
      {},
      { errorView: ErrorCard },
    );
    expect(renderToStaticMarkup(createElement(CustomView))).toBe(
      '<div>Permission denied</div>',
    );
    expect(ErrorCard).toHaveBeenCalled();

    result.content = [{ type: 'text', text: '   ' }];
    expect(renderToStaticMarkup(createElement(View))).toBe(
      '<p role="alert">Tool execution failed</p>',
    );
    result.isError = false;
    expect(renderToStaticMarkup(createElement(View))).toBe(
      '<div>success</div>',
    );
  });
});

rs.mock('@modelcontextprotocol/ext-apps/react', () => ({
  useApp: rs.fn(),
  useHostStyles: rs.fn(),
  useHostFonts: rs.fn(),
  useDocumentTheme: rs.fn(),
  useHostStyleVariables: rs.fn(),
}));
it.each([
  'user@evil.example',
  'app.example/path',
  'app.example?query',
  'app.example#hash',
  'app.example\\evil',
])('rejects a forwarded host containing URL syntax: %s', async host => {
  await expect(
    connect(manifest(), {
      request: new Request('http://100.96.5.42:8080/api/mcp', {
        headers: { 'x-forwarded-host': host },
      }),
    }),
  ).rejects.toThrow('Invalid x-forwarded-host');
});
