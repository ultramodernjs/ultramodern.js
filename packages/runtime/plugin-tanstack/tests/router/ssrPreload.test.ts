import { withModernRouteMatchContext } from '../../src/runtime/outlet';
import { preloadMatchedRouteComponents } from '../../src/runtime/ssrPreload';

describe('preloadMatchedRouteComponents', () => {
  test('preloads each component identity once per SSR pass', async () => {
    const sharedComponent = Object.assign(() => null, {
      preload: rstest.fn(),
    });

    await preloadMatchedRouteComponents({
      routesById: {
        child: {
          options: {
            component: sharedComponent,
          },
        },
        root: {
          options: {
            component: sharedComponent,
            pendingComponent: sharedComponent,
          },
        },
      },
      state: {
        matches: [{ routeId: 'root' }, { routeId: 'child' }],
      },
    } as never);

    expect(sharedComponent.preload).toHaveBeenCalledTimes(1);
  });
});

describe('Modern route preloading', () => {
  test('preserves preload-only modules for hydration and signals TanStack readiness', () => {
    const module = { default: () => null };
    const component = Object.assign(() => null, {
      preload() {
        expect(this).toBe(component);
        return Promise.resolve(module);
      },
    });
    const wrapped = withModernRouteMatchContext(component, 'home');
    return Promise.all([
      expect(wrapped?.load?.()).resolves.toBe(module),
      expect(wrapped?.preload?.()).resolves.toBeUndefined(),
    ]).then(() => undefined);
  });

  test('keeps distinct load and preload failures on their own paths', () => {
    const failure = new Error('preload failed');
    const component = Object.assign(() => null, {
      load: () => Promise.resolve('module'),
      preload: () => Promise.reject(failure),
    });
    const wrapped = withModernRouteMatchContext(component, 'home');
    return Promise.all([
      expect(wrapped?.load?.()).resolves.toBe('module'),
      expect(wrapped?.preload?.()).rejects.toBe(failure),
    ]).then(() => undefined);
  });
});
