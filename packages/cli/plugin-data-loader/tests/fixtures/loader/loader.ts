function loader() {
  return Promise.resolve('request profile page');
}
function loader2() {
  return Promise.resolve('request profile layout');
}
const loader3 = () => Promise.resolve({ message: 'hello user' });

// src/routes/layout.tsx
const loader4 = () => Promise.resolve({ message: 'from  server' });

export {
  loader as loader_0,
  loader2 as loader_1,
  loader3 as loader_2,
  loader4 as loader_3,
};
