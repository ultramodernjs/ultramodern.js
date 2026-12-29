import {
  preserveUnknownProjectionFields,
  reconcileGeneratedOverlayUrls,
} from '../ultramodern-tooling/config';
import { rpcPath } from './api/rpc';
import { createServerExecutionOverlay } from './backend-federation';
import { createDevelopmentOverlay } from './contracts';
import { createDeliveryUnitRecord } from './delivery-unit';
import { isPlainObject } from './delivery-unit-stamp';
import {
  appEmitsBrowserUi,
  appHasApi,
  resolveApiPrefix,
  resolveApiProtocol,
} from './descriptors';
import type { WorkspaceApp } from './types';

/** Preserve authored overlay data while projecting one newly added unit. */
export function projectAddedVerticalDevelopmentOverlay(
  scope: string,
  existing: Record<string, unknown>,
  existingVerticals: WorkspaceApp[],
  vertical: WorkspaceApp,
): Record<string, unknown> {
  const overlay = structuredClone(existing);
  const projected = createDevelopmentOverlay(scope, existingVerticals);
  if (!isPlainObject(projected))
    throw new Error('Expected development overlay object.');
  Object.assign(
    overlay,
    reconcileGeneratedOverlayUrls(overlay, projected, projected),
  );
  overlay['serverExecution'] = preserveUnknownProjectionFields(
    overlay['serverExecution'],
    projected['serverExecution'],
  );
  const ports = overlay['ports'];
  if (!isPlainObject(ports))
    throw new Error('Expected development overlay ports object.');
  ports[vertical.id] = vertical.port;
  const manifests = (overlay['manifests'] ??= {});
  if (!isPlainObject(manifests))
    throw new Error('Expected development overlay manifests object.');
  if (appEmitsBrowserUi(vertical))
    manifests[vertical.id] =
      `http://localhost:${vertical.port}/mf-manifest.json`;
  else delete manifests[vertical.id];
  if (appHasApi(vertical)) {
    const serverExecution = (overlay['serverExecution'] ??= {});
    if (!isPlainObject(serverExecution))
      throw new Error('Expected development overlay serverExecution object.');
    serverExecution[vertical.id] = createServerExecutionOverlay(
      scope,
      vertical,
    );
    const apis = (overlay['apis'] ??= {});
    if (!isPlainObject(apis))
      throw new Error('Expected development overlay apis object.');
    apis[vertical.id] = `http://localhost:${vertical.port}${
      resolveApiProtocol(vertical) === 'rpc'
        ? rpcPath(vertical)
        : resolveApiPrefix(vertical)
    }`;
  }
  return overlay;
}

export function projectAddedShellDevelopmentOverlay(
  existing: Record<string, unknown>,
  shell: WorkspaceApp,
): Record<string, unknown> {
  const overlay = structuredClone(existing);
  const ports = overlay['ports'];
  if (!isPlainObject(ports))
    throw new Error('Expected development overlay ports object.');
  ports[shell.id] = shell.port;
  return overlay;
}

/** Final discovery changes identity fields, never authored endpoint policy. */
export function projectResolvedDevelopmentOverlay(
  scope: string,
  existing: Record<string, unknown>,
  apps: readonly WorkspaceApp[],
): Record<string, unknown> {
  const overlay = structuredClone(existing);
  for (const app of apps) {
    if (!appHasApi(app)) continue;
    const executions = overlay['serverExecution'];
    const execution = isPlainObject(executions)
      ? executions[app.id]
      : undefined;
    const deliveryUnit = isPlainObject(execution)
      ? execution['deliveryUnit']
      : undefined;
    const node = isPlainObject(execution) ? execution['node'] : undefined;
    const expectedNode = isPlainObject(node) ? node['expected'] : undefined;
    if (!isPlainObject(deliveryUnit) || !isPlainObject(expectedNode))
      throw new Error(
        `Resolved development overlay requires the authored execution identity for ${app.id}.`,
      );
    const record = createDeliveryUnitRecord(scope, app);
    const expected = {
      unitId: record.unitId,
      buildMarker: record.buildMarker,
    };
    Object.assign(deliveryUnit, expected);
    Object.assign(expectedNode, expected);
  }
  return overlay;
}
