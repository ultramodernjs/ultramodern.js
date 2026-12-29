import type { AppTools, CliPlugin } from '@modern-js/app-tools/cli-config';
import { WORKSPACE_LOCAL_BUILD_FLAG } from '@modern-js/app-tools-extensions/release-identity';
import type { Command } from '@modern-js/utils';
import { REQUIRE_PUBLIC_ORIGIN } from './workspace-public-surface';

/** Build help without loading authored configuration or preparing plugins. */
export function createRouteGenerationCommand(program: Command): Command {
  return program
    .command('routes-generate')
    .description('Generate routes and entries for the configured renderer')
    .allowExcessArguments(false)
    .option('-c, --config <file>', 'Use the specified configuration file');
}

/** Reuse the selected renderer's discovery and emission lifecycle without a build. */
export function nativeEntryCommandPlugin(): CliPlugin<AppTools> {
  return {
    name: '@modern-js/renderer-native-entry-command',
    pre: ['@modern-js/app-tools'],
    setup(api) {
      api.addCommand(({ program }) => {
        const build = program.commandsMap.get('build');
        if (build === undefined)
          throw new Error('UltraModern requires the app-tools build command');
        build.option(
          WORKSPACE_LOCAL_BUILD_FLAG,
          'Compile with local discovery and a non-promotable identity (requires --deploy-target node)',
        );
        build.option(
          REQUIRE_PUBLIC_ORIGIN,
          'Require a production origin for indexable workspace routes',
        );
        createRouteGenerationCommand(program).action(async () => {
          try {
            const { entrypoints } = api.getAppContext();
            if (entrypoints.length === 0) {
              throw new Error('Route generation requires an application entry');
            }
            await api.getHooks().generateEntryCode.call({ entrypoints });
          } finally {
            await api.getHooks().onBeforeExit.call();
          }
        });
      });
    },
  };
}
