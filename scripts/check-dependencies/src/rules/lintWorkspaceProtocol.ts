import { styleText } from 'node:util';
import type { PackageJSON } from '..';
import { formatPath } from '../utils';

/**
 * Using "workspace:*" rather than "workspace:^a.b.c" in "devDependencies".
 *
 * @example correct
 * {
 *   "devDependencies": {
 *     "foo": "workspace:*"
 *   }
 * }
 * @example correct
 * {
 *   "devDependencies": {
 *     "bar": "workspace:foo@*"
 *   }
 * }
 *
 * @example incorrect
 * {
 *   "devDependencies": {
 *     "foo": "workspace:^1.0.0"
 *   }
 * }
 */
export function lintWorkspaceProtocol(packageJSONs: PackageJSON[]) {
  let failed = false;

  packageJSONs.forEach(({ path, content }) => {
    const { devDependencies, name } = content;
    if (devDependencies != null) {
      const incorrectKeys: string[] = [];

      for (const key in devDependencies) {
        const value = devDependencies[key];
        if (value === undefined)
          throw new TypeError(`Missing version for ${key}`);

        if (
          value.startsWith('workspace') &&
          value !== 'workspace:*' &&
          !value.includes(name)
        ) {
          incorrectKeys.push(key);
        }
      }

      if (incorrectKeys.length > 0) {
        failed = true;
        const name = styleText('yellow', 'Lint "devDependencies" failed.');
        console.error(`${name}  ${formatPath(path)}
The following dependencies should using "workspace:*" rather than "workspace:^a.b.c":
 - ${incorrectKeys.join('\n - ')}`);
      }
    }
  });

  return failed;
}
