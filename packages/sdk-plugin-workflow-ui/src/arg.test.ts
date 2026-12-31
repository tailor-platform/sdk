import { describe, expect, test } from "vitest";
import { parseJobArg } from "./arg";

describe("parseJobArg", () => {
  test.each([
    ['{ "a": 1 }', { a: 1 }],
    ["null", null],
  ])("reads %s", (text, value) => {
    expect(parseJobArg(text)).toEqual({ ok: true, value });
  });

  test("passes no argument when the text is blank", () => {
    expect(parseJobArg(" \n")).toEqual({ ok: true, value: undefined });
  });

  test.each(["[1]", "1", '"a"', "true"])("refuses %s, which is not an object or null", (text) => {
    expect(parseJobArg(text)).toEqual({
      ok: false,
      message: "The argument must be a JSON object or null.",
    });
  });

  test("says why text that is not JSON cannot be read", () => {
    expect(parseJobArg("{ a: 1 }")).toMatchObject({
      ok: false,
      message: expect.stringContaining("not valid JSON"),
    });
  });
});
