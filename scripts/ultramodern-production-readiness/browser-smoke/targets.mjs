import {
  appPort,
  appPortEnv,
  appPublicUrlEnv,
  BrowserSmokeError,
  normalizeSmokeContract,
  routesForApp,
} from './contract.mjs';
import { normalizeBaseUrl } from './http-validate.mjs';

/**
 * @typedef {Readonly<Record<string, string | undefined>> & {ULTRAMODERN_CLOUDFLARE_WORKERS_DEV_SUBDOMAIN?:string}} Settings
 * @typedef {{id:string,kind:string,api?:unknown,moduleFederation?:{verticalRefs?:readonly string[],remotes?:{id:string}[]}} & Parameters<typeof appPort>[0] & Parameters<typeof appPublicUrlEnv>[0] & Parameters<typeof import('./http-validate.mjs').validateHttpTarget>[0]['app']} TargetApp
 * @param {TargetApp} app
 * @param {Settings} explicitPublicUrls
 * @param {Settings} env
 */
function inferPublicUrl(app, explicitPublicUrls, env) {
  const explicit = explicitPublicUrls[app.id];
  if (explicit != null && explicit !== '') {
    return explicit;
  }
  const publicUrlEnv = appPublicUrlEnv(app);
  const configured =
    publicUrlEnv == null || publicUrlEnv === '' ? undefined : env[publicUrlEnv];
  if (configured != null && configured !== '') {
    return configured;
  }
  const workersDevSubdomain = env.ULTRAMODERN_CLOUDFLARE_WORKERS_DEV_SUBDOMAIN;
  const workerName = app.deploy?.cloudflare?.workerName;
  if (
    workersDevSubdomain != null &&
    workersDevSubdomain !== '' &&
    workerName != null &&
    workerName !== ''
  ) {
    return `https://${workerName}.${workersDevSubdomain}.workers.dev`;
  }
  return undefined;
}

/**
 * @template {TargetApp} App
 * @param {{apps:readonly App[]}} contract
 * @param {{env?:Settings,mode?:string,publicUrls?:Settings,requirePublicUrls?:boolean}} options
 */
export function createSmokeTargets(
  contract,
  {
    env = process.env,
    mode = 'local',
    publicUrls = {},
    requirePublicUrls = false,
  } = {},
) {
  const normalizedContract = normalizeSmokeContract(contract);
  const targets = [];
  const skipped = [];

  for (const app of normalizedContract.apps ?? []) {
    const portEnv = appPortEnv(app);
    const configuredPort =
      portEnv != null && portEnv !== '' ? env[portEnv] : undefined;
    const port =
      configuredPort === undefined ? appPort(app) : Number(configuredPort);
    let baseUrl;
    if (mode === 'local') {
      if (port === undefined || !Number.isInteger(port) || port <= 0) {
        throw new BrowserSmokeError(`${app.id} is missing a local port`);
      }
      baseUrl = `http://localhost:${port}`;
    } else {
      baseUrl = inferPublicUrl(app, publicUrls, env);
      if (baseUrl == null || baseUrl === '') {
        const skippedEntry = {
          appId: app.id,
          publicUrlEnv: appPublicUrlEnv(app),
          reason: 'public URL is not supplied',
          status: requirePublicUrls ? 'fail' : 'skipped',
        };
        skipped.push(skippedEntry);
        if (requirePublicUrls) {
          throw new BrowserSmokeError(
            `${app.id} requires ${appPublicUrlEnv(app) ?? 'a public URL'}`,
            skippedEntry,
          );
        }
        continue;
      }
    }

    const publicUrlEnv = appPublicUrlEnv(app);
    const { effectReadiness, ...routes } = routesForApp(app);
    targets.push({
      app,
      baseUrl: normalizeBaseUrl(baseUrl),
      ...(port === undefined ? {} : { port }),
      ...(portEnv === undefined ? {} : { portEnv }),
      ...(publicUrlEnv === undefined ? {} : { publicUrlEnv }),
      routes:
        effectReadiness === undefined ? routes : { ...routes, effectReadiness },
    });
  }

  return { skipped, targets };
}

/**
 * @template {{port?:number}} Target
 * @param {Target[]} targets
 * @returns {asserts targets is (Target & {port:number})[]}
 */
export function assertLocalTargetPorts(targets) {
  if (!targets.every(target => target.port !== undefined)) {
    throw new BrowserSmokeError('Local smoke requires a port for every target');
  }
}

/**
 * @template {{app:{id:string,kind:string,moduleFederation?:{remotes?:readonly {id:string}[]}}}} Target
 * @param {Target[]} targets
 */
export function orderTargetsForLocalStartup(targets) {
  const remotes = targets.filter(target => target.app.kind !== 'shell');
  const shells = targets.filter(target => target.app.kind === 'shell');
  const pending = new Map(remotes.map(target => [target.app.id, target]));
  const remoteLayers = [];

  while (pending.size > 0) {
    const layer = [...pending.values()].filter(target =>
      (target.app.moduleFederation?.remotes ?? []).every(
        remote => !pending.has(remote.id),
      ),
    );
    if (layer.length === 0) {
      throw new BrowserSmokeError(
        `local smoke remote dependency cycle: ${[...pending.keys()].join(', ')}`,
      );
    }
    remoteLayers.push(layer);
    for (const target of layer) {
      pending.delete(target.app.id);
    }
  }

  const orderedRemotes = remoteLayers.flat();
  return {
    remoteLayers,
    remotes: orderedRemotes,
    shells,
    validation: [...orderedRemotes, ...shells],
  };
}
