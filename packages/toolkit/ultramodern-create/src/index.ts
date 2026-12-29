import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgentsMd } from './agents-md';
import { CLI_INPUT_ERROR, invalidInput } from './cli/failure';
import {
  collectPositionalArgs,
  DRY_RUN_FLAG,
  detectApiProtocolFlag,
  detectCodeSmithOverlays,
  detectDryRunFlag,
  detectExplicitTailwindFlag,
  detectHorizontalRemoteFlag,
  detectLanguage,
  detectPresetFlag,
  detectRendererFlag,
  detectTailwindFlag,
  readBridgeCliOptions,
  resolveVerticalCliInput,
  VERTICAL_FLAG,
  validateBffRuntime,
} from './cli/flags';
import { showHelp, showVersion } from './cli/help';
import {
  detectUltramodernPackageSource,
  getBleedingDevFrameworkVersion,
  isBleedingDevCreatePackage,
  readCreatePackageJson,
  resolveWorkspacePackageSource,
} from './cli/package-source';
import { initializeGeneratedGitRepository } from './cli/project-setup';
import { getProjectName } from './cli/prompts';
import { i18n, localeKeys } from './locale';
import { runUltramodernToolingCli } from './ultramodern-tooling/commands';
import {
  addUltramodernVertical,
  generateUltramodernWorkspace,
  planUltramodernVertical,
} from './ultramodern-workspace';
import { recoverFreshWorkspaceTransactions } from './ultramodern-workspace/add-vertical/transaction';
import { hasUltramodernBridgeCliOptions } from './ultramodern-workspace/bridge-config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const templateDir = [
  path.resolve(__dirname, '../template-workspace'),
  path.resolve(__dirname, '../../template-workspace'),
].find(candidate => fs.existsSync(candidate));

if (templateDir === undefined) {
  throw new Error('Unable to locate the UltraModern workspace templates');
}
const availableTemplateDir = templateDir;

i18n.changeLanguage({ locale: detectLanguage() });

