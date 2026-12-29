import fs from 'node:fs';
import { applyAgentFiles } from './agent-files';
import { invalidInput } from './cli/failure';
import {
  BUNDLED_SINCE,
  buildBlock,
  DOCS_PATH,
  isModernProject,
  resolveVersion,
  supportsBundledDocs,
} from './docs-location';
import { i18n, localeKeys } from './locale';

// Codemod for existing projects: add or refresh AGENTS.md / CLAUDE.md so AI
// coding agents are pointed at the version-matched docs bundled in
// node_modules/@modern-js/app-tools/docs/. `@modern-js/ultramodern-create` only scaffolds
// these for new projects; this brings existing projects up to date on upgrade.
const MARKER_NAME = 'modernjs-agent-rules';

// Maps what the shared helper did to the message we print.
type AgentFilesResult = ReturnType<typeof applyAgentFiles>;
const AGENTS_MESSAGES: Record<AgentFilesResult['agents'], string> = {
  created: localeKeys.agentsCmd.created,
  updated: localeKeys.agentsCmd.updatedBlock,
  added: localeKeys.agentsCmd.addedBlock,
  unchanged: localeKeys.agentsCmd.unchanged,
};
const CLAUDE_MESSAGES: Record<AgentFilesResult['claude'], string> = {
  created: localeKeys.agentsCmd.created,
  linked: localeKeys.agentsCmd.linked,
  unchanged: localeKeys.agentsCmd.unchanged,
};

export function runAgentsMd(_templateDir: string, targetDir: string): void {
  if (!fs.existsSync(targetDir)) {
    throw invalidInput(
      i18n.t(localeKeys.agentsCmd.targetNotFound, { dir: targetDir }),
    );
  }

  // Writing these into a project that does not use Modern.js would point its
  // agent at documentation for a framework it has nothing to do with.
  if (!isModernProject(targetDir)) {
    throw invalidInput(i18n.t(localeKeys.agentsCmd.notAProject));
  }

  // Versions without bundled docs get no files at all: a block written now
  // would name docs that are not there.
  const version = resolveVersion(targetDir);
  if (!supportsBundledDocs(version)) {
    const message = i18n.t(localeKeys.agentsCmd.unsupportedVersion, {
      version: version ?? 'unknown',
      since: BUNDLED_SINCE,
    });
    process.stdout.write(`${message}\n`);
    return;
  }

  const block = buildBlock(MARKER_NAME);
  const result = applyAgentFiles({ targetDir, block, markerName: MARKER_NAME });

  const lines = [
    i18n.t(AGENTS_MESSAGES[result.agents], { file: 'AGENTS.md' }),
    i18n.t(CLAUDE_MESSAGES[result.claude], { file: 'CLAUDE.md' }),
    '',
    i18n.t(localeKeys.agentsCmd.done, { location: DOCS_PATH }),
    '',
  ];
  process.stdout.write(lines.join('\n'));
}
