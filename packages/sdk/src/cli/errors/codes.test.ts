import { describe, expect, test } from "vitest";
import {
  cliErrorCodes,
  type CLIErrorCodeEntry,
  removedCliErrorCodes,
  type RemovedCLIErrorCodeEntry,
} from "./codes";

const registries = { cliErrorCodes, removedCliErrorCodes };

describe("error code registry", () => {
  test.each(Object.entries(registries))(
    "%s lists codes sorted and in UPPER_SNAKE_CASE",
    (_, codes) => {
      const keys = Object.keys(codes);
      expect(keys).toEqual(keys.toSorted());
      for (const key of keys) expect(key).toMatch(/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/);
    },
  );

  test("never lists a code as both reported and removed", () => {
    const removed = new Set(Object.keys(removedCliErrorCodes));
    expect(Object.keys(cliErrorCodes).filter((code) => removed.has(code))).toEqual([]);
  });

  test.each(Object.entries(registries))(
    "%s describes each code in one line ending with a period",
    (_, codes) => {
      const entries = Object.entries<CLIErrorCodeEntry | RemovedCLIErrorCodeEntry>(codes);
      const malformed = entries.filter(([, entry]) => !/^[^\n]+\.$/.test(entry.description));
      expect(malformed.map(([code]) => code)).toEqual([]);
    },
  );
});
