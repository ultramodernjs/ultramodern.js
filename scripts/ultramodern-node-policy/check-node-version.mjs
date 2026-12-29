#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

export const MINIMUM_NODE_VERSION = '26.15.1';

/** @param {string} version */
const parseNodeVersion = version => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (match === null) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
};

export const assertSupportedNodeVersion = (
  currentVersion = process.versions.node,
) => {
  const current = parseNodeVersion(currentVersion);
  const minimum = parseNodeVersion(MINIMUM_NODE_VERSION);
  const supported =
    current !== undefined &&
    minimum !== undefined &&
    (current.major > minimum.major ||
      (current.major === minimum.major &&
        (current.minor > minimum.minor ||
          (current.minor === minimum.minor &&
            current.patch >= minimum.patch))));

  if (!supported) {
    throw new Error(
      `UltraModern.js requires Node.js >=${MINIMUM_NODE_VERSION}; detected v${currentVersion}. Legacy Node runtimes and transpiler fallbacks are unsupported. Run "mise install", then activate the pinned runtime.`,
    );
  }
  return currentVersion;
};

if (
  process.argv[1] !== undefined &&
  process.argv[1] !== '' &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    assertSupportedNodeVersion();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
