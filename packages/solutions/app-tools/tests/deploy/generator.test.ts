import path from 'node:path';
import vm from 'node:vm';
import { parse } from '@babel/parser';
import * as t from '@babel/types';
import { createConfigOptions } from '@modern-js/plugin/cli';
import type {} from '@modern-js/server-runtime-extensions/server-config';
import { type AppTools, appTools } from '../../src';
import * as deployUtils from '../../src/plugins/deploy/utils' with {
  rstest: 'importActual',
};
import {
  generateHandler,
  serverAppContextTemplate,
} from '../../src/plugins/deploy/utils/generator';

rstest.mock('../../src/plugins/deploy/utils', () => ({
  __esModule: true,
  ...deployUtils,
  normalizePath: (filePath: string) => filePath,
}));

describe('deploy generator', () => {
  it('preserves Windows separators when generated paths are evaluated', () => {
    rstest
      .spyOn(path, 'relative')
      .mockReturnValueOnce('shared')
      .mockReturnValueOnce('api')
      .mockReturnValueOnce('api\\lambda');

    const context = serverAppContextTemplate({
      appDirectory: 'C:\\project',
      sharedDirectory: 'C:\\project\\shared',
      apiDirectory: 'C:\\project\\api',
      lambdaDirectory: 'C:\\project\\api\\lambda',
      metaName: 'modern-js',
      bffRuntimeFramework: 'hono',
    });
    const generatedModule = { exports: {} };

    new vm.Script(`
      module.exports = {
        sharedDirectory: ${context.sharedDirectory},
        apiDirectory: ${context.apiDirectory},
        lambdaDirectory: ${context.lambdaDirectory},
      };
    `).runInNewContext({
      __dirname: '/generated/server',
      module: generatedModule,
      path: path.posix,
    });

    expect(generatedModule.exports).toEqual({
      sharedDirectory: '/generated/server/shared',
      apiDirectory: '/generated/server/api',
      lambdaDirectory: '/generated/server/api\\lambda',
    });
  });
});

function property(object: t.Node, name: string) {
  if (t.isObjectExpression(object)) {
    for (const item of object.properties) {
      if (
        t.isObjectProperty(item) &&
        !item.computed &&
        t.isIdentifier(item.key, { name })
      ) {
        return item.value;
      }
    }
  }
  throw new Error(`Missing generated property: ${name}`);
}

function checkHandler(
  code: string,
  file: string,
  runtime: string,
  prefix: string | undefined,
) {
  const isESM = file.endsWith('.mjs');
  const ast = parse(code, {
    sourceType: isESM ? 'module' : 'script',
    sourceFilename: file,
  });
  const options: unknown[] = [];
  const frameworks: string[] = [];
  t.traverseFast(ast, node => {
    if (!t.isVariableDeclarator(node) || !t.isObjectExpression(node.init))
      return;
    if (t.isIdentifier(node.id, { name: 'dynamicProdOptions' })) {
      const { start, end } = node.init;
      if (start == null || end == null) throw new Error(file);
      options.push(JSON.parse(code.slice(start, end)));
    }
    if (t.isIdentifier(node.id, { name: 'prodServerOptions' })) {
      expect(
        node.init.properties.some(
          item =>
            t.isSpreadElement(item) &&
            t.isIdentifier(item.argument, { name: 'dynamicProdOptions' }),
        ),
        file,
      ).toBe(true);
      const framework = property(
        property(node.init, 'appContext'),
        'bffRuntimeFramework',
      );
      if (!t.isStringLiteral(framework)) throw new Error(file);
      frameworks.push(framework.value);
    }
  });
  expect(frameworks, file).toStrictEqual([runtime]);
  expect(options, file).toStrictEqual([
    {
      config: {
        output: { distPath: { root: '.' } },
        source: {},
        tools: {},
        server: {},
        security: {},
        html: {},
        dev: {},
        bff: prefix === undefined ? {} : { prefix },
      },
    },
  ]);
}

describe('deployment handler defaults', () => {
  const cwd = path.join(__dirname, '../fixtures/subcommand');
  const files = ['node', 'netlify', 'vercel'].flatMap(platform => [
    `${platform}-entry.cjs`,
    `${platform}-entry.mjs`,
  ]);
  for (const prefix of [undefined, '/custom', '/p_plugins/$$/$&/🌐']) {
    const runtime = prefix === undefined ? 'hono' : 'effect';
    it(`serializes ${runtime} server options with prefix ${prefix}`, () =>
      Promise.all([
        createConfigOptions<AppTools>({
          command: 'deploy',
          cwd,
          configFile: path.join(cwd, 'config.ts'),
          config: {
            plugins: [appTools()],
            bff:
              prefix === undefined ? {} : { prefix, runtimeFramework: runtime },
          },
        }),
        Promise.all(files.map(file => deployUtils.readTemplate(file))),
      ]).then(([{ config, getAppContext }, templates]) => {
        for (const [index, file] of files.entries()) {
          const template = templates[index];
          if (template === undefined) throw new Error(file);
          const code = generateHandler({
            template,
            appContext: getAppContext(),
            config,
            isESM: file.endsWith('.mjs'),
          });
          checkHandler(code, file, runtime, prefix);
        }
      }));
  }
});
