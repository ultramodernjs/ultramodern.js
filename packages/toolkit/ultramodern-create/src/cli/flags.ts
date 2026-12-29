import { i18n, localeKeys } from '../locale';
import {
  parseUltramodernBridgeCliOptions,
  ultramodernBridgeCliBooleanFlags,
  ultramodernBridgeCliValueFlags,
} from '../ultramodern-workspace/bridge-config';
import { isApplicationRenderer } from '../ultramodern-workspace/renderer-profile';
import type { ApplicationRenderer } from '../ultramodern-workspace/types';
import { invalidInput } from './failure';

export const WORKSPACE_PROTOCOL_FLAG = '--workspace';
export const DRY_RUN_FLAG = '--dry-run';
export const VERTICAL_FLAG = '--vertical';
const VERTICAL_NAME_FLAG = '--vertical-name';
export const CODESMITH_OVERLAY_FLAG = '--codesmith-overlay';
export const PRESET_FLAG = '--preset';
export const API_PROTOCOL_FLAG = '--api-protocol';
export const HORIZONTAL_REMOTE_FLAG = '--horizontal-remote';
export const RENDERER_FLAG = '--renderer';
const SUPPORTED_PRESETS = ['full-stack', 'api-only', 'ui-only'] as const;
const SUPPORTED_API_PROTOCOLS = ['rest', 'rpc'] as const;

export type VerticalPresetFlag = (typeof SUPPORTED_PRESETS)[number];
export type ApiProtocolFlag = (typeof SUPPORTED_API_PROTOCOLS)[number];

const BFF_FLAG = '--bff';
const BFF_RUNTIME_OPTION = '--bff-runtime';
const SUPPORTED_BFF_RUNTIMES = ['effect'] as const;

function isSeparateValue(value: string | undefined): value is string {
  return value !== undefined && value !== '' && !value.startsWith('-');
}

export function getOptionValue(
  args: string[],
  names: string[],
): string | undefined {
  for (const name of names) {
    const prefix = `${name}=`;
    const byEquals = args.find(arg => arg.startsWith(prefix));
    if (byEquals !== undefined) {
      return byEquals.slice(prefix.length);
    }

    const index = args.findIndex(arg => arg === name);
    const value = index === -1 ? undefined : args[index + 1];
    if (isSeparateValue(value)) {
      return value;
    }
  }

  return undefined;
}

export const detectLanguage = (): 'zh' | 'en' => {
  const lang = getOptionValue(process.argv.slice(2), ['--lang', '-l']);
  if (lang === 'zh') {
    return 'zh';
  }

  return 'en';
};

// The UltraModern scaffold ships exactly one BFF shape: every MicroVertical
// exposes a strict Effect API runtime (plugin-bff runtimeFramework 'effect').
// `--bff` keeps working as an explicit opt-in to that default; `--bff-runtime`
// selects the runtime and rejects anything the workspace generator cannot
// scaffold (the pre-UltraModern hono single-app scaffold was removed together
// with the old CLI).
export function validateBffRuntime(args: string[]): void {
  if (args.some(arg => arg.startsWith(`${BFF_FLAG}=`))) {
    throw invalidInput(
      `${BFF_FLAG} does not accept a value. Use: ${BFF_RUNTIME_OPTION} <runtime>`,
    );
  }

  const runtimeRequested = args.some(
    arg =>
      arg === BFF_RUNTIME_OPTION || arg.startsWith(`${BFF_RUNTIME_OPTION}=`),
  );
  if (!runtimeRequested) {
    return;
  }

  const runtime = getOptionValue(args, [BFF_RUNTIME_OPTION]);
  if (runtime === undefined || runtime === '') {
    throw invalidInput(
      `${BFF_RUNTIME_OPTION} requires a value (supported: ${SUPPORTED_BFF_RUNTIMES.join(', ')})`,
    );
  }

  if (!SUPPORTED_BFF_RUNTIMES.some(supported => supported === runtime)) {
    throw invalidInput(
      `Unsupported BFF runtime "${runtime}". UltraModern workspaces scaffold a strict Effect API runtime for every MicroVertical (supported: ${SUPPORTED_BFF_RUNTIMES.join(', ')}).`,
    );
  }
}

export function detectTailwindFlag(): boolean {
  const args = process.argv.slice(2);
  return !args.includes('--no-tailwind');
}

export function detectExplicitTailwindFlag(): boolean | undefined {
  const args = process.argv.slice(2);
  if (args.includes('--no-tailwind')) {
    return false;
  }
  if (args.includes('--tailwind')) {
    return true;
  }
  return undefined;
}

