import path from 'node:path';
import readline from 'node:readline';
import { i18n, localeKeys } from '../locale';
import { invalidInput } from './failure';
import { collectPositionalArgs } from './flags';
import { isDirectoryEmpty } from './project-setup';

function promptInput(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise(resolve => {
    rl.question(question, answer => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

export async function getProjectName(): Promise<{
  name: string;
  useCurrentDir: boolean;
}> {
  const args = process.argv.slice(2);
  const positionalArgs = collectPositionalArgs(args);

  if (positionalArgs.length > 1) {
    throw invalidInput(`Unexpected positional argument: ${positionalArgs[1]}`);
  }

  const projectNameArg = positionalArgs[0];

  if (projectNameArg !== undefined && projectNameArg !== '') {
    if (projectNameArg === '.') {
      return { name: path.basename(process.cwd()), useCurrentDir: true };
    }
    return { name: projectNameArg, useCurrentDir: false };
  }

  // 如果当前目录为空，直接使用当前目录名作为项目名
  const currentDir = process.cwd();
  if (isDirectoryEmpty(currentDir)) {
    return { name: path.basename(currentDir), useCurrentDir: true };
  }

  const projectName = await promptInput(i18n.t(localeKeys.prompt.projectName));

  if (projectName === '') {
    throw invalidInput(i18n.t(localeKeys.error.projectNameEmpty));
  }

  return { name: projectName, useCurrentDir: false };
}
