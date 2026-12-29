#!/usr/bin/env node
// Measures how many of a Linux runner's cores a job step keeps busy, so a
// runner size is chosen from observed load rather than guessed.
//
//   cpu-usage.mjs start  --out <file>            sample /proc/stat every 2 s
//   cpu-usage.mjs report --out <file> --label L  stop sampling, summarize
//
// The report goes to stdout and, when present, to $GITHUB_STEP_SUMMARY. It
// never fails the job: a missing sample file reports "no samples". The log
// also gets a timeline (busy cores per 10 s window from the first sample's
// time), so a saturated phase can be matched to the step that ran then.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const intervalMs = 2000;

function readCpuLine() {
  return fs.readFileSync('/proc/stat', 'utf8').split('\n', 1)[0];
}

// One aggregate "cpu" line: user nice system idle iowait irq softirq steal.
/**
 * @param {string} line
 */
function parseCpuLine(line) {
  const fields = line.trim().split(/\s+/u).slice(1).map(Number);
  const total = fields.slice(0, 8).reduce((sum, value) => sum + value, 0);
  const idle = (fields[3] ?? Number.NaN) + (fields[4] ?? Number.NaN);
  return { total, idle };
}

/**
 * @param {string} text
 * @param {number} cores
 */
export function summarize(text, cores) {
  const samples = text
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [at, ...cpu] = line.split(' ');
      return { at: Number(at), ...parseCpuLine(cpu.join(' ')) };
    });
  const busy = [];
  const last = samples.at(-1);
  if (samples[0] === undefined || last === undefined) return undefined;
  /** @type {(number[] | undefined)[]} */
  const windows = [];
  let previous = samples[0];
  for (const current of samples) {
    if (current === samples[0]) continue;
    const total = current.total - previous.total;
    const idle = current.idle - previous.idle;
    previous = current;
    if (total <= 0) continue;
    const value = ((total - idle) / total) * cores;
    busy.push(value);
    const window = Math.floor((current.at - samples[0].at) / 10_000);
    (windows[window] ??= []).push(value);
  }
  const sorted = [...busy].sort((a, b) => a - b);
  /** @param {number} fraction */
  const pick = fraction =>
    sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
  const p50 = pick(0.5);
  const p90 = pick(0.9);
  const max = sorted.at(-1);
  if (p50 === undefined || p90 === undefined || max === undefined)
    return undefined;
  return {
    cores,
    seconds: Math.round((last.at - samples[0].at) / 1000),
    mean: busy.reduce((sum, value) => sum + value, 0) / busy.length,
    p50,
    p90,
    max,
    saturatedShare:
      busy.filter(value => value >= cores * 0.9).length / busy.length,
    startedAt: new Date(samples[0].at).toISOString(),
    timeline: Array.from(windows, values =>
      values !== undefined
        ? values.reduce((sum, value) => sum + value, 0) / values.length
        : undefined,
    ),
  };
}

/**
 * @param {string} out
 */
function start(out) {
  fs.writeFileSync(out, '');
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), 'sample', '--out', out],
    { detached: true, stdio: 'ignore' },
  );
  fs.writeFileSync(`${out}.pid`, String(child.pid));
  child.unref();
}

/**
 * @param {string} out
 */
function sample(out) {
  const write = () =>
    fs.appendFileSync(out, `${Date.now()} ${readCpuLine()}\n`);
  write();
  setInterval(write, intervalMs);
}

/**
 * @param {string} out
 * @param {string} label
 */
function report(out, label) {
  try {
    process.kill(Number(fs.readFileSync(`${out}.pid`, 'utf8')));
  } catch {}
  let text = '';
  try {
    text = `${fs.readFileSync(out, 'utf8')}${Date.now()} ${readCpuLine()}\n`;
  } catch {}
  const result =
    text !== '' ? summarize(text, os.availableParallelism()) : undefined;
  const line =
    result !== undefined
      ? `${label}: ${result.cores} vCPUs over ${result.seconds} s; busy cores mean ${result.mean.toFixed(1)}, p50 ${result.p50.toFixed(1)}, p90 ${result.p90.toFixed(1)}, max ${result.max.toFixed(1)}; ${(result.saturatedShare * 100).toFixed(0)}% of samples at >= 90% of all cores`
      : `${label}: no CPU samples`;
  const summaryLine = `${line}\n`;
  process.stdout.write(summaryLine);
  if (result !== undefined)
    process.stdout.write(
      `${label} timeline from ${result.startedAt}, busy cores per 10 s: ${result.timeline.map(value => value?.toFixed(1) ?? '-').join(' ')}\n`,
    );
  const { GITHUB_STEP_SUMMARY: summary } = process.env;
  if (summary !== undefined && summary !== '')
    fs.appendFileSync(summary, summaryLine);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { out: { type: 'string' }, label: { type: 'string' } },
  });
  const [command] = positionals;
  if (values.out === undefined || values.out === '')
    throw new Error('--out is required');
  if (command === 'start') start(values.out);
  else if (command === 'sample') sample(values.out);
  else if (command === 'report') report(values.out, values.label ?? 'CPU');
  else throw new Error(`Unknown command ${command}`);
}
