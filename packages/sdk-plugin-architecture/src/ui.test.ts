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

  test("the Data flow entry shares the Architecture entry's analysis", async () => {
    const [architecture, dataFlow] = await Promise.all([import("./ui"), import("./data-flow-ui")]);
    expect(typeof architecture.default).toBe("function");
    expect(typeof dataFlow.default).toBe("function");
    expect(dataFlow.default).not.toBe(architecture.default);
    expect(analyzeInChildProcess).toHaveBeenCalledTimes(1);
  });

  test("importing the serve command does not start an analysis", async () => {
    await import("./serve");
    expect(analyzeInChildProcess).not.toHaveBeenCalled();
  });
});
