import { fs, upath as path } from '@modern-js/utils';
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

function validDate(date: string) {
  if (!COMPATIBILITY_DATE_PATTERN.test(date)) return false;
  try {
    return Temporal.PlainDate.from(date).toString() === date;
  } catch {
    return false;
  }
}

export function verifyWranglerOutput(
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
  return readJson(wranglerConfig)
    .then(value => {
      wrangler = value;
      assertWranglerMode(value, plan.mode);
    })
    .catch((error: unknown) => {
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
    })
    .then(() => {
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
          if (typeof date !== 'string' || !validDate(date)) {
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
      if (!needs404) return;
      const file = path.join(publicAssets, '404.html');
      return pathPresent(file)
        .then(present => (present ? fs.promises.lstat(file) : undefined))
        .then(stat =>
          stat?.isFile() === true ? fs.promises.readFile(file, 'utf8') : '',
        )
        .then(html => {
          if (html.trim() === '')
            report(
              "wrangler.json assets.not_found_handling: '404-page' requires a nonempty public/404.html file.",
            );
        });
    });
}
