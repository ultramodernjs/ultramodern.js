import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from '@rstest/core';
import { convertBackendOptions as browserOptions } from '../src/runtime/i18n/backend/defaults';
import {
  convertBackendOptions as nodeOptions,
  resolveDefaultLocalesDir,
} from '../src/runtime/i18n/backend/defaults.node';

const makeTempDir = (...dirs: string[]): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-defaults-'));
  for (const dir of dirs) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  return root;
};

describe('node backend default loadPath', () => {
  test('prefers the project-root ./locales convention (the detection root)', () => {
    const root = makeTempDir('locales', 'config/public/locales');
    expect(resolveDefaultLocalesDir(root)).toBe('./locales');
  });

  test('falls back to ./config/public/locales when only it exists', () => {
    const root = makeTempDir('config/public/locales');
    expect(resolveDefaultLocalesDir(root)).toBe('./config/public/locales');
  });

  test('defaults to ./locales when neither conventional directory exists', () => {
    const root = makeTempDir();
    expect(resolveDefaultLocalesDir(root)).toBe('./locales');
  });
});

test('empty server candidates omit unresolved paths without changing browser paths', () => {
  const options = {
    loadPath: '/locales',
    addPath: '',
    serverLoadPaths: [],
    serverAddPaths: [''],
  };
  expect(nodeOptions(options)).toStrictEqual({});
  expect(browserOptions(options)).toStrictEqual({
    loadPath: '/locales',
    addPath: '',
  });
});
