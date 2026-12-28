import { writeFileSync } from 'node:fs';

export default class BehaviorResultReporter {
  /** @param {Pick<import('@rstest/core').TestRunEndPayload, 'summary'>} payload */
  onTestRunEnd({ summary }) {
    const { BEHAVIOR_RSTEST_RESULT: file } = process.env;
    if (file === undefined || file === '') return;
    const { passed, failed, total } = summary.tests;
    writeFileSync(
      file,
      JSON.stringify({
        passed,
        failed,
        total,
        filesFailed: summary.files.failed,
      }),
    );
  }
}
