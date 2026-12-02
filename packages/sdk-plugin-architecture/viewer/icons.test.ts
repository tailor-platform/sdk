import { describe, expect, test } from "vitest";
import { KIND_STYLE, styleOf } from "./icons";
import type { CardKind } from "./model";
import type { NodeKind } from "@tailor-platform/sdk/cli";

describe("KIND_STYLE", () => {
  test("every card kind has an icon, a color variable and a label", () => {
    for (const kind of [
      "staticWebsite",
      "application",
      "aiGateway",
      "auth",
      "idp",
      "resolverNamespace",
      "executor",
      "workflow",
      "tailordb",
      "secretVault",
    ] as const) {
      expect(KIND_STYLE[kind].icon).toMatch(/^<svg/);
      expect(KIND_STYLE[kind].colorVar).toMatch(/^--kind-/);
      expect(KIND_STYLE[kind].label).not.toBe("");
    }
  });

  test("color variables are all distinct", () => {
    const vars = Object.values(KIND_STYLE).map((s) => s.colorVar);
    expect(new Set(vars).size).toBe(vars.length);
  });
});

describe("styleOf", () => {
  test.each<[NodeKind, CardKind]>([
    ["tailordbType", "tailordb"],
    ["resolver", "resolverNamespace"],
    ["workflowJob", "workflow"],
    ["secret", "secretVault"],
    ["authHook", "auth"],
    ["oauth2Client", "auth"],
    ["machineUser", "auth"],
    ["executor", "executor"],
  ])("%s uses the style of %s", (kind, owner) => {
    expect(styleOf(kind)).toBe(KIND_STYLE[owner]);
  });
});
