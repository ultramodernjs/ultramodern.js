import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';

window.document.title = 'main';

const domNode = document.getElementById('root');
if (domNode !== null) {
  const root = createRoot(domNode);
  root.render(React.createElement(App));
}
