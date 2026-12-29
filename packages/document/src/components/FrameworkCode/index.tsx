import { Tab, Tabs } from '@rspress/core/theme';
import React, {
  cloneElement,
  type PropsWithChildren,
  useEffect,
  useMemo,
  useRef,
} from 'react';

/**
 * Framework transformation configuration
 */
export interface FrameworkTransform {
  /** Framework identifier (used as Tab value) */
  id: string;
  /** Framework display name (used as Tab label) */
  label: string;
  /** Target import path */
  importPath: string;
  /** Code transformation function that receives original code and returns transformed code */
  transform?: (code: string) => string;
}

/**
 * FrameworkCode component for displaying code examples that support multiple runtime frameworks
 *
 * - Single framework: Renders transformed code directly without Tabs
 * - Multiple frameworks: Displays multiple framework versions using Tabs
 *
 * The component automatically replaces the source import path with each framework's target import path.
 * The code in the document should use the sourcePath, which will be replaced with each framework's importPath.
 */
interface FrameworkCodeProps {
  /** Framework configuration list (optional, if empty and defaultImportPath is provided, will use it for replacement) */
  frameworks?: FrameworkTransform[];
  /** Default selected framework ID (only effective when multiple frameworks are provided) */
  defaultTab?: string;
  /** Source import path used in the document code (will be replaced with each framework's importPath) */
  sourcePath: string;
  /** Default import path to use when frameworks array is empty (optional) */
  defaultImportPath?: string;
}

/**
 * Component wrapper that clones ShikiPre and replaces import paths in the code
 * This preserves shiki's syntax highlighting structure by only replacing the import path string
 * in text nodes, without modifying the HTML structure
 */
const ShikiPreWithCode: React.FC<{
  originalElement: React.ReactElement;
  sourcePath: string;
  targetPath: string;
}> = ({ originalElement, sourcePath, targetPath }) => {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (containerRef.current != null) {
      // Find the pre element inside
      const preElement = containerRef.current.querySelector('pre');
      if (preElement != null) {
        // Get the code element (usually inside pre)
        const codeElement = preElement.querySelector('code') || preElement;

        // Escape special regex characters in source path
        const escapedSource = sourcePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(escapedSource, 'g');

        // Replace import paths in all text nodes, preserving the HTML structure
        const walker = document.createTreeWalker(
          codeElement,
          NodeFilter.SHOW_TEXT,
          null,
        );

        let node;
        while ((node = walker.nextNode()) !== null) {
          if (node.nodeType === Node.TEXT_NODE) {
            const originalText = node.textContent;
            // Only replace if the text contains the source path
            if (
              originalText !== null &&
              originalText !== '' &&
              originalText.includes(sourcePath)
            ) {
              node.textContent = originalText.replace(regex, targetPath);
            }
          }
        }
      }
    }
  }, [originalElement, sourcePath, targetPath]);

  return <div ref={containerRef}>{cloneElement(originalElement)}</div>;
};

