import {
  createLatestLanguageSyncBinding,
  type LanguageSyncFailure,
} from '../src/language-sync/controller';

interface Target {
  language: string;
}

interface PendingChange {
  language: string;
  promise: Promise<void>;
  reject: (error: Error) => void;
  resolve: () => void;
}

const deferredChanger = (target: Target) => {
  const pending: PendingChange[] = [];
  const changeLanguage = (_target: Target, language: string) => {
    let resolvePromise!: () => void;
    let rejectPromise!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    pending.push({
      language,
      promise,
      reject: rejectPromise,
      resolve: () => {
        target.language = language;
        resolvePromise();
      },
    });
    return promise;
  };
  return { changeLanguage, pending };
};

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('latest language synchronization coordinator', () => {
  afterEach(() => {
    rstest.useRealTimers();
    rstest.restoreAllMocks();
  });

  test('retains a request issued before commit-phase activation', async () => {
    const target = { language: 'en' };
    const changeLanguage = rstest
      .fn<() => Promise<undefined>>()
      .mockResolvedValue(undefined);
    const binding = createLatestLanguageSyncBinding<Target>();
    binding.updateCallbacks({
      changeLanguage,
      commitLanguage: () => undefined,
      readLanguage: current => current.language,
    });

    binding.request('cs');
    expect(changeLanguage).not.toHaveBeenCalled();
    binding.activate(target);
    expect(changeLanguage).toHaveBeenCalledWith(target, 'cs');
    await flush();
    binding.deactivate();
  });

  test('ignores blank requests and never commits a cleared in-flight change', () => {
    const target = { language: 'en' };
    const { changeLanguage, pending } = deferredChanger(target);
    const commitLanguage = rstest.fn();
    const binding = createLatestLanguageSyncBinding<Target>();
    binding.updateCallbacks({ changeLanguage, commitLanguage });
    binding.activate(target);
    binding.request('  ');
    expect(pending).toHaveLength(0);
    binding.request('cs');
    binding.clearRequest();
    const [change] = pending;
    if (change === undefined) throw new Error('Expected a pending change');
    change.resolve();
    return flush().then(() => {
      expect(commitLanguage).not.toHaveBeenCalled();
      binding.deactivate();
    });
  });

  test('starts newer work immediately and repairs a late stale mutation', async () => {
    const target = { language: 'en' };
    const { changeLanguage, pending } = deferredChanger(target);
    const commits: string[] = [];
    const binding = createLatestLanguageSyncBinding<Target>();
    binding.updateCallbacks({
      changeLanguage,
      commitLanguage: (_target, language) => commits.push(language),
      readLanguage: current => current.language,
    });
    binding.activate(target);

    binding.request('cs');
    binding.request('de');

    const latest = pending[1];
    if (latest === undefined) throw new Error('Expected latest change');
    latest.resolve();
    await latest.promise;
    await flush();
    expect(commits).toEqual(['de']);

    const stale = pending[0];
    if (stale === undefined) throw new Error('Expected stale change');
    stale.resolve();
    await stale.promise;
    await flush();
    expect(target.language).toBe('cs');

    const repair = pending[2];
    if (repair === undefined) throw new Error('Expected repair change');
    repair.resolve();
    await repair.promise;
    await flush();
    expect(target.language).toBe('de');
    expect(commits.at(-1)).toBe('de');
  });

  test('bounds permanent failures and reports the final consequence once', async () => {
    rstest.useFakeTimers();
    const target = { language: 'en' };
    const failures: LanguageSyncFailure[] = [];
    const changeLanguage = rstest.fn(async () => {
      throw new Error('resources unavailable');
    });
    const binding = createLatestLanguageSyncBinding<Target>({
      attemptTimeoutMs: 1_000,
      maxAttempts: 3,
      retryDelayMs: () => 10,
    });
    binding.updateCallbacks({
      changeLanguage,
      commitLanguage: () => undefined,
      readLanguage: current => current.language,
      reportFailure: failure => failures.push(failure),
    });
    binding.activate(target);
    binding.request('cs');

    await flush();
    await rstest.advanceTimersByTimeAsync(10);
    await flush();
    await rstest.advanceTimersByTimeAsync(10);
    await flush();

    expect(changeLanguage).toHaveBeenCalledTimes(3);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      attempts: 3,
      language: 'cs',
      reason: 'rejected',
    });
  });
});
