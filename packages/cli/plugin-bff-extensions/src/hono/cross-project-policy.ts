import {
  checkCrossProjectPolicyResponse,
  type ResolvedCrossProjectPolicy,
} from '../cross-project-policy/evaluation';

type HonoPolicyMiddleware = (
  context: { req: { method: string; header(): Record<string, string> } },
  next: () => Promise<void | Response>,
) => Promise<Response | undefined>;

export const createHonoCrossProjectPolicyMiddleware = (
  policy: ResolvedCrossProjectPolicy,
  routePath: string,
): HonoPolicyMiddleware =>
  async function honoCrossProjectPolicyMiddleware(context, next) {
    const denial = checkCrossProjectPolicyResponse(
      context.req.header(),
      policy,
      {
        method: context.req.method,
        routePath,
      },
    );
    if (denial !== null) {
      return denial;
    }

    const result = await next();
    return result instanceof Response ? result : undefined;
  };
