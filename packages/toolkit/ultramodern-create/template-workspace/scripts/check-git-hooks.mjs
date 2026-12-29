import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';

const gitDir = path.resolve('.git');
const hooks = path.join(gitDir, 'hooks');
if (lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory() !== true) {
  throw new Error(
    'Hooks require a standalone Git repository at the workspace root. Run git init here first; parent and linked worktree hooks are not changed.',
  );
}

const hooksPath = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], {
  encoding: 'utf8',
}).trim();
if (
  path.resolve(hooksPath) !== hooks ||
  lstatSync(hooks, { throwIfNoEntry: false })?.isSymbolicLink() === true
) {
  throw new Error(
    'Refusing to install hooks outside the workspace .git/hooks directory.',
  );
}

for (const hook of ['pre-commit', 'pre-push']) {
  if (
    lstatSync(path.join(hooks, hook), { throwIfNoEntry: false }) !== undefined
  ) {
    throw new Error(`Refusing to replace existing ${hook} hook.`);
  }
}
