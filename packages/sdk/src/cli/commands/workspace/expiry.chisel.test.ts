import * as c from "@toiroakr/chisel/full";
import { expect, test } from "vitest";
import { readWorkspaceExpiry } from "./expiry";
import { readWorkspaceExpiryExamples } from "./test-helpers/expiry.chisel";

test("readWorkspaceExpiry answers as every example row says", async () => {
  const outcome = await c.test(readWorkspaceExpiryExamples, (input) => ({
    result: readWorkspaceExpiry(input.labels === "absent" ? undefined : input.values, input.now),
    effects: [],
  }));

  expect(outcome).toStrictEqual({ failures: [], skipped: [] });
});
