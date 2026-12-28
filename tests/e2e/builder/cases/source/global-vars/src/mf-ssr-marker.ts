// The builder replaces this exact expression. The browser has no Node process.
declare const process: {
  readonly env: { readonly MODERN_MF_APP_SSR: 'true' | 'false' };
};

document.body.textContent = JSON.stringify({
  type: typeof process.env.MODERN_MF_APP_SSR,
  value: process.env.MODERN_MF_APP_SSR,
});

export {};
