import './style.css';

import(
  /* webpackChunkName: "foo" */
  './foo'
).then(({ foo }) => {
  Object.assign(window, { answer: `another ${foo()}` });
});
