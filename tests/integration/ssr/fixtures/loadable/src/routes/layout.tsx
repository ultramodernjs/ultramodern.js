import loadable from '@modern-js/runtime/loadable';

const MyComponent = loadable(() => import('../components/MyComponent'), {});

const Page = () => (
  <div>
    <h1>Loadable Test</h1>
    <MyComponent />
  </div>
);

export default Page;
