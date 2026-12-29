import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const require = createRequire(path.join(root, 'package.json'));
/** @type {typeof import('@rsbuild/core')} */
const { createRsbuild } = await import(
  pathToFileURL(require.resolve('@rsbuild/core')).href
);
const { OctaneRspackPlugin } = await import(
  pathToFileURL(require.resolve('@octanejs/rspack-plugin')).href
);
const rsbuild = await createRsbuild({
  cwd: root,
  rsbuildConfig: {
    source: { entry: { index: './src/client.ts' } },
    html: { mountId: 'app' },
    server: { host: '127.0.0.1', port: 40729 },
    output: { distPath: { root: 'dist/dev' } },
    plugins: [
      {
        name: 'ultramodern:octane:admission-host',
        setup(api) {
          api.modifyRspackConfig(
            /** @param {import('@rsbuild/core').Rspack.Configuration} config */ config => {
              if (
                config.plugins === undefined ||
                config.module?.rules === undefined
              )
                throw new Error('Missing Rsbuild plugins or module rules');
              config.plugins.push(
                new OctaneRspackPlugin({
                  root,
                  environment: 'client',
                  transpile: false,
                  parallel: false,
                }),
              );
              config.module.rules.push({
                test: /\.tsrx$/,
                type: 'javascript/auto',
                use: [
                  {
                    loader: 'builtin:swc-loader',
                    options: { detectSyntax: 'auto' },
                  },
                ],
              });
            },
          );
        },
      },
    ],
  },
});
const server = await rsbuild.startDevServer();
console.log(JSON.stringify({ hmrAdmissionUrls: server.urls }));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await server.server.close();
    process.exit();
  });
}
