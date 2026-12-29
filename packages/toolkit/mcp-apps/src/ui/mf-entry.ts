import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createMfView, type MfViewConfig } from './mf';

const root = document.getElementById('root');
const configElement = document.getElementById('modern-mcp-config');
const text = configElement?.textContent;
if (root === null || text === undefined || text === null || text === '') {
  throw new Error('MCP shell requires a root element and MF configuration');
}

// The resource reader injects this configuration before returning the HTML.
const config: MfViewConfig = JSON.parse(text);
createRoot(root).render(createElement(createMfView(config)));
