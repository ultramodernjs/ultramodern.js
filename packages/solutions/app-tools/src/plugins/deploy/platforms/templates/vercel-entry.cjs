const fs = require('node:fs/promises');
const path = require('node:path');
const { createProdServer } = require('@modern-js/prod-server');

/** @typedef {import('@modern-js/prod-server').ProdServerOptions} ProdServerOptions */
/** @typedef {NonNullable<ProdServerOptions['routes']>} Routes */

/**
 * @param {string} routeFilepath
 * @returns {Promise<Routes>}
 */
async function loadRoutes(routeFilepath) {
  try {
    await fs.access(routeFilepath);
    const content = await fs.readFile(routeFilepath, 'utf-8');
    const routeSpec = JSON.parse(content);
    return routeSpec.routes || [];
  } catch {
    console.warn(
      'route.json not found or invalid, continuing with empty routes.',
    );
    return [];
  }
}

/**
 * @param {string} routeFile
 * @param {(routes: Routes) => ProdServerOptions} createOptions
 */
function createServerlessHandler(routeFile, createOptions) {
  if (!Boolean(process.env['NODE_ENV'])) {
    process.env['NODE_ENV'] = 'production';
  }

  /** @typedef {Awaited<ReturnType<typeof initServer>>} RequestListener */
  /** @type {RequestListener | null} */
  let requestHandler = null;

  async function initServer() {
    const routeFilepath = path.join(__dirname, routeFile);
    const routes = await loadRoutes(routeFilepath);

    const prodServerOptions = createOptions(routes);

    const app = await createProdServer(prodServerOptions);

    return app.getRequestListener();
  }

  async function createHandler() {
    try {
      requestHandler = await initServer();
      return requestHandler;
    } catch (error) {
      console.error('Error creating server:', error);
      process.exit(1);
    }
  }

  const handlerCreationPromise = createHandler();

  /** @type {RequestListener} */
  const handler = async (req, res) => {
    const listener = requestHandler ?? (await handlerCreationPromise);
    return listener(req, res);
  };

  return handler;
}

module.exports = createServerlessHandler;
