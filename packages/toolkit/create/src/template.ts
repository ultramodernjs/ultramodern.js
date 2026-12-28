import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type Template = 'app' | 'mcp-apps';
type ProjectOptions = {
  packageName: string;
  version: string;
  template: Template;
  mf: boolean;
  isSubproject: boolean;
  noAgentsMd: boolean;
};

// The documented `tsconfig.server.json` layout for CommonJS projects.
const SERVER_TSCONFIG = {
  extends: './tsconfig.json',
  compilerOptions: {
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    noEmit: false,
    declaration: false,
  },
  include: ['api', 'server', 'shared'],
};

export function parseTemplate(args: string[]): Template {
  const tokens = args.values();
  let template: Template | undefined;
  for (const arg of tokens) {
    if (arg !== '--template' && !arg.startsWith('--template=')) continue;
    const value =
      arg === '--template'
        ? tokens.next().value
        : arg.slice('--template='.length);
    if (template !== undefined || (value !== 'app' && value !== 'mcp-apps')) {
      throw new Error('--template must be one of: app, mcp-apps');
    }
    template = value;
  }
  return template ?? 'app';
}

/** Reuse the existing application template and select MCP-specific files. */
export function createProject(targetDir: string, options: ProjectOptions) {
  const { template, mf } = options;
  const isMcp = template === 'mcp-apps';
  const data = {
    ...options,
    isMcp,
  };
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  copyTemplate(path.join(root, 'template'), targetDir, data);
  if (isMcp) {
    const directory = mf ? 'mcp-apps-mf' : template;
    copyTemplate(path.join(root, 'templates', directory), targetDir, data);
  }
}

function renderTemplate(
  template: string,
  data: Readonly<Record<string, string | boolean>>,
): string {
  let result = template;

  const ifRegex = /\{\{#if\s+(\w+)\}\}([\s\S]*?)\{\{\/if\}\}/g;
  result = result.replace(
    ifRegex,
    (_match, condition: string, content: string) =>
      data[condition] === true ? content : '',
  );

  const unlessRegex = /\{\{#unless\s+(\w+)\}\}([\s\S]*?)\{\{\/unless\}\}/g;
  result = result.replace(
    unlessRegex,
    (_match, condition: string, content: string) =>
      data[condition] === true ? '' : content,
  );

  const varRegex = /\{\{(\w+)\}\}/g;
  result = result.replace(varRegex, (match, key: string) => {
    const value = data[key];
    return value !== undefined && value !== null ? String(value) : match;
  });

  return result;
}

function copyTemplate(
  src: string,
  dest: string,
  data: ProjectOptions & { isMcp: boolean },
) {
  fs.mkdirSync(dest, { recursive: true });

  const excludeInSubproject = [
    '.rstack',
    '.vscode',
    '.gitignore.handlebars',
    'rstack.config.mts',
    '.npmrc',
    '.nvmrc',
    // agent files are managed at the monorepo root in subproject setups
    'AGENTS.md',
  ];

  function copyRecursive(srcDir: string, destDir: string) {
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.name === '.DS_Store') continue;
      if (data.isSubproject && excludeInSubproject.includes(entry.name)) {
        continue;
      }
      if (data.noAgentsMd && entry.name === 'AGENTS.md') {
        continue;
      }

      const relative = path
        .relative(src, path.join(srcDir, entry.name))
        .split(path.sep)
        .join('/');
      if (data.isMcp && path.basename(src) === 'template') {
        if (
          ['README.md', 'modern.config.ts', 'src/routes/page.tsx'].includes(
            relative,
          )
        )
          continue;
      }
      const srcPath = path.join(srcDir, entry.name);
      let destPath = path.join(destDir, entry.name);

      if (entry.isDirectory()) {
        fs.mkdirSync(destPath, { recursive: true });
        copyRecursive(srcPath, destPath);
      } else {
        if (
          entry.name.endsWith('.handlebars') ||
          entry.name === 'tsconfig.json'
        ) {
          const templateContent = fs.readFileSync(srcPath, 'utf-8');
          let rendered = renderTemplate(templateContent, data);
          if (entry.name === 'tsconfig.json' && data.isMcp) {
            const config = JSON.parse(rendered);
            config.include.push('api');
            if (data.mf) config.include.push('module-federation.config.ts');
            rendered = `${JSON.stringify(config, null, 2)}\n`;
            // The main config stays in bundler mode; `api/` is compiled and
            // run with the server config, picked up by convention.
            fs.writeFileSync(
              path.join(destDir, 'tsconfig.server.json'),
              `${JSON.stringify(SERVER_TSCONFIG, null, 2)}\n`,
              { encoding: 'utf-8', flag: 'wx' },
            );
          }
          destPath = destPath.replace(/\.handlebars$/, '');
          fs.writeFileSync(destPath, rendered, {
            encoding: 'utf-8',
            flag: 'wx',
          });
        } else {
          fs.copyFileSync(srcPath, destPath, fs.constants.COPYFILE_EXCL);
        }
      }
    }
  }

  copyRecursive(src, dest);
}
