import type { URL } from 'node:url';
import { resolveOfficialTsrs } from './internal-effect-discovery';

export function getBuildConfigEnvironment(name: string): string | undefined {
  return process.env[name];
}

export type ResolveEffectTsgoCompilerOptions = {
  /** Module URL or absolute filename used to resolve the consumer's compiler. */
  from: string | URL;
};

export function resolveEffectTsrsCompiler({
  from,
}: ResolveEffectTsgoCompilerOptions): string {
  try {
    return resolveOfficialTsrs(from).executable;
  } catch (cause) {
    throw new Error(
      `Cannot resolve official Effect tsrs from ${String(from)}. Install the matching @effect/tsgo and tsrs packages with platform dependencies. ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

export const resolveEffectTsgoCompiler = resolveEffectTsrsCompiler;
