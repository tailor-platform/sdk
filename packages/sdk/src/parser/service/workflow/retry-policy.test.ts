import { describe, expect, test } from "vitest";
import { retryPolicyMessage } from "./retry-policy";

describe("retryPolicyMessage", () => {
  test("sends backoffs as seconds and nanoseconds", () => {
    expect(
      retryPolicyMessage({
        maxRetries: 3,
        initialBackoff: "1500ms",
        maxBackoff: "2m",
        backoffMultiplier: 2,
      }),
    ).toEqual({
      maxRetries: 3,
      initialBackoff: { seconds: 1n, nanos: 500_000_000 },
      maxBackoff: { seconds: 120n, nanos: 0 },
      backoffMultiplier: 2,
    });
  });
});
