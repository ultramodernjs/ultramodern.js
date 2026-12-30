import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rspack } from '@rsbuild/core';
import { afterAll, expect, it } from '@rstest/core';
import { Effect, Schema } from 'effect';

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// Module Federation shares only work if every build registers its providers.
// Rspack 2.3.3-2.3.5 dropped them when the persistent cache was restored
// (web-infra-dev/rspack#17034), so check a real warm rebuild, not the config.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'builder-mf-warm-'));
afterAll(() =>
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
);

const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
};

const build = () =>
  new Promise<void>((resolve, reject) => {
    const compiler = rspack({
      context: root,
      mode: 'production',
      target: 'node',
      entry: './index.js',
      output: { path: path.join(root, 'dist'), clean: true },
      optimization: { minimize: false },
      cache: {
        type: 'persistent',
        storage: { type: 'filesystem', directory: path.join(root, '.cache') },
      },
      plugins: [
        new rspack.sharing.ProvideSharedPlugin({
          provides: {
            state: { shareKey: 'state', shareScope: 'default', eager: true },
          },
        }),
        new rspack.sharing.ConsumeSharedPlugin({
          consumes: {
            state: {
              shareKey: 'state',
              shareScope: 'default',
              singleton: true,
              eager: true,
              requiredVersion: false,
            },
          },
        }),
      ],
    });
    compiler.run((error, stats) => {
      // Release the persistent cache before the next build or cleanup.
      compiler.close(closeError => {
        const failure = error ?? closeError;
        if (failure !== null && failure !== undefined) reject(failure);
        else if (stats?.hasErrors() === true)
          reject(new Error(stats.toString()));
        else resolve();
      });
    });
  });

const run = () =>
  JSON.parse(
    execFileSync(process.execPath, [path.join(root, 'dist/main.js')], {
      encoding: 'utf8',
    }),
  ) as { providers: string[]; unrelated: number };

it(
  'keeps shared providers after a persistent-cache warm rebuild',
  () =>
    Effect.gen(function* () {
      write(
        'node_modules/state/package.json',
        yield* encodeJson({
          name: 'state',
          version: '1.2.3',
          main: 'index.js',
        }),
      );
      write(
        'node_modules/state/index.js',
        'module.exports = { state: true };\n',
      );
      write(
        'index.js',
        [
          "import 'state';",
          "import unrelated from './unrelated.js';",
          '(async () => {',
          "  await __webpack_init_sharing__('default');",
          '  const providers = Object.keys(__webpack_share_scopes__.default || {});',
          '  console.log(JSON.stringify({ providers, unrelated }));',
          '})();',
          '',
        ].join('\n'),
      );

      write('unrelated.js', 'export default 0;\n');
      yield* Effect.promise(() => build());
      expect(run()).toEqual({ providers: ['state'], unrelated: 0 });

      write('unrelated.js', 'export default 1;\n');
      yield* Effect.promise(() => build());
      expect(run()).toEqual({ providers: ['state'], unrelated: 1 });
    }).pipe(Effect.runPromise),
  60_000,
);
