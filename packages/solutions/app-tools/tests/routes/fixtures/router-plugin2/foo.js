const foo = () =>
  import(/* webpackChunkName: "bar" */ './bar').then(
    ({ default: bar }) => `${bar()}foo`,
  );

export default foo;
