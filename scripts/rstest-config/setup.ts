import { Console } from 'node:console';
import path from 'node:path';
import { expect } from '@rstest/core';
import { createSnapshotSerializer } from 'path-serializer';

global.console.Console = Console;

// Disable chalk in test
process.env.FORCE_COLOR = '0';

expect.addSnapshotSerializer(
  createSnapshotSerializer({
    workspace: path.join(__dirname, '..', '..'),
    afterSerialize: serialized =>
      serialized.replace(
        /(?<=\.modern-js\/tsgo\/tsconfig\.)[a-f0-9]{10}(?=\.json)/gu,
        '<hash>',
      ),
    replace: [
      {
        mark: 'fragment',
        match: /(?<=\/)modern-js\/stub-builder\/[^/]+\/[^/]+/,
      },
    ],
  }),
);
