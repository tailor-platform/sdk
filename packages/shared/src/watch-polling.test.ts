import { describe, expect, test } from "vitest";
import { rescanIntervalFromEnv } from "./watch-polling";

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
