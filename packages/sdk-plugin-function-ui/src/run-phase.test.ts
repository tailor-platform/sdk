import { describe, expect, test } from "vitest";
import { advancePhase, type RunFlags } from "./run-phase";

const idle = (): RunFlags => ({ armed: false, queued: false, inRun: false });

describe("advancePhase", () => {
  test.each([
    ["scheduled", idle(), { armed: true, queued: false, inRun: false }],
    [
      "queued",
      { armed: true, queued: false, inRun: true },
      { armed: false, queued: true, inRun: true },
    ],
    [
      "started",
      { armed: true, queued: true, inRun: false },
      { armed: false, queued: false, inRun: true },
    ],
    [
      "finished",
      { armed: false, queued: true, inRun: true },
      { armed: false, queued: true, inRun: false },
    ],
    [
      "failed",
      { armed: false, queued: false, inRun: true },
      { armed: false, queued: false, inRun: false },
    ],
  ] as const)("on %s", (type, before, after) => {
    const flags: RunFlags = { ...before };

    advancePhase(flags, type);

    expect(flags).toEqual(after);
  });

  test("leaves the flags alone for an event that is not about a run", () => {
    const flags: RunFlags = { armed: true, queued: false, inRun: true };

    advancePhase(flags, "ready");

    expect(flags).toEqual({ armed: true, queued: false, inRun: true });
  });
});
