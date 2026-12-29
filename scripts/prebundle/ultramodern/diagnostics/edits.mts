import ts from '@typescript/typescript6';

export type Edit = { start: number; end: number; text: string };
export type Finding = {
  line: number;
  column: number;
  code: number;
  message: string;
};
export type Rule = (
  node: ts.Node,
  source: ts.SourceFile,
  message: string,
) => Edit[] | undefined;

// Refuse parser recovery: a synthetic token is not an edit location.
function parse(file: string, text: string) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (
    !('parseDiagnostics' in source) ||
    !Array.isArray(source.parseDiagnostics)
  )
    throw new Error('TypeScript parser did not expose syntax diagnostics');
  return source.parseDiagnostics.length === 0 ? source : undefined;
}

// Preserve unrelated findings' source anchors. The same site can be reported
// by several projects; plan a single edit against the original UTF-16 offsets.
export function rewrite(
  file: string,
  text: string,
  findings: readonly Finding[],
  rules: ReadonlyMap<number, Rule>,
): string {
  const source = parse(file, text);
  if (source === undefined || source.isDeclarationFile) return text;
  const starts = source.getLineStarts();
  const sites = new Map<number, Map<number, Finding>>();
  const blocked = new Set<number>();
  for (const finding of findings) {
    const { line, column, code } = finding;
    if (!rules.has(code)) {
      blocked.add(line);
      continue;
    }
    const start = starts[line - 1];
    if (start === undefined || !Number.isInteger(column) || column < 1)
      return text;
    const offset = start + column - 1;
    if (
      offset >= (starts[line] ?? text.length) ||
      /[\r\n\u2028\u2029]/u.test(text.charAt(offset))
    )
      return text;
    const here = sites.get(offset) ?? new Map<number, Finding>();
    const previous = here.get(code);
    // In particular, Effect reports each member of a union separately.
    // Never choose whichever type happened to be reported last.
    if (previous !== undefined && previous.message !== finding.message)
      blocked.add(line);
    here.set(code, finding);
    sites.set(offset, here);
  }
  if (sites.size === 0) return text;
  const plans: { finding: Finding; edits: Edit[] }[] = [];
  let unsafeBoolean = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isWithStatement(node) ||
      (ts.isIdentifier(node) &&
        node.text === 'Boolean' &&
        !(ts.isCallExpression(node.parent) && node.parent.expression === node))
    )
      unsafeBoolean = true;
    const here = sites.get(node.getStart(source));
    if (here !== undefined && !ts.isSourceFile(node)) {
      for (const [code, finding] of here) {
        const edits = rules.get(code)?.(node, source, finding.message);
        if (edits === undefined) continue;
        plans.push({ finding, edits });
        here.delete(code);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const here of sites.values())
    for (const { line } of here.values()) blocked.add(line);
  const lineOf = (position: number) =>
    source.getLineAndCharacterOfPosition(position).line + 1;
  // A multi-line rewrite can invalidate an otherwise unrelated finding on
  // either boundary. Reject connected changes together, independent of order.
  const groups = plans.map(({ finding, edits }) => {
    if (finding.code === 377029 && unsafeBoolean) blocked.add(finding.line);
    const lines = new Set([finding.line]);
    for (const { start, end } of edits) {
      if (start < 0 || start > end || end > text.length)
        throw new RangeError(`Invalid edit in ${file}`);
      for (let line = lineOf(start); line <= lineOf(end); line++)
        lines.add(line);
    }
    return { lines, edits };
  });
  let count;
  do {
    count = blocked.size;
    for (const { lines } of groups)
      if (!lines.isDisjointFrom(blocked))
        for (const line of lines) blocked.add(line);
  } while (blocked.size !== count);
  const changes = groups.flatMap(({ lines, edits }) =>
    lines.isDisjointFrom(blocked) ? edits : [],
  );
  if (changes.length === 0) return text;
  changes.sort((a, b) => a.start - b.start || a.end - b.end);
  let output = '';
  let cursor = 0;
  for (const { start, end, text: replacement } of changes) {
    if (start < cursor)
      throw new Error(`Overlapping edits in ${file} at ${start}`);
    output += text.slice(cursor, start) + replacement;
    cursor = end;
  }
  output += text.slice(cursor);
  if (parse(file, output) === undefined)
    throw new Error(`Invalid syntax after editing ${file}`);
  return output;
}
