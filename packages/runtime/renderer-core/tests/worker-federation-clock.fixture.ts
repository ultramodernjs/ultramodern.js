/** Keep I/O real, but let each test choose when its request lease expires. */
export function useDeadlineClock() {
  rstest.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'performance'],
  });
}
