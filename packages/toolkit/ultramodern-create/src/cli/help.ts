import { i18n, localeKeys } from '../locale';
import { readCreatePackageJson } from './package-source';

export function showVersion() {
  const createPackage = readCreatePackageJson();
  const name = createPackage.name || '@modern-js/ultramodern-create';
  const version = createPackage.version || 'unknown';
  const message = i18n.t(localeKeys.version.message, { name, version });
  process.stdout.write(`${message}\n`);
  process.exitCode = 0;
}

export function showHelp() {
  const { help } = localeKeys;
  const text = [
    i18n.t(help.title),
    i18n.t(help.description),
    '',
    i18n.t(help.usage),
    i18n.t(help.usageExample),
    '',
    i18n.t(help.options),
    i18n.t(help.optionHelp),
    i18n.t(help.optionVersion),
    i18n.t(help.optionLang),
    '  --renderer <react|solid|octane>  Select the native application renderer.',
    i18n.t(help.optionTailwind),
    i18n.t(help.optionBff),
    i18n.t(help.optionBffRuntime),
    i18n.t(help.optionWorkspace),
    i18n.t(help.optionUltramodernPackageSource),
    i18n.t(help.optionUltramodernPackageVersion),
    i18n.t(help.optionUltramodernPackageRegistry),
    i18n.t(help.optionUltramodernPackageScope),
    i18n.t(help.optionUltramodernPackageNamePrefix),
    i18n.t(help.optionBridge),
    i18n.t(help.optionBridgeParentRoot),
    i18n.t(help.optionBridgeWorkspacePackage),
    i18n.t(help.optionBridgeWorkspacePackageName),
    i18n.t(help.optionBridgeTestAlias),
    i18n.t(help.optionBridgeDependency),
    i18n.t(help.optionBridgeLockfilePolicy),
    i18n.t(help.optionBridgeGate),
    i18n.t(help.optionBridgeGateCwd),
    i18n.t(help.optionBridgeReactSingleton),
    i18n.t(help.optionVertical),
    i18n.t(help.optionVerticalName),
    i18n.t(help.optionDryRun),
    i18n.t(help.optionCodeSmithOverlay),
    i18n.t(help.optionPreset),
    i18n.t(help.optionApiProtocol),
    i18n.t(help.optionHorizontalRemote),
    i18n.t(help.optionNoAgentsMd),
    i18n.t(help.optionAgentsMdOnly),
    '',
    i18n.t(help.examples),
    i18n.t(help.example1),
    i18n.t(help.example2),
    i18n.t(help.example3),
    i18n.t(help.example4),
    i18n.t(help.example5),
    i18n.t(help.example6),
    i18n.t(help.example7),
    i18n.t(help.example8),
    i18n.t(help.example9),
    i18n.t(help.example10),
    i18n.t(help.example11),
    '',
    i18n.t(help.moreInfo),
    '',
  ].join('\n');
  process.stdout.write(`${text}\n`);
  process.exitCode = 0;
}
