import { describe, expect, test } from "vitest";
import { AIGatewaySchema } from "./schema";

describe("AIGatewaySchema", () => {
  test.each([
    [
      { name: "a".repeat(31) },
      {
        path: ["name"],
        message:
          "must be 3-30 lowercase letters, digits, or hyphens, starting and ending with a letter or digit",
      },
    ],
    [
      { name: "my-gateway", authNamespace: "Corp_Auth" },
      {
        path: ["authNamespace"],
        message:
          "must be 3-63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit",
      },
    ],
  ])("rejects %o", (gateway, issue) => {
    expect(
      AIGatewaySchema.safeParse(gateway).error?.issues.map(({ path, message }) => ({
        path,
        message,
      })),
    ).toEqual([issue]);
  });
});
