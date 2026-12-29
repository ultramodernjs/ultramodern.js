import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { card, line } from './card.mjs';
import { diff } from './diff.mjs';
import { extract } from './extract.mjs';

const [command, ...args] = process.argv.slice(2);
const { values } = parseArgs({
  args,
  options: {
    base: { type: 'string' },
    head: { type: 'string' },
    out: { type: 'string' },
    packages: { type: 'string' },
    ref: { type: 'string' },
    json: { type: 'boolean' },
    markdown: { type: 'boolean' },
    'lock-changed': { type: 'boolean' },
    'from-source': { type: 'boolean' },
  },
});
const packages = values.packages?.split(',');
const options = {
  ...(values.ref === undefined ? {} : { ref: values.ref }),
  fromSource: values['from-source'] === true,
  ...(packages === undefined ? {} : { packages }),
};
/**
 * @param {'base' | 'head' | 'out'} key
 */
function requiredPath(key) {
  const path = values[key];
  if (path === undefined) throw new Error(`Missing --${key}`);
  return path;
}
/**
 * @param {string} path
 * @returns {Promise<import('./diff.mjs').Snapshot>}
 */
const load = async path => JSON.parse(await readFile(path, 'utf8'));
if (command === 'snapshot')
  await writeFile(
    requiredPath('out'),
    JSON.stringify(await extract(options)) + '\n',
  );
else if (command === 'diff' || command === 'check') {
  const result = diff(
    await load(requiredPath('base')),
    command === 'diff'
      ? await load(requiredPath('head'))
      : await extract(options),
    {
      lockChanged: values['lock-changed'] === true,
      ...(packages === undefined ? {} : { packages }),
    },
  );
  const output =
    values.json === true
      ? JSON.stringify(result)
      : values.markdown === true
        ? card(result)
        : result.breaking.map(line).join('\n');
  if (output !== '') process.stdout.write(output + '\n');
} else throw new Error('Usage: cli.mjs snapshot|diff|check [options]');
