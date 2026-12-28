if (!('runWindowFn' in window) || typeof window.runWindowFn !== 'function') throw new Error('Router data not initialized');
window.runWindowFn();