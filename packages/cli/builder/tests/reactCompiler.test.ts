import type { Rspack } from '@rsbuild/core';
import { describe, expect, test } from '@rstest/core';
import { join } from 'path';
import { createBuilder } from '../src';
import { parseCommonConfig } from '../src/shared/parseCommonConfig';
import type { BuilderConfig } from '../src/types';

function getSwcTransformOptions(config: Rspack.Configuration) {
  for (const rule of config.module?.rules || []) {
    if (rule === null || typeof rule !== 'object') {
      continue;
    }
    const uses = Array.isArray(rule.use) ? rule.use : [rule.use];
    for (const use of uses) {
      if (
        use !== null &&
        typeof use === 'object' &&
        use.loader?.includes('swc-loader') === true &&
        typeof use.options === 'object'
      ) {
        return (use.options as Rspack.SwcLoaderOptions).jsc?.transform;
      }
    }
  }
  return undefined;
}

async function getBundlerConfig(config: BuilderConfig) {
  const rsbuild = await createBuilder({
    bundlerType: 'rspack',
    config,
    cwd: join(__dirname, '..'),
  });
  const {
    origin: { bundlerConfigs },
  } = await rsbuild.inspectConfig();
  const [bundlerConfig] = bundlerConfigs;
  if (bundlerConfig === undefined)
    throw new Error('Missing bundler configuration');
  return bundlerConfig;
}

describe('source.reactCompiler', () => {
  test('should not enable react compiler by default', async () => {
    const transform = getSwcTransformOptions(await getBundlerConfig({}));

    expect(transform).toBeDefined();
    expect(transform).not.toHaveProperty('reactCompiler');
  });

  test('should enable react compiler when set to true', async () => {
    const transform = getSwcTransformOptions(
      await getBundlerConfig({
        source: {
          reactCompiler: true,
        },
      }),
    );

    expect(transform?.reactCompiler).toEqual(true);
  });

  test('should pass through react compiler options object', async () => {
    const transform = getSwcTransformOptions(
      await getBundlerConfig({
        source: {
          reactCompiler: {
            target: '18',
            compilationMode: 'annotation',
          },
        },
      }),
    );

    expect(transform?.reactCompiler).toEqual({
      target: '18',
      compilationMode: 'annotation',
    });
  });

  test('should apply react compiler to browser environments only', async () => {
    const rsbuild = await createBuilder({
      bundlerType: 'rspack',
      config: {
        source: {
          reactCompiler: true,
        },
        environments: {
          client: { output: { target: 'web' } },
          server: { output: { target: 'node' } },
          workerSSR: { output: { target: 'web-worker' } },
        },
      },
      cwd: join(__dirname, '..'),
    });
    const {
      origin: { bundlerConfigs },
    } = await rsbuild.inspectConfig();
    const transformByName = Object.fromEntries(
      bundlerConfigs.map(config => [
        config.name,
        getSwcTransformOptions(config),
      ]),
    );

    expect(transformByName.client?.reactCompiler).toEqual(true);
    expect(transformByName.server).toBeDefined();
    expect(transformByName.server).not.toHaveProperty('reactCompiler');
    expect(transformByName.workerSSR).toBeDefined();
    expect(transformByName.workerSSR).not.toHaveProperty('reactCompiler');
  });

  test('should not apply react compiler to a web-target worker SSR environment', async () => {
    // Cloudflare deploys build workerSSR with output.target 'web'.
    const rsbuild = await createBuilder({
      bundlerType: 'rspack',
      config: {
        source: {
          reactCompiler: true,
        },
        environments: {
          client: { output: { target: 'web' } },
          workerSSR: { output: { target: 'web' } },
        },
      },
      cwd: join(__dirname, '..'),
    });
    const {
      origin: { bundlerConfigs },
    } = await rsbuild.inspectConfig();
    const transformByName = Object.fromEntries(
      bundlerConfigs.map(config => [
        config.name,
        getSwcTransformOptions(config),
      ]),
    );

    expect(transformByName.client?.reactCompiler).toEqual(true);
    expect(transformByName.workerSSR).toBeDefined();
    expect(transformByName.workerSSR).not.toHaveProperty('reactCompiler');
  });

  test('should not leak reactCompiler into rsbuild source config', async () => {
    const { rsbuildConfig } = await parseCommonConfig({
      source: {
        reactCompiler: true,
      },
    });

    expect(rsbuildConfig.source).not.toHaveProperty('reactCompiler');
  });
});
