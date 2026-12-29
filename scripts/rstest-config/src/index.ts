import {
  defineConfig,
  mergeRstestConfig,
  type ProjectConfig,
  type RstestConfig,
} from '@rstest/core';

const rootDefaults = {
  passWithNoTests: false,
  coverage: {
    enabled: false,
  },
} satisfies RstestConfig;

const projectDefaults = {
  testTimeout: 30000,
  include: ['src/**/*.test.[jt]s?(x)', 'tests/**/*.test.[jt]s?(x)'],
  restoreMocks: true,
  resolve: {
    // Make sure to resolve modern.js packages to their source code in tests because modern.js packages are build slowly in CI.
    conditionNames: ['modern:source', 'require', 'node', 'default'],
  },
} satisfies ProjectConfig;

export const testPreset = defineConfig({ ...rootDefaults, ...projectDefaults });

export const withTestPreset = (config: RstestConfig) => {
  if (config.projects !== undefined && config.projects.length > 0) {
    return defineConfig({
      ...rootDefaults,
      ...config,
      projects: config.projects.map(project =>
        typeof project === 'string'
          ? project
          : {
              ...mergeRstestConfig(projectDefaults, project),
              name: project.name,
            },
      ),
    });
  }
  const mergedConfig = mergeRstestConfig(testPreset, config);
  return defineConfig(mergedConfig);
};

export { defineConfig };
