import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compilerBootstrapFixture } from './helpers/compiler-bootstrap';

const compilerPrepareScript = path.resolve(
  __dirname,
  '../templates/workspace-scripts/ultramodern-compiler-prepare.mjs',
);

test.each(['ready', 'absent', 'unlaunchable'])(
  'compiler bootstrap: %s carrier',
  state => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'um-compiler-prepare-')),
    );
    try {
      const { compilerLog } = compilerBootstrapFixture(root, {
        unavailable: state === 'absent',
        executable:
          state === 'unlaunchable'
            ? path.join(root, 'not-a-binary')
            : undefined,
      });
      const result = spawnSync(process.execPath, [compilerPrepareScript], {
        cwd: __dirname,
        encoding: 'utf8',
        env: { ...process.env, ULTRAMODERN_WORKSPACE_ROOT: root },
      });
      if (state === 'ready') {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), process.version);
      } else {
        assert.equal(result.status, 1, result.stderr);
        assert.match(
          result.stderr,
          state === 'absent'
            ? /Owned Effect compiler.*unavailable/u
            : /ENOENT/u,
        );
      }
      assert.deepEqual(JSON.parse(fs.readFileSync(compilerLog, 'utf8')), {
        from: path.join(root, 'package.json'),
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
