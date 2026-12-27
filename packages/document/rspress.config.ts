import { pluginSass } from '@rsbuild/plugin-sass';
import { transformerNotationHighlight } from '@shikijs/transformers';
import path from 'path';
import { defineUltraModernConfig as defineConfig } from './ultramodern-preset/src/index.ts';

const docPath = path.join(__dirname, 'docs');
const siteTitle = 'Modern.js';
const siteDescription =
  'The Modern.js framework is a progressive web framework based on React. At ByteDance, we use Modern.js to build upper-level frameworks that have supported the development of thousands of web applications.';
const socialDescription =
  'A Progressive React Framework for modern web development.';

export default defineConfig({
  root: docPath,
  llms: true,
  title: siteTitle,
  description: siteDescription,
  base: '/',
  logo: 'https://lf-cdn-tos.bytescm.com/obj/static/webinfra/modern-js-website/assets/images/images/modernjs-logo.svg',
  icon: 'https://lf3-static.bytednsdoc.com/obj/eden-cn/uhbfnupenuhf/favicon.ico',
  lang: 'en',
  themeDir: path.join(__dirname, 'src'),
  markdown: {
    checkDeadLinks: true,
    shiki: {
      transformers: [transformerNotationHighlight()],
    },
  },
  search: {
    codeBlocks: true,
  },
  themeConfig: {
    locales: [
      {
        lang: 'zh',
        title: siteTitle,
        description: socialDescription,
        label: '简体中文',
      },
      {
        lang: 'en',
        title: siteTitle,
        description: socialDescription,
        label: 'English',
      },
    ],
    editLink: {
      docRepoBaseUrl:
        'https://github.com/web-infra-dev/modern.js/tree/main/packages/document/docs',
      text: 'Edit this page on GitHub',
    },
    socialLinks: [
      {
        icon: 'discord',
        mode: 'link',
        content: 'https://discord.gg/qPCqYg38De',
      },
      {
        icon: 'github',
        mode: 'link',
        content: 'https://github.com/web-infra-dev/modern.js',
      },
    ],
  },
  route: {
    // exclude document fragments from routes
    exclude: ['scripts/**', '**/zh/components/**', '**/en/components/**'],
  },
  replaceRules: [
    {
      // The major version is different inside the ByteDance,
      // so we use a flag to define it.
      search: /MAJOR_VERSION/g,
      replace: '2',
    },
  ],
  builderConfig: {
    performance: {
      buildCache: false,
    },
    tools: {
      // FIXME: use `?raw` after upgrading to Rsbuild@1.4.0, https://github.com/web-infra-dev/rsbuild/pull/5355
      rspack(_config, { addRules }) {
        addRules([
          {
            test: /\.txt$/i,
            type: 'asset/source',
          },
        ]);
      },
    },
    output: {
      dataUriLimit: 0,
    },
    dev: {
      lazyCompilation: process.env.LAZY !== 'false',
    },
    resolve: {
      alias: {
        '@site-docs': path.join(__dirname, './docs/zh'),
        '@site-docs-en': path.join(__dirname, './docs/en'),
        '@site': require('path').resolve(__dirname),
      },
    },
    plugins: [pluginSass()],
  },
});
