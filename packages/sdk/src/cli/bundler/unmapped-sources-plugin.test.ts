import { expect, test } from "vitest";
import { createUnmappedSourcesPlugin } from "./unmapped-sources-plugin";

test("matches a module ID that separates directories with backslashes", () => {
  const { transform } = createUnmappedSourcesPlugin(["C:/app/generated/db.ts"]);

  expect(transform("code", "C:\\app\\generated\\db.ts")).toMatchObject({
    code: "code",
    map: { mappings: "" },
  });
});
