import { afterEach, describe, expect, test, vi } from "vitest";

const analyzeInChildProcess = vi.hoisted(() => vi.fn(() => new Promise<never>(() => {})));
vi.mock("./fresh-analysis", () => ({ analyzeInChildProcess }));

describe("Studio entry", () => {
  afterEach(() => {
    analyzeInChildProcess.mockClear();
    vi.resetModules();
  });

  test("starts analyzing when the entry is loaded", async () => {
    await import("./ui");
    expect(analyzeInChildProcess).toHaveBeenCalledTimes(1);
  });

  test("importing the serve command does not start an analysis", async () => {
    await import("./serve");
    expect(analyzeInChildProcess).not.toHaveBeenCalled();
  });
});
