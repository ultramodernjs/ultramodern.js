import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProdServer } from '@modern-js/prod-server';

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
function startServer(routeFile, createOptions) {
  if (!Boolean(process.env['NODE_ENV'])) {
    process.env['NODE_ENV'] = 'production';
  }

  async function main() {
    const routeFilepath = path.join(__dirname, routeFile);
    const routes = await loadRoutes(routeFilepath);

    const prodServerOptions = createOptions(routes);

    const app = await createProdServer(prodServerOptions);
    const port = process.env['PORT'] || 8080;
    app.listen(
      {
        port,
      },
      () => {
        const address = app.address();
        if (address === null) {
          throw new TypeError('Server has no listening address');
        }
        const { family, port: boundPort } =
          typeof address === 'string'
            ? { family: undefined, port: undefined }
            : address;
        const loopback = family === 'IPv6' ? '[::1]' : '127.0.0.1';
        console.log(
          `\x1b[32mServer is listening on http://${loopback}:${boundPort}`,
          '\x1b[0m',
        );
      },
    );
  }

  main();
}

export default startServer;
