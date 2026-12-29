import { createNativeModuleCache } from '@modern-js/app-tools-extensions/config';

/** @type {{ deregister(): void } | undefined} */
let registeredPathHooks;

/** @param {Parameters<typeof import('./ts-paths-loader.mjs').initialize>[0]} options */
export const registerPathsLoader = async ({ appDir, baseUrl, paths }) => {
  const { register, registerHooks } = await import('node:module');

  if (typeof registerHooks === 'function') {
    const loader = await import('./ts-paths-loader.mjs');

    await loader.initialize({
      appDir,
      baseUrl,
      paths,
    });

    if (registeredPathHooks === undefined) {
      const cache = createNativeModuleCache(appDir);
      const hooks = registerHooks({
        resolve: (specifier, context, nextResolve) =>
          cache.resolve(specifier, context, (value, currentContext = context) =>
            loader.resolve(value, currentContext, nextResolve),
          ),
        load: cache.load,
      });
      registeredPathHooks = {
        deregister() {
          hooks.deregister();
          cache.dispose();
          registeredPathHooks = undefined;
        },
      };
    }

    return registeredPathHooks;
  }

  return register('./ts-paths-loader.mjs', import.meta.url, {
    data: {
      appDir,
      baseUrl,
      paths,
    },
  });
};
