import { describe, expect, test, vi } from "vitest";
import { promptAppIdMove } from "./app-id-move-prompt";
import type * as LoggerModule from "#/cli/ui/logger";

vi.mock("#/cli/ui/prompt", () => ({
  canPrompt: () => true,
  prompt: { confirm: vi.fn() },
}));

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
}));

import { prompt } from "#/cli/ui/prompt";

const move = { from: "apps/old/tailor.config.ts", to: "apps/new/tailor.config.ts" };

describe("promptAppIdMove", () => {
  test("warns that the recorded config is gone, then asks whether it moved", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(true);

    await promptAppIdMove(move);

    expect(logger.warn).toHaveBeenCalledWith(
      ".github/tailor.lock records an app id for apps/old/tailor.config.ts, which no longer " +
        "exists, and apps/new/tailor.config.ts has none.",
    );
    expect(prompt.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          "apps/old/tailor.config.ts moved to apps/new/tailor.config.ts",
        ),
        default: false,
      }),
    );
    expect(vi.mocked(logger.warn).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(prompt.confirm).mock.invocationCallOrder[0] ?? 0,
    );
  });

  test.each([true, false])("returns the answer %s", async (answer) => {
    vi.mocked(prompt.confirm).mockResolvedValue(answer);

    await expect(promptAppIdMove(move)).resolves.toBe(answer);
  });
});
