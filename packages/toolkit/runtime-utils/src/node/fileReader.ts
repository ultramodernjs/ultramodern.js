import { Buffer } from 'node:buffer';
import { promisify } from 'node:util';
import Fs from '@modern-js/utils/fs-extra';
import { createMemoryStorage } from './storer';
import type { Storage } from './storer/storage';

type ReadFileSystem = {
  stat(
    path: string,
    callback: (error?: Error | null, stats?: { isFile(): boolean }) => void,
  ): void;
} & (
  | { promises: { readFile(path: string): Promise<string | Buffer> } }
  | {
      readFile(
        path: string,
        callback: (error?: Error | null, data?: string | Buffer) => void,
      ): void;
    }
);

export class FileReader {
  private storage: Storage<Buffer | null>;

  private fs: ReadFileSystem;

  constructor(storage: Storage<Buffer | null>) {
    this.fs = Fs;
    this.storage = storage;
  }

  async readFile(path: string, encoding?: 'utf-8'): Promise<string | null>;
  async readFile(path: string, encoding?: 'buffer'): Promise<Buffer | null>;
  async readFile(
    path: string,
    encoding: 'utf-8' | 'buffer' = 'utf-8',
  ): Promise<string | Buffer | null> {
    const { fs } = this;
    const _readfile = this._readFileFactory(fs);
    return _readfile(path, encoding);
  }

  async readFileFromSystem(
    path: string,
    encoding?: 'utf-8',
  ): Promise<string | null>;
  async readFileFromSystem(
    path: string,
    encoding?: 'buffer',
  ): Promise<Buffer | null>;
  async readFileFromSystem(
    path: string,
    encoding: 'utf-8' | 'buffer' = 'utf-8',
  ): Promise<string | Buffer | null> {
    const _readfile = this._readFileFactory(Fs);
    return _readfile(path, encoding);
  }

  _readFileFactory(fs: ReadFileSystem) {
    return async (
      path: string,
      encoding: 'utf-8' | 'buffer' = 'utf-8',
    ): Promise<string | Buffer | null> => {
      const cache = await this.storage.get(path);
      if (cache === null) {
        return null;
      }
      if (cache !== undefined) {
        return this.encodingContent(cache, encoding);
      }

      const isExistFile = await new Promise(resolve => {
        fs.stat(path, (err, stats) => {
          resolve(err == null && stats?.isFile() === true);
        });
      });

      if (isExistFile === true) {
        const data =
          'promises' in fs
            ? await fs.promises.readFile(path)
            : await promisify(fs.readFile.bind(fs))(path);
        if (data === undefined) {
          throw new Error(`Missing file content: ${path}`);
        }
        const content = typeof data === 'string' ? Buffer.from(data) : data;

        this.storage.set(path, content);

        return this.encodingContent(content, encoding);
      } else {
        // if is not exist, return null value.
        this.storage.set(path, null);
        return null;
      }
    };
  }

  /**
   * Clear the file cache.
   */
  reset(fs?: ReadFileSystem) {
    if (fs !== undefined) {
      this.fs = fs;
    }
    return this.storage.clear?.() ?? Promise.resolve();
  }

  private encodingContent(value: Buffer, encoding: 'utf-8' | 'buffer') {
    if (encoding === 'utf-8') {
      return value.toString();
    }

    return value;
  }
}

export const fileReader = new FileReader(createMemoryStorage('__file__system'));
