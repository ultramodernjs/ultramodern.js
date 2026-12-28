import { expect, it } from '@rstest/core';
import { lazyImport } from '../src/import';

it('loads a lazy class on first use and preserves subclass prototypes', () => {
  class Base {}
  let loads = 0;
  const LazyBase: typeof Base = lazyImport('base', () => () => {
    loads++;
    return Base;
  });
  expect(loads).toBe(0);

  class Derived extends LazyBase {}
  const instance = new Derived();
  expect(instance).toBeInstanceOf(Derived);
  expect(instance).toBeInstanceOf(Base);
  expect(loads).toBe(1);
});
