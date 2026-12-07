import * as fs from "node:fs";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { beforeEach, describe, expect, test } from "vitest";
import { createSelectionStore } from "./selection-store";

let project: string;

beforeEach(() => {
  project = tempDirForTest("tailor-studio-store-");
});

describe("createSelectionStore", () => {
  test("has nothing remembered in a project it has never saved to", () => {
    expect(createSelectionStore(project).load()).toBeUndefined();
  });

  test("gives a new store the profile an earlier one saved for the same project", () => {
    createSelectionStore(project).save("dev-example");
    expect(createSelectionStore(project).load()).toBe("dev-example");
  });

  test("forgets the profile after the selection is cleared", () => {
    const store = createSelectionStore(project);
    store.save("dev-example");
    store.save(null);
    expect(store.load()).toBeUndefined();
  });

  test("keeps the projects apart", () => {
    const other = tempDirForTest("tailor-studio-store-");
    createSelectionStore(project).save("test");
    expect(createSelectionStore(other).load()).toBeUndefined();
  });

  test("treats a corrupt file as nothing remembered", () => {
    const file = path.join(project, "node_modules", ".cache", "tailor-studio", "selection.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{not json");
    expect(createSelectionStore(project).load()).toBeUndefined();
  });
});
