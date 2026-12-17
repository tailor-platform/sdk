import * as c from "@toiroakr/chisel/full";
import { expect, test } from "vitest";
import { classifyOwnership, classifyOwnershipImplementation } from "./ownership-decision";

test("the ownership model keeps every invariant for every input", () => {
  expect(c.verify(classifyOwnershipImplementation).status).toBe("verified");
});

test("an application without an id taking over a resource with an app id is caught", () => {
  const broken = c.implement(classifyOwnership, {
    cases: {
      desired: c.model("desired", (i) => ({
        result: c.cond(
          [
            [i.labelled.$eq(false), "unmanaged" as const],
            [c.and(i.owner.$eq("application"), i.appId.$ne("absent")), "own" as const],
          ],
          "unmanaged" as const,
        ),
        effects: [],
      })),
      remaining: c.model("remaining", () => ({ result: "untouched" as const, effects: [] })),
    },
    controls: {},
  });
  expect(c.verify(broken).status).toBe("refuted");
});
