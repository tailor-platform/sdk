import { describe, expect, test, vi } from "vitest";
import { logger } from "./logger";
import { guardProgressListener } from "./progress-listener";

describe("guardProgressListener", () => {
  test("hands the listener a copy of each event, warns once about a listener that throws, and keeps calling it", () => {
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const counts: number[] = [];
    const listener = guardProgressListener((event: { step: { count: number } }) => {
      const { count } = event.step;
      counts.push(count);
      event.step.count = -1;
      throw new Error(`failed on ${count}`);
    });
    const first = { step: { count: 1 } };

    listener(first);
    listener({ step: { count: 2 } });

    expect(first).toEqual({ step: { count: 1 } });
    expect(counts).toEqual([1, 2]);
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
