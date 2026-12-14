import { describe, expect, test, vi } from "vitest";
import { initOperatorClient } from "./client";
import { cliDeps, defaultCliDeps } from "./deps";

const client = vi.hoisted(() => ({}));

vi.mock("./client", () => ({ initOperatorClient: vi.fn(async () => client) }));

describe("cliDeps", () => {
  test("fails when the command was run without deps", () => {
    expect(() => cliDeps({})).toThrow(
      "The command was run without CLI deps; pass `deps` to runMain or runCommand.",
    );
  });
});

describe("defaultCliDeps", () => {
  test("creates the client with the real factory", async () => {
    const options = { createsPlannedResources: true };

    await expect(defaultCliDeps.initOperatorClient("token", undefined, options)).resolves.toBe(
      client,
    );
    expect(initOperatorClient).toHaveBeenCalledWith("token", undefined, options);
  });
});
