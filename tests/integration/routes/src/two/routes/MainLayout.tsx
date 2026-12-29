import { Outlet } from '@modern-js/runtime/router';

const MainLayout = () => (
  <main aria-label="User directory">
    <Outlet />
  </main>
);

export default MainLayout;
