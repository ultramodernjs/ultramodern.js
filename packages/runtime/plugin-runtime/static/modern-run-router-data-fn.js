if (!('runRouterDataFn' in window) || typeof window.runRouterDataFn !== 'function') throw new Error('Router data not initialized');
window.runRouterDataFn();