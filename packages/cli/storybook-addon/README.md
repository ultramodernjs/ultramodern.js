# Storybook workspace adapter

This private package re-exports the Storybook preset shipped by app-tools. It is not published separately.

Register `@modern-js/app-tools/storybook/preset` in the `addons` array of `.storybook/main.ts` and set `framework` to `storybook-react-rsbuild`. Install `storybook-builder-rsbuild` in the project running Storybook. The preset discovers `modern.config.*` in the application directory. To select a custom file, use `{ name: '@modern-js/app-tools/storybook/preset', options: { configPath: './config/modern.config.ts' } }`.

See the [workspace example](../../../examples/storybook/.storybook/main.ts).