const FrameworkCode: React.FC<PropsWithChildren<FrameworkCodeProps>> = ({
  children,
  frameworks,
  defaultTab,
  sourcePath,
  defaultImportPath,
}) => {
  /**
   * Replace source import path with target framework import path
   * Only replaces import/export statements, avoiding comments and string literals
   */
  const replaceImportPath = (
    code: string,
    source: string,
    target: string,
  ): string => {
    // Escape special regex characters in source path
    const escapedSource = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // Match import/export statements with the source path
    // Supports:
    // - import ... from 'source'
    // - import type ... from 'source'
    // - import ... from "source"
    // - export ... from 'source'
    // - export type ... from 'source'
    // Uses a more precise regex that matches the full import/export statement
    const importExportRegex = new RegExp(
      `(import\\s+(?:type\\s+)?[^'"]*from\\s+|export\\s+(?:type\\s+)?[^'"]*from\\s+)(['"\`])${escapedSource}(['"\`])`,
      'g',
    );

    return code.replace(importExportRegex, `$1$2${target}$3`);
  };

  const parseCodeBlocks = (
    children: React.ReactNode,
  ): Array<{
    meta: string;
    code: string;
    language: string;
    title?: string;
    originalElement?: React.ReactElement; // Save original ShikiPre element
  }> => {
    const blocks: Array<{
      meta: string;
      code: string;
      language: string;
      title?: string;
      originalElement?: React.ReactElement;
    }> = [];

    const codeChildContent = (
      child:
        | string
        | { props?: { children?: React.ReactNode } }
        | null
        | undefined,
    ) => {
      if (typeof child === 'string') return child;
      return child?.props?.children || '';
    };

    const traverse = (node: any, depth = 0): void => {
      if (!Boolean(node)) return;

      // Handle Fragment (React.Fragment or <>...</>)
      const elementType: unknown = node.type;
      if (
        elementType === React.Fragment ||
        (typeof elementType === 'symbol' &&
          elementType.toString().includes('Fragment'))
      ) {
        if (Boolean(node.props?.children)) {
          React.Children.forEach(node.props.children, child =>
            traverse(child, depth + 1),
          );
        }
        return;
      }

      // Handle pre > code structure (rspress parsed code blocks)
      if (Boolean(node.props)) {
        // Check if this is ShikiPre component (rspress code block component)
        const nodeType = node.type;
        const isShikiPre =
          (typeof nodeType === 'function' && nodeType.name === 'ShikiPre') ||
          (node.props?.className === 'shiki css-variables' && node.props?.lang);

        // Check if this is a <pre> element containing <code>
        const isPre =
          nodeType === 'pre' ||
          (typeof nodeType === 'string' && nodeType === 'pre') ||
          nodeType?.displayName === 'pre' ||
          (typeof nodeType === 'function' && nodeType.name === 'pre');

        // Handle ShikiPre component (rspress code blocks)
        if (Boolean(isShikiPre)) {
          const lang = node.props.lang || 'ts';
          const title = node.props.title;

          // Extract code content from children
          let codeContent = '';
          const children = node.props.children;

          if (Boolean(children)) {
            // ShikiPre's children is usually a <pre> element
            if (typeof children === 'object' && Boolean(children.props)) {
              // Try to get code from pre element's children
              const preChildren = children.props.children;

              // Recursive function to extract text from React elements
              const extractText = (node: any): string => {
                if (typeof node === 'string') {
                  return node;
                }
                if (Array.isArray(node)) {
                  return node.map(extractText).join('');
                }
                if (Boolean(node?.props?.children)) {
                  return extractText(node.props.children);
                }
                return '';
              };

              codeContent = extractText(preChildren);
            } else if (typeof children === 'string') {
              codeContent = children;
            }
          }

          if (codeContent.trim() !== '') {
            blocks.push({
              meta: Boolean(title) ? `title="${title}"` : '',
              code: codeContent,
              language: lang,
              title,
              originalElement: node, // Save original ShikiPre element
            });
            return;
          }
        }

        // Also check for code elements directly (might be wrapped differently)
        const isCode =
          nodeType === 'code' ||
          (typeof nodeType === 'string' && nodeType === 'code') ||
          nodeType?.displayName === 'code' ||
          (typeof nodeType === 'function' && nodeType.name === 'code') ||
          node.props?.className?.includes('language-');

        if (isPre && Boolean(node.props.children)) {
          const codeElement = React.Children.toArray(node.props.children).find(
            (child: any) => {
              const childType = child?.type;
              return (
                childType === 'code' ||
                (typeof childType === 'string' && childType === 'code') ||
                child?.props?.className?.includes('language-')
              );
            },
          ) as any;

          if (Boolean(codeElement)) {
            let codeContent = '';

            if (typeof codeElement === 'string') {
              codeContent = codeElement;
            } else {
              const children =
                codeElement.props?.children || codeElement.children;
              if (typeof children === 'string') {
                codeContent = children;
              } else if (Array.isArray(children)) {
                codeContent = children.map(codeChildContent).join('');
              } else if (children != null) {
                codeContent = String(children);
              }
            }

            // Extract language from className (e.g., "language-ts" -> "ts")
            const className = codeElement.props?.className || '';
            const languageMatch = className.match(/language-(\w+)/);
            const language = languageMatch?.[1] || 'ts';

            // Extract title from meta or data-title attribute
            const meta =
              codeElement.props?.meta || codeElement.props?.['data-meta'] || '';
            const titleMatch = meta.match(/title="([^"]+)"/);
            const title = titleMatch?.[1] || codeElement.props?.['data-title'];

            if (Boolean(codeContent)) {
              blocks.push({
                meta,
                code: codeContent,
                language,
                title,
              });
            }
            return;
          }
        }

        // Handle direct code element with className containing language- (rspress structure)
        if (
          Boolean(isCode) &&
          !isPre &&
          Boolean(node.props?.className?.includes('language-'))
        ) {
          let codeContent = '';
          const children = node.props?.children;

          if (typeof children === 'string') {
            codeContent = children;
          } else if (Array.isArray(children)) {
            codeContent = children.map(codeChildContent).join('');
          } else if (children != null) {
            codeContent = String(children);
          }

          if (Boolean(codeContent)) {
            const className = node.props.className || '';
            const languageMatch = className.match(/language-(\w+)/);
            const language = languageMatch?.[1] || 'ts';
            const meta = node.props?.meta || '';
            const titleMatch = meta.match(/title="([^"]+)"/);
            const title = titleMatch?.[1] || node.props?.['data-title'];

            blocks.push({
              meta,
              code: codeContent,
              language,
              title,
            });
            return;
          }
        }

        // Handle direct code element with meta prop (alternative MDX structure)
        if (Boolean(node.props.meta) && Boolean(node.props.children)) {
          const metaMatch = node.props.meta.match(
            /(\w+)(?:\s+title="([^"]+)")?/,
          );
          const language = metaMatch?.[1] || 'ts';
          const title = metaMatch?.[2];
          const codeContent = node.props.children;

          if (Boolean(codeContent)) {
            blocks.push({
              meta: node.props.meta,
              code:
                typeof codeContent === 'string'
                  ? codeContent
                  : String(codeContent),
              language,
              title,
            });
            return;
          }
        }

        // Generic check: any element with language- className (rspress might use custom components)
        const className: unknown = node.props.className;
        if (typeof className === 'string' && className.includes('language-')) {
          let codeContent = '';
          const children = node.props?.children;

          if (typeof children === 'string') {
            codeContent = children;
          } else if (Array.isArray(children)) {
            codeContent = children
              .map((c: any) => {
                if (typeof c === 'string') return c;
                // Try to extract text from nested elements
                if (Boolean(c?.props?.children)) {
                  return typeof c.props.children === 'string'
                    ? c.props.children
                    : String(c.props.children);
                }
                return '';
              })
              .join('');
          } else if (children != null) {
            codeContent = String(children);
          }

          if (codeContent.trim() !== '') {
            const languageMatch = className.match(/language-(\w+)/);
            const language = languageMatch?.[1] || 'ts';
            const meta = node.props?.meta || '';
            const titleMatch = meta.match(/title="([^"]+)"/);
            const title = titleMatch?.[1] || node.props?.['data-title'];

            blocks.push({
              meta,
              code: codeContent,
              language,
              title,
            });
            return; // Don't traverse children if we found a code block
          }
        }

        // Recursively traverse children
        if (Boolean(node.props.children)) {
          React.Children.forEach(node.props.children, child =>
            traverse(child, depth + 1),
          );
        }
      }
    };

    // First, try to extract code blocks from children
    React.Children.forEach(children, traverse);

    return blocks;
  };

  const codeBlocks = useMemo(() => parseCodeBlocks(children), [children]);

  // If no code blocks, return children as-is
  if (codeBlocks.length === 0) {
    return <>{children}</>;
  }

  // If frameworks is empty but defaultImportPath is provided, use it for replacement
  if (frameworks == null || frameworks.length === 0) {
    if (defaultImportPath != null && defaultImportPath !== '') {
      return (
        <>
          {codeBlocks.map((block, index) => {
            const transformedCode = replaceImportPath(
              block.code,
              sourcePath,
              defaultImportPath,
            );

            return (
              <pre key={block.title || block.meta || `block-${index}`}>
                <code className={`language-${block.language}`}>
                  {transformedCode}
                </code>
              </pre>
            );
          })}
        </>
      );
    }
    return <>{children}</>;
  }

  // Single framework: render transformed code directly without Tabs
  if (frameworks.length === 1) {
    const framework = frameworks[0];
    if (framework == null) throw new TypeError('Missing framework');
    return (
      <>
        {codeBlocks.map((block, index) => {
          // First replace source import path with framework's import path, then apply custom transform
          let transformedCode = replaceImportPath(
            block.code,
            sourcePath,
            framework.importPath,
          );
          if (framework.transform != null) {
            transformedCode = framework.transform(transformedCode);
          }

          // If we have the original ShikiPre element, clone it with new code
          if (block.originalElement != null) {
            return (
              <ShikiPreWithCode
                key={block.title || block.meta || `block-${index}`}
                originalElement={block.originalElement}
                sourcePath={sourcePath}
                targetPath={framework.importPath}
              />
            );
          }

          // Fallback to simple pre/code if no original element
          return (
            <pre key={block.title || block.meta || `block-${index}`}>
              <code className={`language-${block.language}`}>
                {transformedCode}
              </code>
            </pre>
          );
        })}
      </>
    );
  }

  // Multiple frameworks: display using Tabs
  // Try both formats: string array (labels) and object array
  const defaultFrameworkId = defaultTab || frameworks[0]?.id || '';
  const defaultFrameworkLabel =
    frameworks.find(f => f.id === defaultFrameworkId)?.label ||
    frameworks[0]?.label ||
    '';
  const frameworkValues = frameworks.map(f => f.label);

  const block = codeBlocks[0];
  if (codeBlocks.length === 1 && block !== undefined) {
    return (
      <div>
        <Tabs
          defaultValue={defaultFrameworkLabel}
          values={frameworkValues}
          {...({} as any)}
        >
          {frameworks.map(framework => {
            // First replace source import path with framework's import path, then apply custom transform
            let transformedCode = replaceImportPath(
              block.code,
              sourcePath,
              framework.importPath,
            );
            if (framework.transform != null) {
              transformedCode = framework.transform(transformedCode);
            }

            // If we have the original ShikiPre element, clone it with new code
            const codeElement =
              block.originalElement != null ? (
                <ShikiPreWithCode
                  originalElement={block.originalElement}
                  sourcePath={sourcePath}
                  targetPath={framework.importPath}
                />
              ) : (
                <pre>
                  <code className={`language-${block.language}`}>
                    {transformedCode}
                  </code>
                </pre>
              );

            return (
              <Tab
                key={framework.id}
                value={framework.label}
                label={framework.label}
                {...({} as any)}
              >
                {codeElement}
              </Tab>
            );
          })}
        </Tabs>
      </div>
    );
  }

  // Multiple code blocks: generate multiple framework versions for each block
  return (
    <>
      {codeBlocks.map((block, blockIndex) => (
        <div key={block.title || block.meta || `tabs-${blockIndex}`}>
          <Tabs
            defaultValue={defaultFrameworkLabel}
            values={frameworkValues}
            {...({} as any)}
          >
            {frameworks.map(framework => {
              // First replace source import path with framework's import path, then apply custom transform
              let transformedCode = replaceImportPath(
                block.code,
                sourcePath,
                framework.importPath,
              );
              if (framework.transform != null) {
                transformedCode = framework.transform(transformedCode);
              }

              // If we have the original ShikiPre element, clone it with new code
              const codeElement =
                block.originalElement != null ? (
                  <ShikiPreWithCode
                    originalElement={block.originalElement}
                    sourcePath={sourcePath}
                    targetPath={framework.importPath}
                  />
                ) : (
                  <pre>
                    <code className={`language-${block.language}`}>
                      {transformedCode}
                    </code>
                  </pre>
                );

              return (
                <Tab
                  key={framework.id}
                  value={framework.label}
                  label={framework.label}
                  {...({} as any)}
                >
                  {codeElement}
                </Tab>
              );
            })}
          </Tabs>
        </div>
      ))}
    </>
  );
};

export default FrameworkCode;
