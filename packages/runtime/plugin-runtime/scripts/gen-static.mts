import { fileURLToPath } from 'node:url';
import fs from '@modern-js/utils/fs-extra';
import { ROUTER_DATA_JSON_ID } from '../src/core/constants.ts';
import {
  createModernInline,
  runRouterDataFnStr,
  runWindowFnStr,
} from '../src/router/runtime/constants.ts';

const directory = new URL('../static/', import.meta.url);
await fs.ensureDir(fileURLToPath(directory));
for (const [file, script] of Object.entries({
  'modern-inline.js': createModernInline(ROUTER_DATA_JSON_ID),
  'modern-run-router-data-fn.js': runRouterDataFnStr,
  'modern-run-window-fn.js': runWindowFnStr,
})) {
  await fs.writeFile(fileURLToPath(new URL(file, directory)), script);
}
