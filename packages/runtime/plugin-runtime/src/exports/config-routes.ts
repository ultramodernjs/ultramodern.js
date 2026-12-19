// @effect-diagnostics strictBooleanExpressions:off
/**
 * Type definitions for config-based routing
 */

// Import shared types from parser
import type {
  DefineRoutesFunction,
  LayoutFunction,
  PageFunction,
  RouteConfig,
  RouteFunction,
  RouteFunctions,
  WildcardFunction,
} from '../router/cli/config-routes/parseRouteConfig';

// Re-export types for backward compatibility
export type {
  DefineRoutesFunction,
  LayoutFunction,
  PageFunction,
  RouteConfig,
  RouteFunction,
  RouteFunctions,
  WildcardFunction,
};

/**
 * defineRoutes - main function to define route configurations
 */
export function defineRoutes(
  routesCallback: (
    routeFunctions: RouteFunctions,
    fileRoutes: RouteConfig[],
  ) => RouteConfig[],
): (
  routeFunctions: RouteFunctions,
  fileRoutes: RouteConfig[],
) => RouteConfig[] {
  return routesCallback;
}
