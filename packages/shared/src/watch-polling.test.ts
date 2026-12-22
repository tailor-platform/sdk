import { describe, expect, test, vi } from "vitest";
import { reportOncePerLimit, rescanIntervalFromEnv } from "./watch-polling";

describe("rescanIntervalFromEnv", () => {
  test.each([undefined, "", "false", "FALSE", "0"])(
    "does not rescan when CHOKIDAR_USEPOLLING is %j",
    (usePolling) => {
      expect(
        rescanIntervalFromEnv({ CHOKIDAR_USEPOLLING: usePolling, CHOKIDAR_INTERVAL: "500" }),
      ).toBe(0);
    },
  );

  test.each(["true", "TRUE", "1", "yes"])(
    "rescans every 100 ms when CHOKIDAR_USEPOLLING is %j",
    (usePolling) => {
      expect(rescanIntervalFromEnv({ CHOKIDAR_USEPOLLING: usePolling })).toBe(100);
    },
  );

  test("rescans every CHOKIDAR_INTERVAL ms", () => {
    expect(rescanIntervalFromEnv({ CHOKIDAR_USEPOLLING: "1", CHOKIDAR_INTERVAL: "500" })).toBe(500);
  });

  test.each(["", "abc", "0", "-1", "3000000000"])(
    "falls back to 100 ms when CHOKIDAR_INTERVAL is %j",
    (interval) => {
      expect(rescanIntervalFromEnv({ CHOKIDAR_USEPOLLING: "1", CHOKIDAR_INTERVAL: interval })).toBe(
        100,
      );
    },
  );
});

describe("reportOncePerLimit", () => {
  const failure = (code: string) => Object.assign(new Error(code), { code });

  test.each(["ENOSPC", "EMFILE"])("reports %s only the first time", (code) => {
    const report = vi.fn();
    const onError = reportOncePerLimit(report);

    onError(failure(code));
    onError(failure(code));

    expect(report).toHaveBeenCalledTimes(1);
  });

  test("reports every other failure", () => {
    const report = vi.fn();
    const onError = reportOncePerLimit(report);

    onError(failure("EIO"));
    onError(failure("EIO"));

    expect(report).toHaveBeenCalledTimes(2);
  });
});
