import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNetlifyFunction } from '@modern-js/prod-server/netlify';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

  /** @typedef {Awaited<ReturnType<typeof createNetlifyFunction>>} NetlifyHandler */
  /** @type {NetlifyHandler | null} */
  let requestHandler = null;

  async function initServer() {
    const routeFilepath = path.join(__dirname, routeFile);
    const routes = await loadRoutes(routeFilepath);

    const prodServerOptions = createOptions(routes);

    return createNetlifyFunction(prodServerOptions);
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

  /** @type {NetlifyHandler} */
  const handler = async (request, context) => {
    const readyHandler = requestHandler ?? (await handlerCreationPromise);
    return readyHandler(request, context);
  };

  return handler;
}

export default createServerlessHandler;
