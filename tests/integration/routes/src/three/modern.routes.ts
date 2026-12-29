import { defineRoutes } from '@modern-js/runtime/config-routes';

export default defineRoutes(({ page }, fileRoutes) => {
  const root = fileRoutes[0];
  if (root === undefined) {
    throw new TypeError('Expected a conventional root route');
  }
  const { children } = root;
  if (children == null) {
    return fileRoutes;
  }

  // Scenario 1: Config routes override conventional routes
  // The 'shop' route overrides conventional routes/shop/page.tsx
  const shopPageIndex = children.findIndex(
    route => route.id === 'three_shop/page',
  );
  children.splice(shopPageIndex, 1);
  children.push(page('routes/CustomShop.tsx', 'shop'));

  // Scenario 2: Config routes supplement conventional routes
  // 'settings' is config-only, no conventional counterpart
  children.push(page('routes/Settings.tsx', 'settings'));

  // Scenario 3: Mixed nested routes
  // Add a config child route under the conventional 'user' layout
  const userRoute = children.find(route => route.path === 'user');
  userRoute?.children?.push(page('routes/user/CustomTab.tsx', 'custom-tab'));

  // Scenario 4: Auto-discovery of companion files for config route
  // Product.tsx auto-discovers Product.data.ts and Product.error.tsx
  children.push(page('routes/Product.tsx', 'product/:id'));

  return fileRoutes;
});
