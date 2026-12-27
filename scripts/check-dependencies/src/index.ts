import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lintExportsField } from './rules/lintExportsField';
import { lintWorkspaceProtocol } from './rules/lintWorkspaceProtocol';
import { noCyclicWorkspaceDependencies } from './rules/noCyclicWorkspaceDependencies';
import { ROOT } from './utils';

export type PackageJSON = {
  path: string;
  content: {
    name: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    [key: string]: any;
  };
};

function getAllPackageJson(): PackageJSON[] {
  const files = globSync('packages/**/package.json', {
    cwd: ROOT,
    exclude: ['**/node_modules/**'],
  }).map(file => join(ROOT, file));

  return files.map(path => {
    const json = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
    try {
      return { path, content: JSON.parse(json) };
    } catch (error) {
      if (error instanceof SyntaxError) {
        error.message = `${path}: ${error.message}`;
      }
      throw error;
    }
  });
}

function run() {
  const packageJSONs = getAllPackageJson();
  const result = [
    lintExportsField(packageJSONs),
    lintWorkspaceProtocol(packageJSONs),
    noCyclicWorkspaceDependencies(packageJSONs),
  ];

  if (result.some(Boolean)) {
    console.error('Lint package.json failed, please fix the errors.');
    process.exit(1);
  } else {
    console.log('Lint package.json passed.');
  }
}

run();
