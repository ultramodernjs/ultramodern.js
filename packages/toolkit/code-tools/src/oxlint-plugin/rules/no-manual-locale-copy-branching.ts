import {
  expressionStringValue,
  getSourceText,
  hasLetters,
  normalizeVisibleText,
} from '../ast.ts';
import type { AstNode, Rule, RuleContext } from '../types.ts';

const testedLanguage = (context: RuleContext, node: AstNode) => {
  const text = getSourceText(context, node);
  if (
    !/\b(?:language|locale|lng|currentLanguage)\b/u.test(text) ||
    !/(?:={2,3}|!==?|\.\s*startsWith\s*\()/u.test(text)
  ) {
    return undefined;
  }
  return /['"]([a-z]{2,3})(?:-[A-Za-z0-9]+)*['"]/u.exec(text)?.[1];
};

const isLocaleIdentifier = (text: string | undefined): text is string =>
  text !== undefined &&
  /^[a-z]{2,3}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|\d{3}))?$/u.test(text) &&
  Intl.PluralRules.supportedLocalesOf(text).length > 0;

const isAllowedBranchLiteral = (text: string): boolean =>
  new Set(['page', 'undefined', 'null', 'true', 'false']).has(text);

export const createNoManualLocaleCopyBranchingRule = (): Rule => ({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow manual locale conditionals that choose user-visible copy.',
    },
    schema: [],
  },
  create(context) {
    const reportBranch = (node: AstNode, text: string): void => {
      context.report({
        node,
        message: `Move locale-specific copy branch to i18n resources: ${JSON.stringify(
          normalizeVisibleText(text),
        )}`,
      });
    };

    return {
      ConditionalExpression(node) {
        if (node.test == null) return;
        const language = testedLanguage(context, node.test);
        if (language === undefined) return;

        const branches = [node.consequent, node.alternate].map(branch => ({
          branch,
          text: expressionStringValue(branch),
        }));
        // Even translated words like "ja" and "no" can both be language codes.
        // A locale switch must also select the language it tests.
        if (
          branches.every(({ text }) => isLocaleIdentifier(text)) &&
          branches.some(({ text }) => text?.split('-')[0] === language)
        ) {
          return;
        }

        for (const { branch, text } of branches) {
          if (
            text !== undefined &&
            text !== '' &&
            hasLetters(text) &&
            !isAllowedBranchLiteral(text.trim())
          ) {
            reportBranch(branch as AstNode, text);
          }
        }
      },
    };
  },
});
