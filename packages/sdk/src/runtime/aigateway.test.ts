/**
 * Tests for `@tailor-platform/sdk/runtime/aigateway` typed wrappers.
 */
import { aroundEach, describe, expect, expectTypeOf, test } from "vitest";
import { aigateway, type GetAIGatewayResult } from "#/runtime/aigateway";
import { injectMocks, mockAigateway } from "#/vitest/mock";

describe("@tailor-platform/sdk/runtime/aigateway", () => {
  aroundEach(async (runTest) => {
    using _mocks = injectMocks(globalThis);
    await runTest();
  });

  test("get forwards to global and returns Promise<{ url: string }>", async () => {
    using ag = mockAigateway();
    ag.setUrls({ "my-aigateway": "https://my-aigateway.example.com" });

    const result = aigateway.get("my-aigateway");

    expectTypeOf(result).toEqualTypeOf<Promise<GetAIGatewayResult>>();
    await expect(result).resolves.toEqual({ url: "https://my-aigateway.example.com" });
    expect(ag.calls).toEqual([{ name: "my-aigateway" }]);
  });

  test("get rejects for an unregistered gateway", async () => {
    using _ag = mockAigateway();
    await expect(aigateway.get("missing")).rejects.toThrow(/missing/);
  });

  test("get rejects for an unregistered gateway named like an Object.prototype member", async () => {
    using _ag = mockAigateway();
    await expect(aigateway.get("toString")).rejects.toThrow(/toString/);
  });
});
