import { expect, it } from '@rstest/core';
import { reactProfile } from '../../../src/renderers/react/profile';
import { resolveReactRouterBindings } from '../../../src/renderers/react/router-bindings';

it('uses the declared router when entry metadata is absent', () => {
  const bindings = resolveReactRouterBindings({
    entrypoints: [
      { entryName: 'main-page', entry: '/src/App.tsx', isMainEntry: true },
    ],
    pluginNames: ['@modern-js/plugin-router'],
  });
  expect(bindings['main-page']?.defaultProvider).toEqual({
    framework: 'react-router',
    ...reactProfile.router,
  });
});
