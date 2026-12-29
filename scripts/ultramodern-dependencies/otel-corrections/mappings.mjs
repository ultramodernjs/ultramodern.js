import assert from 'node:assert/strict';

const alphabet =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** @param {string} segment */
function decode(segment) {
  const result = [];
  let value = 0,
    shift = 0;
  for (const char of segment) {
    const digit = alphabet.indexOf(char);
    assert(digit >= 0, 'invalid base64 VLQ');
    value += (digit & 31) * 2 ** shift;
    if ((digit & 32) !== 0) {
      shift += 5;
      assert(shift < 50);
      continue;
    }
    result.push(
      (value & 1) !== 0 ? -Math.floor(value / 2) : Math.floor(value / 2),
    );
    value = 0;
    shift = 0;
  }
  assert.equal(shift, 0, 'unterminated base64 VLQ');
  return result;
}
/**
 * @param {{ sourcesContent: string[], mappings: string, names: string[] }} map
 * @param {string} generated
 */
export function validateMappings(map, generated) {
  let source = 0,
    originalLine = 0,
    originalColumn = 0,
    name = 0,
    count = 0;
  const generatedLines = generated.split(/\r?\n/);
  const sources = map.sourcesContent.map(content => content.split(/\r?\n/));
  for (const [lineIndex, line] of map.mappings.split(';').entries()) {
    let generatedColumn = 0;
    for (const segment of line.split(',').filter(Boolean)) {
      const values = decode(segment);
      assert([1, 4, 5].includes(values.length), 'invalid mapping segment');
      const [columnDelta, sourceDelta, lineDelta, originalDelta, nameDelta] =
        values;
      assert(columnDelta !== undefined && columnDelta >= 0);
      generatedColumn += columnDelta;
      const generatedLine = generatedLines[lineIndex];
      assert(
        generatedLine !== undefined && generatedColumn <= generatedLine.length,
      );
      if (values.length === 1) continue;
      assert(
        sourceDelta !== undefined &&
          lineDelta !== undefined &&
          originalDelta !== undefined,
      );
      source += sourceDelta;
      originalLine += lineDelta;
      originalColumn += originalDelta;
      const original = sources[source]?.[originalLine];
      assert(original !== undefined);
      assert(originalColumn >= 0 && originalColumn <= original.length);
      if (values.length === 5) {
        assert(nameDelta !== undefined);
        name += nameDelta;
        assert(name >= 0 && name < map.names.length);
      }
      count++;
    }
  }
  assert(count > 0, 'no source mappings');
  return count;
}
