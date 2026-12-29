import fs from 'node:fs/promises';
import path from 'node:path';

export function check(value: unknown, detail: string): asserts value {
  if (!Boolean(value)) {
    throw new Error(
      `[ultramodern-release-envelope] UI/client manifest references no compiled execution module: ${detail}.`,
    );
  }
}

export const isScript = (file: string) => /\.[cm]?js$/u.test(file);
const absolute = /^https?:\/\//u;
const unsafeUrl = /[\\%?#\s\x00-\x1f]/u;
const traversal = /(?:^|\/)\.{1,2}(?:\/|$)/u;
const privatePath =
  /^(?:(?:api|shared|worker|server|bundles|ssr|release|node_modules|@mf-types)\/|(?:index|backendRemoteEntry)\.[cm]?js$)/iu;

export function publicBase(value: unknown) {
  if (value === 'auto' || value === 'auto/') return '/';
  check(
    typeof value === 'string' &&
      !unsafeUrl.test(value) &&
      !traversal.test(value) &&
      value.endsWith('/') &&
      !value.replace(absolute, '').includes('//') &&
      (value.startsWith('/') || absolute.test(value)),
    'invalid federation publicPath',
  );
  if (absolute.test(value)) {
    check(URL.canParse(value), 'invalid federation publicPath');
    const url = new URL(value);
    check(
      url.username === '' && url.password === '' && url.href === value,
      'invalid federation publicPath',
    );
  }
  return value;
}

export function browserFiles(
  root: string,
  files: Set<string>,
  published: string,
) {
  const checked = new Set<string>();
  async function verify(file: string) {
    check(files.has(file), `ENOENT: missing browser input ${file}`);
    const parts = file.split('/');
    check(
      parts.every(
        part => part && part !== '.' && part !== '..' && !part.includes('\\'),
      ),
      `unsafe path ${file}`,
    );
    parts.pop();
    let directory = root;
    for (const part of ['', ...parts]) {
      directory = path.join(directory, part);
      if (checked.has(directory)) continue;
      check(
        (await fs.lstat(directory)).isDirectory(),
        `unsafe directory for ${file}`,
      );
      checked.add(directory);
    }
    const stat = await fs.lstat(path.join(root, file));
    check(
      stat.isFile() && (!isScript(file) || stat.size > 0),
      `invalid browser file ${file}`,
    );
  }
  async function read(file: string) {
    await verify(file);
    return fs.readFile(path.join(root, file), 'utf8');
  }

  // Manifest assets are emitted names, not links. Only document/stylesheet
  // links can be external or relative to a referring URL.
  function resolve(reference: string, base: string): string;
  function resolve(
    reference: string,
    base: string,
    from: string,
  ): string | undefined;
  function resolve(reference: string, base: string, from?: string) {
    const url = from === undefined ? reference : reference.split(/[?#]/u, 1)[0];
    if (
      from !== undefined &&
      (url === undefined || url === '' || /^(?:data|blob):/iu.test(url))
    )
      return;
    check(
      url && !unsafeUrl.test(url) && !url.startsWith('//'),
      `unsafe reference ${reference}`,
    );
    let relative: string;
    if (absolute.test(url)) {
      if (from !== undefined && !url.startsWith(base)) return;
      check(
        absolute.test(base) && url.startsWith(base),
        `foreign reference ${reference}`,
      );
      relative = url.slice(base.length);
    } else if (url.startsWith('/')) {
      const prefix = absolute.test(base) ? new URL(base).pathname : base;
      check(
        from !== undefined || url.startsWith(prefix),
        `incorrect asset prefix ${reference}`,
      );
      relative = url.slice(url.startsWith(prefix) ? prefix.length : 1);
    } else if (from !== undefined) {
      check(
        from.endsWith('.css') || !url.split('/').includes('..'),
        `unsafe reference ${reference}`,
      );
      const parent = path.posix.dirname(from.slice(1));
      relative = path.posix.join(parent, url);
    } else {
      relative = url;
    }
    const asset = relative.replace(/^public\//u, '');
    check(
      !traversal.test(relative) &&
        !relative.includes(':') &&
        asset.split('/').every(part => part && !part.startsWith('.')) &&
        !privatePath.test(asset) &&
        !/\.(?:html?|map|br|gz|zst)$/iu.test(asset) &&
        (!/\.json$/iu.test(asset) || /^(?:static|locales)\//u.test(asset)),
      `unsafe browser asset ${reference}`,
    );
    if (published !== '') return `${published}${asset}`;
    if (
      from !== undefined &&
      !relative.startsWith('static/') &&
      !files.has(relative) &&
      files.has(`public/${relative}`)
    )
      return `public/${relative}`;
    return relative;
  }
  return { read, resolve, verify };
}
