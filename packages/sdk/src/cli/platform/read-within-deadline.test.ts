import { Code, ConnectError } from "@connectrpc/connect";
import { describe, expect, test, vi } from "vitest";
import { freezeDate, neverAnswers } from "#/cli/test-helpers/deadline-read";
import { readWithinDeadline } from "./read-within-deadline";

describe("readWithinDeadline", () => {
  test("reports a read its signal aborted as timed out, even before the clock reaches the deadline", async () => {
    freezeDate();

    const outcome = await readWithinDeadline(Date.now() + 20, neverAnswers);

    expect(outcome).toEqual({ timedOut: true });
  });

  test("times out a deadline that has already passed without running the read", async () => {
    freezeDate();
    const read = vi.fn(async () => "value");

    const outcome = await readWithinDeadline(Date.now(), read);

    expect(outcome).toEqual({ timedOut: true });
    expect(read).not.toHaveBeenCalled();
  });

  test("rethrows a read's own failure even when the clock passed the deadline", async () => {
    freezeDate();
    const denied = new ConnectError("denied", Code.PermissionDenied);

    const outcome = readWithinDeadline(Date.now() + 1000, async () => {
      vi.setSystemTime(Date.now() + 2000);
      throw denied;
    });

    await expect(outcome).rejects.toBe(denied);
  });

  test("does not abort a read at once when the deadline is further away than a timer can count", async () => {
    const outcome = await readWithinDeadline(
      Date.now() + 2_147_483_647 + 60_000,
      async (signal) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return signal?.aborted;
      },
    );

    expect(outcome).toEqual({ timedOut: false, value: false });
  });
});
