import { createRequire } from 'node:module';

// The native TS7 packages do not expose the classic checker/AST API. Reuse
// prebundle's existing analysis library, never a compiler selected from PATH
// or the project being inspected. Snapshots neither emit nor run builds.
const prebundle = createRequire(
  new URL('../prebundle/package.json', import.meta.url),
);
export const ts = prebundle('@typescript/typescript6');
