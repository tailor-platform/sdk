import { Code, ConnectError } from "@connectrpc/connect";
import { describe, expect, test, vi } from "vitest";
import { freezeDate, neverAnswers } from "#/cli/test-helpers/deadline-read";
import { MAX_DEADLINE_DELAY_MS, readWithinDeadline } from "./read-within-deadline";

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

  test("runs a read whose deadline is as far away as a timer can count", async () => {
    freezeDate();

    const outcome = await readWithinDeadline(
      Date.now() + MAX_DEADLINE_DELAY_MS,
      async () => "value",
    );

    expect(outcome).toEqual({ timedOut: false, value: "value" });
  });

  test("refuses a deadline further away than a timer can count, without running the read", async () => {
    freezeDate();
    const read = vi.fn(async () => "value");

    const outcome = readWithinDeadline(Date.now() + MAX_DEADLINE_DELAY_MS + 1, read);

    await expect(outcome).rejects.toThrow("more than 2147483647 ms");
    expect(read).not.toHaveBeenCalled();
  });
});
