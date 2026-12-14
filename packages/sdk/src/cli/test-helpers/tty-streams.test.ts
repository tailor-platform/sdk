import { describe, expect, test } from "vitest";
import { ttyStreams } from "./tty-streams";

describe("ttyStreams", () => {
  test("sets the given streams' isTTY until disposed, then restores both", () => {
    const before = [process.stdin.isTTY, process.stdout.isTTY];

    {
      using _tty = ttyStreams({ stdin: false, stdout: true });
      expect([process.stdin.isTTY, process.stdout.isTTY]).toEqual([false, true]);
    }

    expect([process.stdin.isTTY, process.stdout.isTTY]).toEqual(before);
  });

  test("leaves a stream it is not given as it was", () => {
    {
      using _outer = ttyStreams({ stdout: true });
      using _inner = ttyStreams({ stdin: false });
      expect(process.stdout.isTTY).toBe(true);
    }
  });
});
