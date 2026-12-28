import { RESOURCE_STAGES } from '@modern-js/utils/universal';
import type { StagePayload } from './types';

/**
 * This application's bundle, set at build time. Payloads the runtime pushes
 * carry it, so on a page that runs several applications the scheduler only
 * takes the stages and routes of its own application.
 */
export const getBundleId = (): string | undefined => {
  try {
    const id = process.env['MODERN_RESOURCE_STAGES_ID'];
    return id === '' ? undefined : id;
  } catch {
    return undefined;
  }
};

/**
 * What the framework runtime tells the resource stage scheduler: the callers
 * push to the global the HTML payloads use instead of importing the
 * scheduler. Only called when `performance.resourceStages` is configured, so
 * the scheduler is running.
 */
const push = (payload: StagePayload) => {
  if (typeof window !== 'undefined') {
    const bundleId = getBundleId();
    if (bundleId !== undefined) payload.b = bundleId;
    if (RESOURCE_STAGES in window) {
      const stages = window[RESOURCE_STAGES];
      if (
        typeof stages === 'object' &&
        stages !== null &&
        'push' in stages &&
        typeof stages.push === 'function'
      ) {
        stages.push(payload);
      }
    }
  }
};

/** The first commit or hydration is done; `interactive` unless it is manual. */
export const markInteractiveStage = () => {
  push({
    a: [
      'interactive',
      typeof performance !== 'undefined' ? Math.round(performance.now()) : 0,
    ],
  });
};

/**
 * The matched routes after routing and after each client side navigation.
 * Client rendered entries pick the stage lists of these routes.
 */
export const setResourceStageRoutes = (routeIds: string[]) => {
  push({ q: routeIds });
};
