import type { Entrypoint, HtmlPartials, HtmlTemplates } from '@modern-js/types';
import { findExists, fs } from '@modern-js/utils';
import path from 'path';
import type { AppNormalizedConfig } from '../../types';
import type { AppToolsContext, AppToolsHooks } from '../../types/plugin';
import { HTML_PARTIALS_EXTENSIONS, HTML_PARTIALS_FOLDER } from './constants';
import * as templates from './templates';

enum PartialPosition {
  TOP = 'top',
  HEAD = 'head',
  BODY = 'body',
  BOTTOM = 'bottom',
  INDEX = 'index',
}

const findPartials = (
  dir: string,
  entryName: string,
  position: PartialPosition,
) => {
  if (fs.existsSync(dir)) {
    const base = findExists(
      HTML_PARTIALS_EXTENSIONS.map(ext =>
        path.resolve(dir, `${position}${ext}`),
      ),
    );

    const entryFile =
      entryName.length > 0
        ? findExists(
            HTML_PARTIALS_EXTENSIONS.map(ext =>
              path.resolve(dir, entryName, `${position}${ext}`),
            ),
          )
        : false;
    const file = entryFile !== false && entryFile !== '' ? entryFile : base;

    return file !== false && file !== ''
      ? { file, content: fs.readFileSync(file, 'utf8') }
      : null;
  }
  return null;
};

export const getModifyHtmlPartials = (
  partials: Record<keyof HtmlPartials, string[]>,
) => {
  const append = (type: keyof HtmlPartials, ...script: string[]) => {
    script.forEach(item => {
      partials[type].push(item);
    });
  };
  const prepend = (type: keyof HtmlPartials, ...script: string[]) => {
    script.forEach(item => {
      partials[type].unshift(item);
    });
  };
  return {
    top: {
      append: (...script: string[]) => append(PartialPosition.TOP, ...script),
      prepend: (...script: string[]) => prepend(PartialPosition.TOP, ...script),
      current: partials.top, // compat old plugin
    },
    head: {
      append: (...script: string[]) => append(PartialPosition.HEAD, ...script),
      prepend: (...script: string[]) =>
        prepend(PartialPosition.HEAD, ...script),
      current: partials.head, // compat old plugin
    },
    body: {
      append: (...script: string[]) => append(PartialPosition.BODY, ...script),
      prepend: (...script: string[]) =>
        prepend(PartialPosition.BODY, ...script),
      current: partials.body, // compat old plugin
    },
  };
};

const resolveConfiguredTemplate = (
  template: AppNormalizedConfig['html']['template'],
  entryName: string,
  appDirectory: string,
) => {
  const filepath =
    typeof template === 'function'
      ? (template as (params: { entryName: string }) => string | undefined)({
          entryName,
        })
      : template;

  if (typeof filepath !== 'string' || filepath.length === 0) {
    return null;
  }

  return path.isAbsolute(filepath)
    ? filepath.replace(/\\/g, '/')
    : path.resolve(appDirectory, filepath).replace(/\\/g, '/');
};

// generate html template for
export const getHtmlTemplate = async (
  entrypoints: Entrypoint[],
  hooks: AppToolsHooks,
  {
    appContext,
    config,
  }: {
    appContext: AppToolsContext;
    config: AppNormalizedConfig;
  },
) => {
  const { appDirectory, internalDirectory } = appContext;
  const {
    source: { configDir },
  } = config;

  const htmlDir = path.resolve(
    appDirectory,
    configDir || '',
    HTML_PARTIALS_FOLDER,
  );

  const htmlTemplates: HtmlTemplates = {};
  const partialsByEntrypoint: Record<string, HtmlPartials> = {};

  for (const entrypoint of entrypoints) {
    const { entryName, isMainEntry } = entrypoint;
    const name = entrypoints.length === 1 && isMainEntry ? '' : entryName;
    const configuredTemplate = resolveConfiguredTemplate(
      config.html.template,
      entryName,
      appDirectory,
    );

    if (configuredTemplate !== null) {
      htmlTemplates[entryName] = configuredTemplate;
      continue;
    }

    const customIndexTemplate = findPartials(
      htmlDir,
      name,
      PartialPosition.INDEX,
    );
    if (customIndexTemplate !== null) {
      htmlTemplates[entryName] = customIndexTemplate.file.replace(/\\/g, '/');
    } else {
      const getPartialInitValue = (position: PartialPosition) => {
        const partial = findPartials(htmlDir, name, position);
        return partial !== null ? [partial.content] : [];
      };
      const partials: Record<keyof HtmlPartials, string[]> = {
        top: getPartialInitValue(PartialPosition.TOP),
        head: getPartialInitValue(PartialPosition.HEAD),
        body: getPartialInitValue(PartialPosition.BODY),
      };

      await hooks.modifyHtmlPartials.call({
        entrypoint,
        partials: getModifyHtmlPartials(partials),
      });

      const templatePath = path.resolve(
        internalDirectory,
        entryName,
        'index.html',
      );

      fs.outputFileSync(templatePath, templates.html(partials), 'utf8');

      htmlTemplates[entryName] = templatePath.replace(/\\/g, '/');
      partialsByEntrypoint[entryName] = partials;

      const bottomTemplate = findPartials(
        htmlDir,
        name,
        PartialPosition.BOTTOM,
      );
      if (bottomTemplate !== null) {
        htmlTemplates[`__${entryName}-bottom__`] = bottomTemplate.content;
      }
    }
  }
  return {
    partialsByEntrypoint,
    htmlTemplates,
  };
};
