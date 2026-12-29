import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { mergeRsbuildConfig, type RsbuildConfig } from '@rsbuild/core';
import {
  type ResolveModernRsbuildConfigOptions,
  resolveModernRsbuildConfig,
} from '../rsbuild';

export type AddonOptions = Pick<
  ResolveModernRsbuildConfigOptions,
  'configPath'
>;

export async function rsbuildFinal(
  config: RsbuildConfig,
  { configPath }: AddonOptions = {},
): Promise<RsbuildConfig> {
  // Use the preview project's builder, including in isolated pnpm workspaces.
  const requireFromProject = createRequire(resolve('package.json'));
  const { stripInheritedConfig } = requireFromProject(
    'storybook-builder-rsbuild',
  );
  const { rsbuildConfig } = await resolveModernRsbuildConfig({
    command: 'storybook',
    ...(configPath === undefined ? {} : { configPath }),
  });
  const { environments, ...shared } = rsbuildConfig;
  const inherited = mergeRsbuildConfig(shared, environments?.['client'] ?? {});
  stripInheritedConfig(inherited, 'the loaded Modern.js config');
  return mergeRsbuildConfig(config, inherited);
}
