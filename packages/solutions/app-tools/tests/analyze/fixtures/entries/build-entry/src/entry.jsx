import React from 'react';
import { createRoot } from 'react-dom/client';

function App() {
  return React.createElement('main', null, 'Build entry');
}

const domNode = document.getElementById('root');
if (domNode !== null) {
  const root = createRoot(domNode);
  root.render(React.createElement(App));
}
