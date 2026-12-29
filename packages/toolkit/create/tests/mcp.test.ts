import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mcpApps from '../../mcp-apps/package.json';
import create from '../package.json';

const bin = path.resolve(__dirname, '../bin/run.js');
let workdir: string;
beforeEach(() => {
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-mcp-create-'));
});
afterEach(() => {
  fs.rmSync(workdir, { recursive: true, force: true });
});

it.each(['mcp-apps', 'mcp-apps-mf'])(
  'scaffolds %s with official SDK routes',
  variant => {
    const mf = variant === 'mcp-apps-mf';
    execFileSync(
      process.execPath,
      [
        bin,
        'app',
        '--template',
        'mcp-apps',
        ...(mf ? ['--mf'] : []),
        '--no-agents-md',
      ],
      { cwd: workdir, encoding: 'utf8' },
    );
    const directory = path.join(workdir, 'app');
    const pkg = JSON.parse(
      fs.readFileSync(path.join(directory, 'package.json'), 'utf8'),
    );
    for (const name of [
      '@modelcontextprotocol/server',
      '@modelcontextprotocol/ext-apps',
      'react',
      'react-dom',
      'zod',
    ] as const) {
      const expected = create.devDependencies[name];
      expect(expected).toMatch(/\S/);
      expect(pkg.dependencies[name]).toBe(expected);
    }
    // createBffHandlers loads it by default to read the BFF request context.
    expect(pkg.dependencies['@modern-js/server-runtime']).toMatch(/^\d/);
    expect(pkg.devDependencies.typescript).toBe(
      require('../../../../package.json').devDependencies.typescript,
    );
    const route = fs.readFileSync(
      path.join(directory, 'api/lambda/mcp.ts'),
      'utf8',
    );
    expect(route).toContain('new McpServer(');
    expect(route).toContain('createBffHandlers(createServer)');
    const manifest = JSON.parse(
      fs.readFileSync(path.join(directory, 'mcp-views.json'), 'utf8'),
    );
    expect(manifest.views.todos).toEqual(
      mf ? { expose: './Todos' } : './src/components/Todos.tsx',
    );
    expect(
      fs.existsSync(path.join(directory, 'module-federation.config.ts')),
    ).toBe(mf);
    const tsconfig = JSON.parse(
      fs.readFileSync(path.join(directory, 'tsconfig.json'), 'utf8'),
    );
    expect(tsconfig.include).toContain('api');
    expect(tsconfig.compilerOptions.module).toBeUndefined();
    expect(
      JSON.parse(
        fs.readFileSync(path.join(directory, 'tsconfig.server.json'), 'utf8'),
      ),
    ).toMatchObject({
      extends: './tsconfig.json',
      compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
    });
    expect(
      fs.readFileSync(path.join(directory, 'src/components/Todos.tsx'), 'utf8'),
    ).toContain('McpViewProps');
    expect(
      fs.readFileSync(path.join(directory, 'modern.config.ts'), 'utf8'),
    ).toContain("from '@modern-js/mcp-apps/cli'");
    expect(pkg.dependencies['@modern-js/mcp-apps']).toBe(mcpApps.version);
    expect(pkg.dependencies['@modern-js/plugin-bff']).toBe(create.version);
    expect(pkg.dependencies['@modern-js/runtime']).toBe(create.version);
    expect(pkg.devDependencies['@modern-js/plugin-mcp-apps']).toBeUndefined();
    expect(pkg.scripts.inspect).toBeUndefined();
  },
);
it('supports template flags before the project name', () => {
  execFileSync(process.execPath, [bin, '--template=mcp-apps', 'app', '--sub'], {
    cwd: workdir,
    encoding: 'utf8',
  });
  expect(fs.existsSync(path.join(workdir, 'app/api/lambda/mcp.ts'))).toBe(true);
});
it('rejects MF without the mcp-apps template', () => {
  expect(() =>
    execFileSync(process.execPath, [bin, 'app', '--mf'], {
      cwd: workdir,
      stdio: 'pipe',
    }),
  ).toThrow('--mf requires --template mcp-apps');
});
it('rejects the removed mcp-server template', () => {
  expect(() =>
    execFileSync(process.execPath, [bin, 'app', '--template', 'mcp-server'], {
      cwd: workdir,
      stdio: 'pipe',
    }),
  ).toThrow('--template must be one of: app, mcp-apps');
});
