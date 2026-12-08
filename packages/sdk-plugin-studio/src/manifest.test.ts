import { describe, expect, test } from "vitest";
import { parseUiManifests } from "./manifest";

describe("parseUiManifests", () => {
  test("accepts a module plugin", () => {
    expect(
      parseUiManifests({ id: "tailordb-erd", title: "ERD", kind: "module", entry: "./dist/ui.js" }),
    ).toEqual([{ id: "tailordb-erd", title: "ERD", kind: "module", entry: "./dist/ui.js" }]);
  });

  test("accepts several tabs from one plugin, in declared order", () => {
    const tabs = [
      { id: "overview", title: "Overview", kind: "module", entry: "./dist/overview.js" },
      { id: "details", title: "Details", kind: "module", entry: "./dist/details.js" },
    ];
    expect(parseUiManifests(tabs)).toEqual(tabs);
  });

  test("rejects two tabs with the same id", () => {
    const tab = { id: "same", title: "Same", kind: "module", entry: "./dist/ui.js" };
    expect(() => parseUiManifests([tab, tab])).toThrow(/own id/);
  });

  test("rejects a process plugin inside an array", () => {
    expect(() =>
      parseUiManifests([{ id: "foo", title: "Foo", kind: "process", command: "tailor-foo" }]),
    ).toThrow(/kind "process" is not supported/);
  });

  test("rejects a process plugin as not supported yet", () => {
    expect(() =>
      parseUiManifests({ id: "foo", title: "Foo", kind: "process", command: "tailor-foo" }),
    ).toThrow(/kind "process" is not supported/);
  });

  test.each(["", "Has Space", "../up", "a/b", "api", "plugins", "assets"])(
    "rejects the id %j",
    (id) => {
      expect(() => parseUiManifests({ id, title: "X", kind: "module", entry: "./x.js" })).toThrow(
        /id/,
      );
    },
  );

  test("rejects a module plugin without entry", () => {
    expect(() => parseUiManifests({ id: "foo", title: "Foo", kind: "module" })).toThrow(/entry/);
  });
});
