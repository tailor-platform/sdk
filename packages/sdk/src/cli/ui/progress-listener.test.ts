import { describe, expect, test, vi } from "vitest";
import { logger } from "./logger";
import { guardProgressListener } from "./progress-listener";

describe("guardProgressListener", () => {
  test("warns once about a listener that throws and keeps calling it", () => {
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const events: number[] = [];
    const listener = guardProgressListener((event: number) => {
      events.push(event);
      throw new Error(`failed on ${event}`);
    });

    listener(1);
    listener(2);

    expect(events).toEqual([1, 2]);
    expect(warn.mock.calls).toEqual([["A progress listener failed: failed on 1"]]);
  });

  test("warns about a promise the listener returns that rejects", async () => {
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    // oxlint-disable-next-line typescript/no-misused-promises -- an async listener type-checks against onProgress, which is what this pins
    const listener = guardProgressListener(async (_event: number) => {
      throw new Error("rejected");
    });

    listener(1);

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith("A progress listener failed: rejected");
    });
  });
});