type VerticalCliInput =
  | {
      addVertical: false;
    }
  | {
      addVertical: true;
      name: string;
    };

type VerticalNameCandidate = {
  value: string;
  source: string;
};

export function collectPositionalArgs(args: string[]): string[] {
  const optionWithValue = new Set([
    '--lang',
    '-l',
    RENDERER_FLAG,
    BFF_RUNTIME_OPTION,
    '--ultramodern-package-source',
    '--ultramodern-package-version',
    '--ultramodern-package-registry',
    '--ultramodern-package-scope',
    '--ultramodern-package-name-prefix',
    VERTICAL_NAME_FLAG,
    CODESMITH_OVERLAY_FLAG,
    PRESET_FLAG,
    API_PROTOCOL_FLAG,
    ...ultramodernBridgeCliValueFlags,
  ]);
  const optionWithoutValue = new Set([
    '--help',
    '-h',
    '--version',
    '-v',
    '--tailwind',
    '--no-tailwind',
    BFF_FLAG,
    WORKSPACE_PROTOCOL_FLAG,
    DRY_RUN_FLAG,
    VERTICAL_FLAG,
    HORIZONTAL_REMOTE_FLAG,
    '--no-agents-md',
    ...ultramodernBridgeCliBooleanFlags,
  ]);
  const positionalArgs: string[] = [];

  const tokens = args.values();
  for (const arg of tokens) {
    if (optionWithoutValue.has(arg)) {
      continue;
    }

    if (optionWithValue.has(arg)) {
      tokens.next();
      continue;
    }

    if (
      arg.startsWith('--lang=') ||
      arg.startsWith(`${RENDERER_FLAG}=`) ||
      arg.startsWith(`${BFF_RUNTIME_OPTION}=`) ||
      arg.startsWith('--ultramodern-package-source=') ||
      arg.startsWith('--ultramodern-package-version=') ||
      arg.startsWith('--ultramodern-package-registry=') ||
      arg.startsWith('--ultramodern-package-scope=') ||
      arg.startsWith('--ultramodern-package-name-prefix=') ||
      arg.startsWith(`${VERTICAL_FLAG}=`) ||
      arg.startsWith(`${VERTICAL_NAME_FLAG}=`) ||
      arg.startsWith(`${CODESMITH_OVERLAY_FLAG}=`) ||
      arg.startsWith(`${PRESET_FLAG}=`) ||
      arg.startsWith(`${API_PROTOCOL_FLAG}=`) ||
      ultramodernBridgeCliBooleanFlags.some(flag =>
        arg.startsWith(`${flag}=`),
      ) ||
      ultramodernBridgeCliValueFlags.some(flag => arg.startsWith(`${flag}=`))
    ) {
      continue;
    }

    positionalArgs.push(arg);
  }

  return positionalArgs;
}

function readRequiredVerticalNameValue(value: string | undefined): string {
  if (!isSeparateValue(value)) {
    throw invalidInput(i18n.t(localeKeys.error.verticalNameMissing));
  }

  return value;
}

export function resolveVerticalCliInput(args: string[]): VerticalCliInput {
  const candidates: VerticalNameCandidate[] = [];
  let addVertical = false;

  const tokens = args.values();
  for (const arg of tokens) {
    if (arg === VERTICAL_FLAG) {
      addVertical = true;
      continue;
    }

    if (arg.startsWith(`${VERTICAL_FLAG}=`)) {
      addVertical = true;
      candidates.push({
        value: arg.slice(`${VERTICAL_FLAG}=`.length),
        source: `${VERTICAL_FLAG}=<name>`,
      });
      continue;
    }

    if (arg === VERTICAL_NAME_FLAG) {
      addVertical = true;
      candidates.push({
        value: readRequiredVerticalNameValue(tokens.next().value),
        source: VERTICAL_NAME_FLAG,
      });
      continue;
    }

    if (arg.startsWith(`${VERTICAL_NAME_FLAG}=`)) {
      addVertical = true;
      candidates.push({
        value: arg.slice(`${VERTICAL_NAME_FLAG}=`.length),
        source: `${VERTICAL_NAME_FLAG}=<name>`,
      });
    }
  }

  if (!addVertical) {
    return { addVertical: false };
  }

  const positionalArgs = collectPositionalArgs(args);
  if (positionalArgs.length > 1) {
    throw invalidInput(`Unexpected positional argument: ${positionalArgs[1]}`);
  }

  if (positionalArgs[0] !== undefined && positionalArgs[0] !== '') {
    candidates.push({
      value: positionalArgs[0],
      source: 'positional argument',
    });
  }

  const [firstCandidate] = candidates;
  if (
    firstCandidate === undefined ||
    candidates.some(candidate => candidate.value === '')
  ) {
    throw invalidInput(i18n.t(localeKeys.error.verticalNameMissing));
  }

  const disagreement = candidates.find(
    candidate => candidate.value !== firstCandidate.value,
  );
  if (disagreement !== undefined) {
    throw invalidInput(
      i18n.t(localeKeys.error.verticalNameAmbiguous, {
        firstName: firstCandidate.value,
        firstSource: firstCandidate.source,
        secondName: disagreement.value,
        secondSource: disagreement.source,
      }),
    );
  }

  return {
    addVertical: true,
    name: firstCandidate.value,
  };
}

