/** Read actual resource tags, not script-shaped text in comments, serialized
 * render state, inert templates, data attributes or ordinary navigation. */
export function* documentReferences(html: string) {
  const tags =
    /<!--[\s\S]*?-->|<([a-z][\w:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/giu;
  for (let match = tags.exec(html); match; match = tags.exec(html)) {
    const tag = match[1]?.toLowerCase();
    if (tag === undefined || tag === '') continue;
    if (/^(?:script|style|textarea|title|noscript|template)$/u.test(tag)) {
      const end = new RegExp(`</${tag}\\s*>`, 'giu');
      end.lastIndex = tags.lastIndex;
      tags.lastIndex = end.test(html) ? end.lastIndex : html.length;
    }
    if (!/^(?:script|link|img|video|audio|source)$/u.test(tag)) continue;
    const attributes = new Map<string, string>();
    for (const attr of (match[2] ?? '').matchAll(
      /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu,
    )) {
      const name = attr[1]!.toLowerCase();
      if (!attributes.has(name))
        attributes.set(name, attr[2] ?? attr[3] ?? attr[4] ?? '');
    }
    if (tag === 'script') {
      const type = attributes.get('type')?.trim() ?? '';
      if (
        type !== '' &&
        !/^(?:module|(?:text|application)\/(?:java|ecma)script)$/iu.test(type)
      )
        continue;
    }
    if (
      tag === 'link' &&
      !/\b(?:stylesheet|icon|preload|modulepreload|prefetch|manifest)\b/iu.test(
        attributes.get('rel') ?? '',
      )
    )
      continue;
    const reference = attributes.get(tag === 'link' ? 'href' : 'src');
    if (reference !== undefined && reference !== '')
      yield { reference, executable: tag === 'script' };
    const poster = attributes.get('poster');
    if (tag === 'video' && poster !== undefined && poster !== '')
      yield { reference: poster, executable: false };
  }
}

export function* stylesheetReferences(css: string) {
  for (const [, reference] of css.matchAll(
    /\/\*[\s\S]*?\*\/|(?:url\(\s*["']?|@import\s+["'])([^"')\s]+)/giu,
  )) {
    if (reference !== undefined && reference !== '') yield reference;
  }
}
