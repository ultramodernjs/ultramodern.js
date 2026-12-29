// From the repo root, point at the head/ directory of a CI coverage artifact:
// node scripts/prebundle/ultramodern/diagnostics/apply.mts [--write] [--shard=1/4] <head> <paths...>
// Review the dry run first. Shards read the same audit and own disjoint files.
// Format and check the resulting diff against the real project and sweep jobs.
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { execaSync } from 'execa';
import fs from 'fs-extra';
import { arrowBody } from './arrow-body.mts';
import { condition } from './condition.mts';
import { type Finding, type Rule, rewrite } from './edits.mts';
import { indexAccess } from './index-access.mts';

const rules = new Map<number, Rule>([
  [4111, indexAccess],
  [377029, condition],
  [377084, arrowBody],
]);

function git(args: string[]) {
  return execaSync('git', ['--literal-pathspecs', ...args], {
    stripFinalNewline: false,
  }).stdout;
}

function sources(revision: string, paths: string[], shard: string) {
  if (
    !/^[a-f0-9]{40}$/u.test(revision) ||
    git(['rev-parse', '--show-prefix']).trim() !== ''
  )
    throw new Error('Expected the audited Git revision and repository root');
  if (!/^[1-9]\d*\/[1-9]\d*$/u.test(shard))
    throw new Error('Expected --shard=i/n');
  const [index, count] = shard.split('/').map(Number);
  if (
    index === undefined ||
    count === undefined ||
    index > count ||
    !Number.isSafeInteger(count)
  )
    throw new Error('Shard must be in 1..n');
  const indexEntries = new Set(
    git(['ls-files', '--stage', '-z', '--', ...paths]).split('\0'),
  );
  const files = new Map<string, string>();
  for (const entry of git(['ls-tree', '-rz', revision, '--', ...paths]).split(
    '\0',
  )) {
    const match =
      /^(100(?:644|755)) blob ([a-f0-9]{40})\t([^\r\n\\]+\.[cm]?[jt]sx?)$/u.exec(
        entry,
      );
    if (match === null) continue;
    const [, mode, blob, file] = match;
    if (
      file === undefined ||
      blob === undefined ||
      file.startsWith('"') ||
      !indexEntries.has(`${mode} ${blob} 0\t${file}`)
    )
      continue;
    // Blob identity, not enumeration order, determines ownership.
    if (Number.parseInt(blob.slice(0, 12), 16) % count === index - 1)
      files.set(file, blob);
  }
  return files;
}

function checkFile(file: string) {
  const stat = fs.lstatSync(file);
  const separator = process.platform === 'win32' ? '\\' : '/';
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    fs.realpathSync(file) !==
      `${fs.realpathSync('.')}${separator}${file.replaceAll('/', separator)}`
  )
    throw new Error(`Not an unlinked regular source file: ${file}`);
}

const args = process.argv.slice(2);
const write = args.includes('--write');
const shard = args.find(arg => arg.startsWith('--shard='));
const [directory, ...paths] = args.filter(
  arg => arg !== '--write' && arg !== shard,
);
if (
  directory === undefined ||
  directory === '' ||
  directory.startsWith('-') ||
  paths.length === 0 ||
  paths.some(
    p =>
      p === '' ||
      p.startsWith('-') ||
      /^(?:\/|:)|(?:^|\/)\.\.?(?:\/|$)|[\\\r\n]/u.test(p),
  )
)
  throw new Error(
    'Usage: apply.mts [--write] [--shard=i/n] <audit-head> <repo-relative paths...>',
  );
const {
  revision,
  trackedBlockingLocations,
  errors,
  warnings,
  advisory,
  missing,
  lost,
} = fs.readJsonSync(`${directory}/summary.json`);
const files = sources(
  revision,
  paths,
  shard?.slice('--shard='.length) ?? '1/1',
);
const byFile = new Map<string, Finding[]>();
const locations = new Set<string>();
const input = fs.createReadStream(`${directory}/diagnostics.jsonl`);
const counts = { errors: 0, warnings: 0, advisory: 0 };
for await (const line of createInterface({ input, crlfDelay: Infinity })) {
  const row: Finding & {
    name: string;
    file: string;
    severity: string;
    external: boolean;
  } = JSON.parse(line);
  if (
    typeof row?.file !== 'string' ||
    typeof row.name !== 'string' ||
    typeof row.message !== 'string' ||
    typeof row.external !== 'boolean' ||
    !Number.isSafeInteger(row.line) ||
    !Number.isSafeInteger(row.column) ||
    !Number.isSafeInteger(row.code)
  )
    throw new Error('Malformed diagnostic record');
  if (row.severity === 'error') counts.errors++;
  else if (row.severity === 'warning') counts.warnings++;
  else if (row.severity === 'message' || row.severity === 'suggestion') {
    counts.advisory++;
    continue;
  } else throw new Error('Unknown diagnostic severity');
  // The compiler also reports errors on its synthetic project overlays.
  if (row.external || row.file === row.name || row.file.startsWith('<'))
    continue;
  locations.add(`${row.file}:${row.line}:${row.column}:${row.code}`);
  if (!files.has(row.file)) continue;
  const findings = byFile.get(row.file) ?? [];
  findings.push(row);
  byFile.set(row.file, findings);
}
if (
  missing !== 0 ||
  lost !== 0 ||
  counts.errors !== errors ||
  counts.warnings !== warnings ||
  counts.advisory !== advisory ||
  locations.size !== trackedBlockingLocations
)
  throw new Error('Incomplete or inconsistent diagnostic inventory');

const candidates = [...files.keys()].filter(
  file => byFile.get(file)?.some(d => rules.has(d.code)) === true,
);
const pending = [];
for (const file of candidates) {
  checkFile(file);
  const bytes = fs.readFileSync(file);
  // Hash exactly the bytes passed to the parser, including CRLF and any BOM.
  const blob = createHash('sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex');
  if (blob !== files.get(file)) {
    process.stderr.write(`Skipped changed source: ${file}\n`);
    continue;
  }
  const text = bytes.toString('utf8');
  if (!bytes.equals(Buffer.from(text)))
    throw new Error(`Invalid UTF-8: ${file}`);
  const next = rewrite(file, text, byFile.get(file) ?? [], rules);
  if (next !== text) pending.push({ file, text, next });
}
for (const { file, text, next } of pending) {
  if (write) {
    checkFile(file);
    if (fs.readFileSync(file, 'utf8') !== text)
      throw new Error(`Source changed during planning: ${file}`);
    fs.writeFileSync(file, next);
  }
  process.stdout.write(`${file}\n`);
}
process.stderr.write(
  `${write ? 'Updated' : 'Would update'} ${pending.length} of ${candidates.length} candidate files.\n`,
);