export function detectDryRunFlag(args: string[]): boolean {
  if (args.some(arg => arg.startsWith(`${DRY_RUN_FLAG}=`))) {
    throw invalidInput(`${DRY_RUN_FLAG} does not accept a value.`);
  }

  return args.includes(DRY_RUN_FLAG);
}

export function detectRendererFlag(
  args: string[],
): ApplicationRenderer | undefined {
  const requested = args.some(
    arg => arg === RENDERER_FLAG || arg.startsWith(`${RENDERER_FLAG}=`),
  );
  if (!requested) return undefined;
  const renderer = getOptionValue(args, [RENDERER_FLAG]);
  if (!isApplicationRenderer(renderer)) {
    throw new Error(`${RENDERER_FLAG} requires react, solid or octane.`);
  }
  const values = args.flatMap((arg, index) =>
    arg === RENDERER_FLAG
      ? [args[index + 1]]
      : arg.startsWith(`${RENDERER_FLAG}=`)
        ? [arg.slice(`${RENDERER_FLAG}=`.length)]
        : [],
  );
  if (values.some(value => value !== renderer)) {
    throw new Error(
      'Conflicting renderer selections. Choose one renderer when creating the workspace.',
    );
  }
  return renderer;
}

export function detectCodeSmithOverlays(args: string[]) {
  const overlays: { generator: string }[] = [];

  const tokens = args.values();
  for (const arg of tokens) {
    if (arg === CODESMITH_OVERLAY_FLAG) {
      const generator = tokens.next().value;
      if (!isSeparateValue(generator)) {
        throw invalidInput(
          `${CODESMITH_OVERLAY_FLAG} requires a package or path.`,
        );
      }
      overlays.push({ generator });
      continue;
    }

    if (arg.startsWith(`${CODESMITH_OVERLAY_FLAG}=`)) {
      const generator = arg.slice(`${CODESMITH_OVERLAY_FLAG}=`.length);
      if (generator === '') {
        throw invalidInput(
          `${CODESMITH_OVERLAY_FLAG} requires a package or path.`,
        );
      }
      overlays.push({ generator });
    }
  }

  return overlays.length > 0 ? overlays : undefined;
}

export function detectHorizontalRemoteFlag(args: string[]): boolean {
  if (args.some(arg => arg.startsWith(`${HORIZONTAL_REMOTE_FLAG}=`))) {
    throw invalidInput(`${HORIZONTAL_REMOTE_FLAG} does not accept a value.`);
  }
  return args.includes(HORIZONTAL_REMOTE_FLAG);
}

export function detectPresetFlag(
  args: string[],
): VerticalPresetFlag | undefined {
  const value = getOptionValue(args, [PRESET_FLAG]);
  if (value === undefined) {
    return undefined;
  }
  const preset = SUPPORTED_PRESETS.find(supported => supported === value);
  if (preset === undefined) {
    throw invalidInput(
      `Unsupported ${PRESET_FLAG} "${value}" (supported: ${SUPPORTED_PRESETS.join(', ')}).`,
    );
  }
  return preset;
}

export function detectApiProtocolFlag(
  args: string[],
): ApiProtocolFlag | undefined {
  const value = getOptionValue(args, [API_PROTOCOL_FLAG]);
  if (value === undefined) {
    return undefined;
  }
  const protocol = SUPPORTED_API_PROTOCOLS.find(
    supported => supported === value,
  );
  if (protocol === undefined) {
    throw invalidInput(
      `Unsupported ${API_PROTOCOL_FLAG} "${value}" (supported: ${SUPPORTED_API_PROTOCOLS.join(', ')}).`,
    );
  }
  return protocol;
}

export function readBridgeCliOptions(args: string[]) {
  try {
    return parseUltramodernBridgeCliOptions(args);
  } catch (error) {
    throw invalidInput(error instanceof Error ? error.message : String(error));
  }
}