async function main() {
  const args = process.argv.slice(2);

  if (args[0] === 'ultramodern') {
    process.exitCode = await runUltramodernToolingCli(args.slice(1));
    return;
  }

  if (args.includes('--help') || args.includes('-h')) {
    showHelp();
    return;
  }

  if (args.includes('--version') || args.includes('-v')) {
    showVersion();
    return;
  }

  // Mode for existing projects: refresh agent instructions without reserving
  // a positional project name.
  if (args.includes('--agents-md-only')) {
    const valueFlags = ['--lang', '-l'];
    const hasProjectName = args.some(
      (arg, index) =>
        !arg.startsWith('-') && !valueFlags.includes(args[index - 1] ?? ''),
    );
    if (hasProjectName || args.includes('--no-agents-md')) {
      throw invalidInput(i18n.t(localeKeys.error.agentsMdOnlyConflict));
    }
    runAgentsMd(availableTemplateDir, process.cwd());
    return;
  }

  validateBffRuntime(args);
  const dryRun = detectDryRunFlag(args);
  const verticalInput = resolveVerticalCliInput(args);
  const renderer = detectRendererFlag(args);
  if (verticalInput.addVertical && renderer !== undefined) {
    throw new Error(
      'Add commands resolve the renderer from modern.config. --renderer is only supported for initial generation.',
    );
  }
  const overlays = detectCodeSmithOverlays(args);
  const bridgeRequested = hasUltramodernBridgeCliOptions(args);

  if (dryRun && !verticalInput.addVertical) {
    throw invalidInput(
      `${DRY_RUN_FLAG} is currently supported only with ${VERTICAL_FLAG}`,
    );
  }

  if (verticalInput.addVertical && bridgeRequested) {
    throw invalidInput(
      'Bridge options are supported only when creating a new UltraModern workspace.',
    );
  }

  const bridge = readBridgeCliOptions(args);

  if (!dryRun) {
    process.stdout.write(`\n${i18n.t(localeKeys.message.welcome)}\n\n`);
  }

  const createPackage = readCreatePackageJson();
  const version = createPackage.version || 'latest';
  const ultramodernPackageVersion = isBleedingDevCreatePackage(createPackage)
    ? getBleedingDevFrameworkVersion(createPackage, version)
    : version;

  if (verticalInput.addVertical) {
    const overridePackageSource = args.some(arg =>
      arg.startsWith('--ultramodern-package-'),
    )
      ? detectUltramodernPackageSource(
          args,
          ultramodernPackageVersion,
          createPackage,
        )
      : undefined;
    const preset = detectPresetFlag(args);
    const apiProtocol = detectApiProtocolFlag(args);
    const horizontalRemote = detectHorizontalRemoteFlag(args);
    const enableTailwind = detectExplicitTailwindFlag();
    const verticalOptions = {
      workspaceRoot: process.cwd(),
      name: verticalInput.name,
      modernVersion: version,
      ...(enableTailwind !== undefined ? { enableTailwind } : {}),
      ...(overlays !== undefined ? { overlays } : {}),
      ...(overridePackageSource !== undefined
        ? { packageSource: overridePackageSource }
        : {}),
      ...(preset !== undefined ? { preset } : {}),
      ...(apiProtocol !== undefined ? { apiProtocol } : {}),
      ...(horizontalRemote ? { horizontalRemote: true } : {}),
    };

    if (dryRun) {
      const plan = await planUltramodernVertical(verticalOptions);
      process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
      return;
    }

    await addUltramodernVertical(verticalOptions);

    const dim = '\x1b[2m\x1b[3m';
    const reset = '\x1b[0m';

    process.stdout.write(
      `${i18n.t(localeKeys.message.success)}\n\n${dim}   pnpm check${reset}\n\n`,
    );
    return;
  }

  if (collectPositionalArgs(args).length === 0)
    recoverFreshWorkspaceTransactions(process.cwd());
  const { name: projectName, useCurrentDir } = await getProjectName();
  const targetDir = useCurrentDir
    ? process.cwd()
    : path.isAbsolute(projectName)
      ? projectName
      : path.resolve(process.cwd(), projectName);
  const generatedPackageName =
    useCurrentDir || path.isAbsolute(projectName)
      ? path.basename(targetDir)
      : projectName;

  recoverFreshWorkspaceTransactions(targetDir);
  if (fs.existsSync(targetDir)) {
    const files = fs.readdirSync(targetDir);
    if (files.length > 0) {
      throw invalidInput(
        i18n.t(localeKeys.error.directoryExists, { projectName }),
      );
    }
  }

  const packageSource = resolveWorkspacePackageSource(
    args,
    createPackage,
    detectUltramodernPackageSource(
      args,
      ultramodernPackageVersion,
      createPackage,
    ),
  );
  const generateAgentFiles = !args.includes('--no-agents-md');
  await generateUltramodernWorkspace({
    targetDir,
    packageName: generatedPackageName,
    modernVersion: version,
    enableTailwind: detectTailwindFlag(),
    ...(bridge !== undefined ? { bridge } : {}),
    ...(overlays !== undefined ? { overlays } : {}),
    packageSource,
    generateAgentFiles,
    ...(renderer !== undefined ? { renderer } : {}),
  });
  const initializedGitRepository = initializeGeneratedGitRepository(targetDir);

  const dim = '\x1b[2m\x1b[3m';
  const reset = '\x1b[0m';

  const lines = [i18n.t(localeKeys.message.success), ''];
  if (generateAgentFiles) {
    lines.push(i18n.t(localeKeys.message.agentsMd), '');
  }
  lines.push(i18n.t(localeKeys.message.nextSteps));
  if (!useCurrentDir) {
    lines.push(
      `${dim}   ${i18n.t(localeKeys.message.step1, { projectName })}${reset}`,
    );
  }
  lines.push(
    `${dim}   ${i18n.t(localeKeys.message.step2)}${reset}`,
    `${dim}   pnpm check${reset}`,
  );
  if (initializedGitRepository) {
    lines.push(
      i18n.t(localeKeys.message.initialCommit),
      `${dim}   git add .${reset}`,
      `${dim}   git commit -m "chore: initial UltraModern scaffold"${reset}`,
    );
  }
  lines.push(`${dim}   ${i18n.t(localeKeys.message.step3)}${reset}`, '', '');
  process.stdout.write(lines.join('\n'));
}

main().catch((error: unknown) => {
  if (
    error instanceof Error &&
    'code' in error &&
    error.code === CLI_INPUT_ERROR
  ) {
    process.exitCode = 1;
    process.stderr.write(`${error.message}\n`);
    return;
  }
  console.error(i18n.t(localeKeys.error.createFailed), error);
  process.exit(1);
});
