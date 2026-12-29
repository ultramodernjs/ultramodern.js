import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import appTools from '../../src';
import deployPlugin from '../../src/plugins/deploy';
import { createNetlifyPreset } from '../../src/plugins/deploy/platforms/netlify';
import { createNodePreset } from '../../src/plugins/deploy/platforms/node';
import { createVercelPreset } from '../../src/plugins/deploy/platforms/vercel';
import * as deployUtils from '../../src/plugins/deploy/utils' with {
  rstest: 'importActual',
};

const ndepe = rstest.hoisted(() => ({
  loadCount: 0,
  nodeDepEmit: rstest.fn(),
}));

// The factory only runs when `ndepe` is actually required, so `loadCount`
// tells whether a code path loaded the module.
rstest.mock('ndepe', () => {
  ndepe.loadCount++;
  return { nodeDepEmit: ndepe.nodeDepEmit };
});

// `@modern-js/prod-server` may not be built when unit tests run, so resolve
// it to a fake path. The presets use this helper in ESM projects.
const resolveProdServer = (entry: string) =>
  path.join('/node_modules', entry, 'index.mjs');

rstest.mock('../../src/plugins/deploy/utils', () => ({
  __esModule: true,
  ...deployUtils,
  resolveESMDependency: async (entry: string) => resolveProdServer(entry),
}));

const tempDirs: string[] = [];

const createPresetParams = (needModernServer: boolean) => {
  const appDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'app-deploy-'));
  tempDirs.push(appDirectory);
  const distDirectory = path.join(appDirectory, 'dist');
  fs.mkdirSync(distDirectory, { recursive: true });
  return {
    appContext: {
      appDirectory,
      distDirectory,
      moduleType: 'module',
      entrypoints: [],
      serverPlugins: [],
    } as any,
    outputDirectory: path.join(appDirectory, '.output', '.node-test'),
    modernConfig: {} as any,
    api: {} as any,
    needModernServer,
  };
};

describe('deploy platforms', () => {
  beforeEach(() => {
    ndepe.nodeDepEmit.mockReset();
    rstest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterAll(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Must run first: later tests load `ndepe` on purpose.
  it('does not load ndepe when loading app-tools or the deploy plugin', async () => {
    expect(appTools).toBeTypeOf('function');
    expect(deployPlugin).toBeTypeOf('function');

    // Static deployments skip dependency tracing and never need ndepe.
    const params = createPresetParams(false);
    await createVercelPreset(params).end?.();
    await createNetlifyPreset(params).end?.();

    expect(ndepe.loadCount).toBe(0);
    expect(ndepe.nodeDepEmit).not.toHaveBeenCalled();
  });

  it('loads ndepe to emit dependencies for the node preset', async () => {
    const params = createPresetParams(true);
    await createNodePreset(params).end?.();

    expect(ndepe.loadCount).toBe(1);
    expect(ndepe.nodeDepEmit).toHaveBeenCalledTimes(1);
    expect(ndepe.nodeDepEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        appDir: params.appContext.appDirectory,
        sourceDir: params.outputDirectory,
        includeEntries: [resolveProdServer('@modern-js/prod-server')],
        traceFiles: expect.any(Function),
      }),
    );
  });

  it('selects the Effect runtime bundle rather than its unbundled inputs as trace roots', async () => {
    const params = createPresetParams(true);
    const appDirectory = params.appContext.appDirectory;
    fs.mkdirSync(path.join(appDirectory, 'api'));
    fs.writeFileSync(
      path.join(appDirectory, 'api/index.ts'),
      'export default {};',
    );
    params.modernConfig.bff = { runtimeFramework: 'effect' };
    await createNodePreset(params).end?.();
    const filter = ndepe.nodeDepEmit.mock.calls[0]?.[0].entryFilter;
    expect(filter).toBeTypeOf('function');
    const output = params.outputDirectory;
    expect(filter(path.join(output, 'api/index.js'))).toBe(true);
    expect(filter(path.join(output, 'server/config.js'))).toBe(true);
    expect(filter(path.join(output, 'api/unused.js'))).toBe(false);
    expect(filter(path.join(output, 'shared/unused.js'))).toBe(false);
    expect(filter(path.join(output, 'src/unused.js'))).toBe(false);
  });

  it('emits dependencies for the vercel and netlify presets', async () => {
    const params = createPresetParams(true);
    const { appDirectory } = params.appContext;

    await createVercelPreset(params).end?.();
    await createNetlifyPreset(params).end?.();

    expect(ndepe.nodeDepEmit).toHaveBeenCalledTimes(2);
    expect(ndepe.nodeDepEmit).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        appDir: appDirectory,
        sourceDir: path.join(
          appDirectory,
          '.vercel/output/functions/index.func',
        ),
        traceFiles: expect.any(Function),
      }),
    );
    expect(ndepe.nodeDepEmit).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        appDir: appDirectory,
        sourceDir: path.join(appDirectory, '.netlify/functions'),
        includeEntries: [
          resolveProdServer('@modern-js/prod-server'),
          resolveProdServer('@modern-js/prod-server/netlify'),
        ],
        traceFiles: expect.any(Function),
      }),
    );
  });
});
