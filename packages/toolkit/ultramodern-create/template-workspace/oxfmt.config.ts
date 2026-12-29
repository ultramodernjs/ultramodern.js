import { defineConfig } from 'oxfmt';
import ultracite from 'ultracite/oxfmt';

export default defineConfig({
  ...ultracite,
  ignorePatterns: [
    '.agents',
    '.codex/skills',
    '.output',
    '**/*.json',
    '**/*.{md,markdown,mdown,mdwn,mkd,mkdn,mkdown,mdx}',
    'dist',
    'node_modules',
    'repos/**',
    '.modern',
    '.modernjs',
    '**/modern-tanstack/**',
    '**/routeTree.gen.*',
    '**/src/routes/ultramodern-route-metadata.ts',
  ],
  printWidth: 120,
  singleQuote: true,
  trailingComma: 'all',
});
