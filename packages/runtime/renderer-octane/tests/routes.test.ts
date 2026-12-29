// The native compiler host must transform the Octane router's published .tsrx
// dependencies before these tests execute. The admission runner imports the
// same assertions from this fixture without a React test compilation preset.
import * as contracts from './fixtures/routes-lifecycle';

describe('native Octane filesystem routes and serialization', () => {
  const { nativeRouterActionRedirect: _redirect, ...unparameterized } =
    contracts;
  for (const [name, contract] of Object.entries(unparameterized)) {
    // Native mounts and parameterized action redirects run in the browser project.
    if (
      [
        'nativeDataCompletionCommitFailure',
        'nativeRouterActionOwnerDisposal',
        'nativeRouterPreloadAndInvalidationCounts',
        'nativeRouterReversedPendingNavigation',
        'nativeRouterRouteChainHydration',
      ].includes(name)
    )
      continue;
    test(name, contract);
  }
});
