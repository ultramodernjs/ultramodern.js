import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const ref = process.argv[2] ?? 'HEAD';
const tree = execFileSync(
  'git',
  ['ls-tree', '-r', '-l', '-z', '--end-of-options', ref],
  { cwd: repo, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
);

/** @param {string} file */
function category(file) {
  const name = path.posix.basename(file);
  const skill = /(?:^|\/)skills\//u.test(file);
  const tool = /(?:^|\/)\.(?:agents|claude|codex|cursor)\//u.test(file);
  const instruction =
    /^(?:AGENTS|CLAUDE|GEMINI|copilot-instructions)\.md(?:\.handlebars)?$/iu.test(
      name,
    ) || /(?:\.mdc$|^\.cursorrules$)/iu.test(name);
  const prose =
    /\.(?:md|mdx|markdown|mdoc|rst|adoc|txt|org)(?:\.handlebars)?$/iu.test(
      name,
    );
  if (
    file.startsWith('.changeset/') ||
    /^(?:CHANGELOG|LICENSE|NOTICE|COPYING)(?:\.|$)/iu.test(name) ||
    file.includes('/third-party-licenses/')
  )
    return 'release-or-license';
  if (!instruction && !skill && !prose && !file.startsWith('docs/')) return;
  if (file.startsWith('packages/document/')) return 'documentation-site';
  if (/\/(?:template|templates|template-workspace)\//u.test(file))
    return 'generated-consumer-input';
  if (file === 'FORK-DIVERGENCE.md' || file.includes('/evidence/'))
    return 'governance-or-evidence';
  if (file.startsWith('skills/')) return 'published-user-skill';
  if (file.startsWith('scripts/skills/')) return 'maintainer-skill';
  if (file.startsWith('.codex/plans/')) return 'historical-agent-plan';
  if (instruction || tool) return 'agent-instruction';
  if (file.startsWith('docs/ultramodern-') || file.startsWith('examples/'))
    return 'consumer-guide-or-example';
  if (
    file.startsWith('docs/') ||
    file === 'CONTEXT.md' ||
    /(?:spec|architecture|design)/iu.test(name)
  )
    return 'architecture-or-spec-candidate';
  if (/(?:^|\/)(?:fixtures|tests|__tests__)\//u.test(file))
    return 'test-document-or-fixture';
  return 'other-document-candidate';
}

console.log('bytes\tcategory\ttracked_path');
for (const record of tree.split('\0').filter(Boolean)) {
  const boundary = record.indexOf('\t');
  const file = record.slice(boundary + 1);
  const bucket = category(file);
  if (bucket === undefined) continue;
  console.log(
    `${record.slice(0, boundary).trim().split(/\s+/u).at(-1)}\t${bucket}\t${file}`,
  );
}
