'use strict';

const validatorAwareHandlerFactories = new WeakSet();

module.exports = {
  /**
   * @template {Function} TFactory
   * @param {TFactory} factory
   */
  register(factory) {
    validatorAwareHandlerFactories.add(factory);
    return factory;
  },
  /** @param {unknown} factory */
  is(factory) {
    return (
      typeof factory === 'function' &&
      validatorAwareHandlerFactories.has(factory)
    );
  },
};
