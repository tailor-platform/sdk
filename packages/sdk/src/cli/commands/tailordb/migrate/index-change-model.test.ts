import { check, examples, spec, verify } from "@toiroakr/chisel/full";
import { describe, expect, test } from "vitest";
import { evaluateIndexChange, indexChange, indexChangeRules } from "./index-change-model";

describe("index change rules", () => {
  test("chisel reads every branch and every way of the rules, and settles each", async () => {
    const report = await check(
      spec(indexChange.name, {
        implementation: indexChangeRules,
        examples: examples(indexChange, {}),
      }),
    );
    expect(report.modelIssues).toEqual([]);
    expect(report.measures.arms.status).toBe("complete");
    expect(report.measures.rules.status).toBe("complete");
    const rules = report.measures.rules.status === "complete" ? report.measures.rules.rules : [];
    expect(rules.filter((rule) => rule.status === "undecided")).toEqual([]);
  }, 60_000);

  test("the verdict and the guarantee are proved for every input", () => {
    expect(verify(indexChangeRules).status).toBe("verified");
  }, 60_000);

  test("withholds an added unique index and keeps the previous definition of a modified one", () => {
    expect(evaluateIndexChange(undefined, { fields: ["a"], unique: true })).toStrictEqual({
      breaks: "uniqueAdded",
      relax: "withhold",
    });
    expect(
      evaluateIndexChange(
        { fields: ["a", "b"], unique: true },
        { fields: ["b", "a"], unique: true },
      ),
    ).toStrictEqual({ breaks: "none", relax: "target" });
    expect(
      evaluateIndexChange({ fields: ["a"], unique: true }, { fields: ["a", "b"], unique: true }),
    ).toStrictEqual({ breaks: "uniqueFieldsChanged", relax: "previous" });
  });
});
