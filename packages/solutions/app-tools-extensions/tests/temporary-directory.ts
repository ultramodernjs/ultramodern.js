import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Removed when the calling test ends, including when the rest of its setup fails.
export async function temporaryDirectory(prefix: string, parent = tmpdir()) {
  const directory = await mkdtemp(join(parent, prefix));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
