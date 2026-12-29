import { styleText } from 'node:util';
import type { PackageJSON } from '..';

function getWorkspaceDeps(content: PackageJSON['content']) {
  const deps = {
    ...content.dependencies,
    ...content.devDependencies,
  };

  return Object.entries(deps)
    .filter(([, value]) => value.includes('workspace'))
    .map(([key]) => key);
}

/**
 * Should not contain cyclic workspace dependencies.
 *
 * @example incorrect
 * {
 *   "name": "foo"
 *   "devDependencies": {
 *     "bar": "workspace:*"
 *   }
 * }
 *
 * {
 *   "name": "bar"
 *   "devDependencies": {
 *     "foo": "workspace:*"
 *   }
 * }
 */
export function noCyclicWorkspaceDependencies(packageJSONs: PackageJSON[]) {
  let failed = false;
  const depsMap = new Map<
    string,
    {
      path: string;
      deps: string[];
    }
  >();

  packageJSONs.forEach(({ path, content }) => {
    depsMap.set(content.name, {
      path,
      deps: getWorkspaceDeps(content),
    });
  });

  const isCyclic = (name: string) => {
    let isCyclic = false;
    const history = new Set();
    const search = (depName: string) => {
      if (history.has(depName)) {
        return;
      }
      history.add(depName);
      if (depName === name) {
        isCyclic = true;
      } else {
        depsMap.get(depName)?.deps.forEach(search);
      }
    };
    depsMap.get(name)?.deps.forEach(search);

    return isCyclic;
  };

  const cyclicPackages = Array.from(depsMap.keys()).filter(isCyclic);

  if (cyclicPackages.length > 0) {
    failed = true;
    const name = styleText(
      'yellow',
      'Lint "no-cyclic-workspace-dependencies" failed.',
    );
    console.error(`${name}
Find cyclic workspace dependencies in following packages:
 - ${cyclicPackages.join('\n - ')}`);
  }

  return failed;
}
