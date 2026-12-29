import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkMicroVerticalApiBoundaries,
  checkMicroVerticalApiConsumerFiles,
  type MicroVerticalApiSourceRule,
} from '../microvertical-api-boundary';

const flags = ['--workspace-root', '--baseline-package-directory', '--rules'];

/** A rules module default-exports an array of source rule functions. */
async function loadSourceRules(
  file: string,
): Promise<readonly MicroVerticalApiSourceRule[]> {
  const rules: unknown = (
    await import(
      /* webpackIgnore: true */ pathToFileURL(path.resolve(file)).href
    )
  ).default;
  if (!Array.isArray(rules) || !rules.every(rule => typeof rule === 'function'))
    throw new Error(
      `${file}: default export must be an array of source rule functions, e.g. \`export default [myRule]\``,
    );
  return rules;
}

export async function runMicroVerticalApiCheckCli(
  args = process.argv.slice(2),
  filesOnly = false,
): Promise<number> {
  let workspaceRoot =
    process.env['ULTRAMODERN_WORKSPACE_ROOT'] ?? process.cwd();
  let baselinePackageDirectory: string | undefined;
  const ruleFiles: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index + 1];
    const argument = args[index];
    if (argument === '--help' || argument === '-h') {
      process.stdout.write(
        `${filesOnly ? 'modern-api-check-files' : 'modern-api-check'} [--workspace-root <path>] [--baseline-package-directory <path>] [--rules <module>]...\n${filesOnly ? 'Checks consumer files, contracts, package exports and owner identity. Does not analyze runtime topology; run the strict Effect source phase separately.' : 'Checks consumer files, contracts, package exports, owner identity and runtime topology once per API entry.'}\nThe baseline owner defaults to each contract's native package resolver. --baseline-package-directory requires that exact installed owner for every contract.\n--rules loads a module whose default export is an array of source rules; each rule runs once per workspace source file with the shared module graph.\nWorkspace defaults to ULTRAMODERN_WORKSPACE_ROOT then cwd. Exit codes: 0 valid, 1 consumer violation, 2 tool/configuration failure.\n`,
      );
      return 0;
    }
    if (
      !flags.includes(argument ?? '') ||
      value === undefined ||
      value === '' ||
      value.startsWith('--')
    ) {
      process.stderr.write(
        `Invalid argument: ${argument ?? ''}. Use --help.\n`,
      );
      return 2;
    }
    index += 1;
    if (argument === '--workspace-root') workspaceRoot = value;
    else if (argument === '--rules') ruleFiles.push(value);
    else baselinePackageDirectory = value;
  }
  const sourceRules: MicroVerticalApiSourceRule[] = [];
  for (const file of ruleFiles)
    try {
      sourceRules.push(...(await loadSourceRules(file)));
    } catch (error) {
      process.stderr.write(
        `API tool error: --rules ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 2;
    }
  const result = (
    filesOnly
      ? checkMicroVerticalApiConsumerFiles
      : checkMicroVerticalApiBoundaries
  )({
    workspaceRoot,
    ...(baselinePackageDirectory === undefined
      ? {}
      : { baselinePackageDirectory }),
    sourceRules,
  });
  const messages = [
    ...result.diagnostics.map(diagnostic => `API violation: ${diagnostic}`),
    ...result.toolErrors.map(error => `API tool error: ${error}`),
  ];
  if (messages.length > 0) {
    process.stderr.write(`${messages.join('\n')}\n`);
    return result.toolErrors.length > 0 ? 2 : 1;
  }
  process.stdout.write(
    `UltraModern API ${filesOnly ? 'consumer files' : 'boundary'} check passed.\n`,
  );
  return 0;
}
