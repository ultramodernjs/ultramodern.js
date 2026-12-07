import { resolveModernRsbuildConfig } from '@modern-js/app-tools';
import { defineConfig } from '@rsbuild/core';

export default defineConfig(async () => {
  const { rsbuildConfig } = await resolveModernRsbuildConfig({
    command: 'storybook',
  });
  return rsbuildConfig;
});
