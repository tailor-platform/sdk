const DEFAULT_INTERVAL_MS = 100;
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Read `CHOKIDAR_USEPOLLING` and `CHOKIDAR_INTERVAL` the way chokidar did, for users who set them
 * to see saves on a file system that sends no change notifications.
 * @param env - Environment variables
 * @returns Value for zygiella's `rescanInterval`; 0 when polling is not asked for
 */
export function rescanIntervalFromEnv(env: Record<string, string | undefined>): number {
  const usePolling = env.CHOKIDAR_USEPOLLING?.toLowerCase();
  if (!usePolling || usePolling === "false" || usePolling === "0") return 0;
  const interval = Number.parseInt(env.CHOKIDAR_INTERVAL ?? "", 10);
  return interval > 0 && interval <= MAX_TIMER_MS ? interval : DEFAULT_INTERVAL_MS;
}

const LIMIT_CODES = new Set(["EMFILE", "ENOSPC"]);

/**
 * Report a watch-limit failure only once: zygiella hits the limit again on every rescan.
 * @param report - Called with each failure worth showing
 * @returns Listener for the watcher's `error` event
 */
export function reportOncePerLimit(report: (error: unknown) => void): (error: unknown) => void {
  const reported = new Set<string>();
  return (error) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== undefined && LIMIT_CODES.has(code)) {
      if (reported.has(code)) return;
      reported.add(code);
    }
    report(error);
  };
}
