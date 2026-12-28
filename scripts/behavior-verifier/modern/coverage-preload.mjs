import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { stopCoverage, takeCoverage } from 'node:v8';

const { NODE_V8_COVERAGE: coverageDir, BEHAVIOR_BUILD_LOG_DIR: buildLogDir } =
  process.env;
if (coverageDir !== undefined && coverageDir !== '') {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      takeCoverage();
      // Suppress the exit snapshot of reset counters (filenames use milliseconds).
      stopCoverage();
      process.exit(0);
    });
  }
}

// Test helpers can consume a compiler's stderr without forwarding it to Rstest.
// Keep a per-compiler log regardless of how the test launched the CLI.
const [, cli = '', command = ''] = process.argv;
const logDir = buildLogDir || coverageDir;
if (
  logDir !== undefined &&
  logDir !== '' &&
  /^modern(?:\.js)?$/.test(path.basename(cli)) &&
  ['build', 'dev'].includes(command)
) {
  const log = path.join(logDir, `modern-${command}-${process.pid}.log`);
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write;
    /**
     * @param {BufferEncoding | ((error?: Error | null) => void)} [encodingOrCallback]
     * @param {(error?: Error | null) => void} [callback]
     */
    stream.write = function (chunk, encodingOrCallback, callback) {
      appendFileSync(log, chunk);
      if (typeof encodingOrCallback === 'function') {
        return write.call(this, chunk, undefined, encodingOrCallback);
      }
      return write.call(this, chunk, encodingOrCallback, callback);
    };
  }
  if (command === 'build')
    process.once('exit', code => {
      if (code > 0)
        appendFileSync(log, `\nmodern build exited with code ${code}\n`);
    });
}
