import './style.css';

Object.assign(window, { test: 'aaaa' });

import(
  /* webpackChunkName: "foo" */
  './foo'
).then(({ foo }) => {
  Object.assign(window, { answer: foo() });
});
