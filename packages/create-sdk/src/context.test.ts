import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const logError = vi.hoisted(() => vi.fn<(msg: string) => void>());
vi.mock("@clack/prompts", () => {
  return {
    cancel: vi.fn(),
    isCancel: vi.fn(() => false),
    log: { error: logError, info: vi.fn() },
    text: vi.fn(() => {
      throw new Error("text prompt must not be shown");
    }),
    select: vi.fn(() => {
      throw new Error("select prompt must not be shown");
    }),
  };
});

const { collectContext } = await import("./context");

class ExitError extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

const projectName = "ctx-test-nonexistent";

describe("collectContext", () => {
  beforeEach(() => {
    logError.mockClear();
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new ExitError(code === undefined || code === null ? undefined : Number(code));
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("uses the given name and template without prompting when non-interactive", async () => {
    const ctx = await collectContext(
      { name: projectName, template: "hello-world" },
      { interactive: false },
    );
    expect(ctx.projectName).toBe(projectName);
    expect(ctx.templateName).toBe("hello-world");
  });

  test("exits with an explanatory error instead of prompting for the template when non-interactive", async () => {
    await expect(collectContext({ name: projectName }, { interactive: false })).rejects.toEqual(
      new ExitError(1),
    );
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls[0]?.[0]).toContain("template");
    expect(logError.mock.calls[0]?.[0]).toContain("not interactive");
    expect(logError.mock.calls[0]?.[0]).toContain("--template");
  });

  test("exits with an explanatory error instead of prompting for the name when non-interactive", async () => {
    await expect(collectContext({}, { interactive: false })).rejects.toEqual(new ExitError(1));
    expect(logError.mock.calls[0]?.[0]).toContain("project name and template");
  });

  test("rejects an unknown template and hints at `--`", async () => {
    await expect(
      collectContext({ name: projectName, template: "no-such-template" }, { interactive: false }),
    ).rejects.toEqual(new ExitError(1));
    expect(logError.mock.calls[0]?.[0]).toContain('Template "no-such-template" is not available');
    expect(logError.mock.calls[0]?.[0]).toContain("`--`");
  });

  test("defaults to process.stdin.isTTY when env is omitted", async () => {
    const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      await expect(collectContext({ name: projectName })).rejects.toEqual(new ExitError(1));
      expect(logError.mock.calls[0]?.[0]).toContain("it as an argument");
    } finally {
      if (original) Object.defineProperty(process.stdin, "isTTY", original);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });
});
