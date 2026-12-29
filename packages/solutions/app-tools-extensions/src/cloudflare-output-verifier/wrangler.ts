import fs from 'node:fs/promises';
import path from 'node:path';
import {
  COMPATIBILITY_DATE_PATTERN,
  DEFAULT_COMPATIBILITY_DATE,
} from '../cloudflare/constants';
import { isRecord } from '../cloudflare/utils';
import { assertWranglerMode } from '../cloudflare/wrangler-policy';
import type { CloudflareOutputPlan } from '../cloudflare-output-plan';
import { pathPresent, readJson } from '../release-envelope/framework-files';
import {
  addIssue,
  assertFlag,
  type CloudflareOutputVerifierIssue,
} from './issues';

export async function verifyWranglerOutput(
  issues: CloudflareOutputVerifierIssue[],
  plan: CloudflareOutputPlan,
) {
  const { wranglerConfig, publicAssets } = plan.paths;
  const report = (message: string) =>
    addIssue(issues, {
      code: 'invalid-wrangler',
      message,
      path: wranglerConfig,
    });
  let wrangler: unknown;
  try {
    wrangler = await readJson(wranglerConfig);
    assertWranglerMode(wrangler, plan.mode);
  } catch (error) {
    // The policy fails at the first conflict. Report every damaged Worker
    // dispatch field together so an operator can fix them in one pass.
    const before = issues.length;
    if (plan.mode === 'worker' && isRecord(wrangler)) {
      const { main, assets } = plan.wrangler;
      if (wrangler['main'] !== main)
        report(`wrangler.json main must be ${main}.`);
      const actual = wrangler['assets'];
      for (const [field, expected] of Object.entries(assets)) {
        if (!isRecord(actual) || actual[field] !== expected) {
          report(`wrangler.json assets.${field} must be ${expected}.`);
        }
      }
    }
    if (issues.length === before)
      report(error instanceof Error ? error.message : String(error));
  }
  if (!isRecord(wrangler)) return;

  const verifyConfig = (
    config: Record<string, unknown>,
    environment?: string,
  ) => {
    const root = environment === undefined;
    const prefix = root
      ? 'wrangler.json '
      : `wrangler.json env.${environment}.`;
    const name = config['name'];
    if (
      (root || name !== undefined) &&
      (typeof name !== 'string' || name.trim() === '')
    ) {
      report(`${prefix}name must be a non-empty worker name.`);
    }
    const date = config['compatibility_date'];
    if (root || date !== undefined) {
      if (
        typeof date !== 'string' ||
        !COMPATIBILITY_DATE_PATTERN.test(date) ||
        !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date
      ) {
        report(`${prefix}compatibility_date must use YYYY-MM-DD.`);
      } else if (date < DEFAULT_COMPATIBILITY_DATE) {
        report(
          `${prefix}compatibility_date must be ${DEFAULT_COMPATIBILITY_DATE} or later.`,
        );
      }
    }
    const flags = config['compatibility_flags'];
    if (plan.mode === 'worker' && (root || flags !== undefined)) {
      if (
        Array.isArray(flags) &&
        flags.some(flag => typeof flag !== 'string')
      ) {
        report(`${prefix}compatibility_flags must be an array of strings.`);
      }
      for (const flag of plan.wrangler.requiredCompatibilityFlags) {
        assertFlag(issues, flags, flag, {
          code: 'invalid-wrangler',
          message: `${prefix}compatibility_flags must include ${flag}.`,
          path: wranglerConfig,
        });
      }
    }
    const assets = config['assets'];
    return isRecord(assets) && assets['not_found_handling'] === '404-page';
  };
  let needs404 = verifyConfig(wrangler);
  const env = wrangler['env'];
  if (isRecord(env)) {
    for (const [name, config] of Object.entries(env)) {
      if (isRecord(config) && verifyConfig(config, name)) needs404 = true;
    }
  }
  if (needs404) {
    const file = path.join(publicAssets, '404.html');
    if (
      !(await pathPresent(file)) ||
      !(await fs.lstat(file)).isFile() ||
      (await fs.readFile(file, 'utf8')).trim() === ''
    ) {
      report(
        "wrangler.json assets.not_found_handling: '404-page' requires a nonempty public/404.html file.",
      );
    }
  }
}
