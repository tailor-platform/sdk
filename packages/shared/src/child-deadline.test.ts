import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { startWithDeadline } from "./child-deadline";
import type { ChildProcess } from "node:child_process";

function fakeChild() {
  return Object.assign(new EventEmitter(), { kill: vi.fn(() => true) }) as EventEmitter &
    ChildProcess & { kill: ReturnType<typeof vi.fn> };
}

describe("startWithDeadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("sends SIGKILL to a child still running 2 seconds after its signal aborts", () => {
    const caller = new AbortController();
    const { child } = startWithDeadline(fakeChild, { signal: caller.signal, timeoutMs: 60_000 });

    caller.abort();
    vi.advanceTimersByTime(1999);
    const killedBeforeGrace = child.kill.mock.calls.length;
    vi.advanceTimersByTime(1);
    child.emit("exit", null, "SIGKILL");

    expect([killedBeforeGrace, child.kill.mock.calls]).toEqual([0, [["SIGKILL"]]]);
  });

  test.each([
    { when: "exits within 2 seconds of its signal aborting", exitFirst: false },
    { when: "has exited before its signal aborts", exitFirst: true },
  ])("sends no SIGKILL to a child that $when", ({ exitFirst }) => {
    const caller = new AbortController();
    const { child } = startWithDeadline(fakeChild, { signal: caller.signal, timeoutMs: 60_000 });

    if (exitFirst) child.emit("exit", 0, null);
    caller.abort();
    if (!exitFirst) child.emit("exit", null, "SIGTERM");
    vi.advanceTimersByTime(2000);

    expect(child.kill).not.toHaveBeenCalled();
  });

  test("sends SIGKILL to the children still running when the process exits, and leaves no exit listener once they have exited", () => {
    const listenersBefore = process.listeners("exit");
    const addedListeners = () =>
      process.listeners("exit").filter((listener) => !listenersBefore.includes(listener));
    const exited = startWithDeadline(fakeChild, { timeoutMs: 60_000 }).child;
    const afterFirstStart = addedListeners().length;
    const running = startWithDeadline(fakeChild, { timeoutMs: 60_000 }).child;
    const afterSecondStart = addedListeners().length;

    exited.emit("exit", 0, null);
    for (const listener of addedListeners()) listener(0);
    running.emit("exit", null, "SIGKILL");

    expect([
      afterFirstStart,
      afterSecondStart,
      exited.kill.mock.calls,
      running.kill.mock.calls,
      process.listeners("exit"),
    ]).toEqual([1, 1, [], [["SIGKILL"]], listenersBefore]);
  });
});
