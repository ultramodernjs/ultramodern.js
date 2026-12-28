import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';

const container = document.getElementById('root');
if (container === null) {
  throw new Error('Missing resource fixture root');
}
createRoot(container).render(React.createElement(App));

import('../test').then(({ Png, a }) => {
  container.dataset['image'] = Png;
  container.dataset['value'] = a;
});
