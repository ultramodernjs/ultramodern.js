import { fs, upath } from '@modern-js/utils';
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from 'miniflare';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

const listWorkerModules = (directory: string) =>
  fs
    .readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(?:c|m)?js$/u.test(entry.name))
    .map(entry => path.join(entry.parentPath, entry.name))
    .sort();

export const startWorker = (outputDirectory: string) => {
  const wrangler = fs.readJsonSync(
    path.join(outputDirectory, 'wrangler.json'),
  ) as {
    assets: { binding: string; directory: string; run_worker_first: boolean };
    compatibility_date: string;
    compatibility_flags: string[];
    main: string;
    name: string;
  };
  expect(wrangler.main).toBe('server/index.mjs');
  expect(wrangler.assets).toEqual({
    binding: 'ASSETS',
    directory: './public',
    run_worker_first: true,
  });
  const modulePaths = new Set([
    path.join(outputDirectory, wrangler.main),
    ...listWorkerModules(path.join(outputDirectory, 'server')),
    ...listWorkerModules(path.join(outputDirectory, 'worker')),
  ]);

  return new Miniflare(
    convertV4MiniflareOptions({
      port: 0,
      log: new Log(LogLevel.ERROR),
      workers: [
        {
          name: wrangler.name,
          modules: [...modulePaths].map(modulePath => ({
            path: modulePath,
            type: modulePath.endsWith('.cjs') ? 'CommonJS' : 'ESModule',
          })),
          modulesRoot: outputDirectory,
          compatibilityDate: wrangler.compatibility_date,
          compatibilityFlags: wrangler.compatibility_flags,
          assets: {
            binding: wrangler.assets.binding,
            directory: path.resolve(outputDirectory, wrangler.assets.directory),
            routerConfig: {
              has_user_worker: true,
              invoke_user_worker_ahead_of_assets:
                wrangler.assets.run_worker_first,
            },
          },
        },
      ],
    }),
  );
};
