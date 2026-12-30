import fs from 'node:fs/promises';
import path from 'node:path';
import { nodeDepEmit } from 'ndepe';
import {
  createNodeDeployEntryFilter,
  traceDeployFiles,
} from '../../src/deploy-output/trace-files';
import { temporaryDirectory } from '../temporary-directory';

const writeFile = async (file: string, source: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, source);
};

for (const entry of ['api/index.ts', 'api/custom.mjs']) {
  it(`traces the bundled Effect entry ${entry} and its genuine imports, not unused source roots`, async () => {
    const root = await fs.realpath(
      await temporaryDirectory('effect-deploy-roots-'),
    );
    const outputDirectory = path.join(root, '.output');
    const emitted = entry.replace(/\.ts$/u, '.js');
    const write = (relative: string, contents: string) =>
      writeFile(path.join(root, relative), contents);
    await write(
      'package.json',
      '{"name":"effect-root-proof","private":true}\n',
    );
    await write(entry, 'export default {};\n');
    await write('.output/package.json', '{"type":"module"}\n');
    for (const relative of [
      'index.js',
      'server/config.js',
      'api/unreachable.js',
      'shared/unused.js',
      'src/unused.js',
      'static/asset.js',
      'static-other/keep.js',
      'server/config.js.map',
    ])
      await write(`.output/${relative}`, 'export default {};\n');
    await write(`.output/${emitted}`, "import '../shared/used.js';\n");
    await write('.output/shared/used.js', "import '../src/reached.js';\n");
    await write('.output/src/reached.js', 'export default 42;\n');
    const entryFilter = await createNodeDeployEntryFilter({
      appDirectory: root,
      outputDirectory,
      apiDirectory: path.join(root, 'api'),
      sharedDirectory: path.join(root, 'shared'),
      bff: {
        runtimeFramework: 'effect',
        effect: { entry },
      },
    });
    let entries: string[] = [];
    let traced = new Set<string>();
    await nodeDepEmit({
      appDir: root,
      sourceDir: outputDirectory,
      entryFilter,
      traceFiles: options => {
        entries = options.entryFiles;
        return traceDeployFiles(options).then(result => {
          traced = new Set(
            [...result.fileList].map(file =>
              path
                .relative(
                  outputDirectory,
                  path.resolve(options.base ?? '/', file),
                )
                .split(path.sep)
                .join('/'),
            ),
          );
          return result;
        });
      },
    });
    expect(
      entries
        .map(file =>
          path.relative(outputDirectory, file).split(path.sep).join('/'),
        )
        .sort(),
    ).toEqual(
      [emitted, 'index.js', 'server/config.js', 'static-other/keep.js'].sort(),
    );
    expect(traced).toContain('shared/used.js');
    expect(traced).toContain('src/reached.js');
    expect(traced).not.toContain('shared/unused.js');
    expect(traced).not.toContain('src/unused.js');
    expect(traced).not.toContain('api/unreachable.js');
  });
}

it('retains ordinary, server-only and external Effect SDK source roots', async () => {
  const root = await fs.realpath(
    await temporaryDirectory('ordinary-deploy-roots-'),
  );
  const outputDirectory = path.join(root, '.output');
  const outside = path.join(root, 'node_modules/sdk/index.js');
  await writeFile(outside, 'export default {};\n');
  for (const bff of [
    undefined,
    { runtimeFramework: 'hono' },
    { runtimeFramework: 'effect' },
    {
      runtimeFramework: 'effect',
      effect: { entry: outside },
    },
    { runtimeFramework: 'effect', isCrossProjectServer: true },
  ]) {
    const filter = await createNodeDeployEntryFilter({
      appDirectory: root,
      outputDirectory,
      apiDirectory: path.join(root, 'api'),
      sharedDirectory: path.join(root, 'shared'),
      bff,
    });
    for (const relative of ['api/index.js', 'shared/data.js', 'src/route.js'])
      expect(filter(path.join(outputDirectory, relative))).toBe(true);
    expect(filter(path.join(outputDirectory, 'static/asset.js'))).toBe(false);
    expect(filter(path.join(outputDirectory, 'server/config.js.map'))).toBe(
      false,
    );
  }
});
