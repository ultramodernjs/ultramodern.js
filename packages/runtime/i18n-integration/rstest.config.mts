import type { ProjectConfig } from '@rstest/core';
import { withTestPreset } from '@scripts/rstest-config';

const commonConfig: ProjectConfig = {
  setupFiles: ['@scripts/rstest-config/setup.ts'],
  globals: true,
  tools: { swc: { jsc: { transform: { react: { runtime: 'automatic' } } } } },
};

export default {
  projects: [
    withTestPreset({
      name: 'i18n-integration-node',
      testEnvironment: 'node',
      include: [
        'tests/cli.test.ts',
        'tests/server.test.ts',
        'tests/runtimeRegistration.test.tsx',
        'tests/runtimeBoundary.test.ts',
        'tests/federatedI18nBoundary.test.tsx',
        'tests/federationRegistration.test.tsx',
      ],
      extends: commonConfig,
    }),
    withTestPreset({
      name: 'i18n-integration-client',
      testEnvironment: 'happy-dom',
      include: [
        'tests/navigation.test.tsx',
        'tests/strategyIsolation.client.test.tsx',
        'tests/federatedI18nBoundary.client.test.tsx',
      ],
      extends: commonConfig,
    }),
  ],
};
