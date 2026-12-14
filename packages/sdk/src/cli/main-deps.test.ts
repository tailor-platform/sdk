import { runMain, type DepsOf } from "@politty/zod";
import { expect, expectTypeOf, test, vi } from "vitest";
import { type CliDeps, defaultCliDeps } from "./platform/deps";
import type { mainCommand as MainCommand } from "./main";

vi.mock("@politty/zod", async () => {
  const actual = await vi.importActual("@politty/zod");
  return { ...actual, runMain: vi.fn() };
});

test("runs the command tree with the default CLI deps", async () => {
  const { mainCommand } = await import("./main");

  expect(runMain).toHaveBeenCalledWith(
    mainCommand,
    expect.objectContaining({ deps: defaultCliDeps }),
  );
});

test("keeps the CLI deps type on the command tree", () => {
  expectTypeOf<DepsOf<typeof MainCommand>>().toEqualTypeOf<CliDeps>();
});
