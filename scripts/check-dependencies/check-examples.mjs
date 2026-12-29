import { readWorkspace, slash } from './workspace.mjs';

const root = process.cwd();

try {
  const packages = await readWorkspace(root);
  const examples = packages.filter(pkg =>
    slash(pkg.path).startsWith('examples/'),
  );
  const local = new Set(packages.map(pkg => pkg.manifest.name));
  const diagnostics = [];
  for (const { path, manifest } of examples) {
    const file = `${slash(path)}/package.json`;
    if (manifest.private !== true)
      diagnostics.push(`${file}: examples must be private`);
    if (!/^@examples\/[^/.][^/]*$/.test(manifest.name ?? '')) {
      diagnostics.push(
        `${file}: name ${JSON.stringify(manifest.name)} must match "@examples/*"`,
      );
    }
    for (const section of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
    ]) {
      for (const [name, value] of Object.entries(manifest[section] ?? {})) {
        if (
          name.startsWith('@modern-js/') &&
          local.has(name) &&
          value !== 'workspace:*'
        ) {
          diagnostics.push(
            `${file}: ${section}.${name} is ${JSON.stringify(value)}, expected "workspace:*"`,
          );
        }
      }
    }
  }
  for (const diagnostic of diagnostics) process.stderr.write(`${diagnostic}\n`);
  process.stdout.write(`Checked ${examples.length} user example manifests\n`);
  if (Boolean(diagnostics.length)) process.exitCode = 1;
} catch (cause) {
  const error =
    typeof cause === 'object' && cause !== null && 'message' in cause
      ? cause
      : { message: undefined };
  process.stderr.write(
    `User example dependency check failed: ${error.message}\n`,
  );
  process.exitCode = 2;
}
