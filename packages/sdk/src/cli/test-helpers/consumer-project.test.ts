import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { describe, expect, test } from "vitest";
import { importBundleMain } from "./consumer-project";

describe("importBundleMain", () => {
  test("imports the bundle without Vitest's transform, whose disk cache would keep every one-off bundle", async () => {
    using tmp = tempDir("sdk-import-bundle-main-");
    const main = await importBundleMain({
      dir: tmp.dir,
      code: "export const main = () => typeof import.meta.env;",
    });

    expect(await main(undefined)).toBe("undefined");
  });
});
