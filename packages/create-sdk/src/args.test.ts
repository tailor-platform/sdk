import { defineCommand, runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { createSdkArgs } from "./args";

const parse = async (argv: string[]) => {
  let parsed: { name?: string; template?: string } | undefined;
  const warn = vi.fn();
  const cmd = defineCommand({
    name: "create-sdk",
    args: createSdkArgs,
    run(args) {
      parsed = { name: args.name, template: args.template };
    },
  });
  const result = await runCommand(cmd, argv, {
    logger: { log: vi.fn(), error: vi.fn(), warn },
  });
  return { result, parsed, warn };
};

describe("create-sdk args", () => {
  test("accepts --template", async () => {
    const { parsed, warn } = await parse(["my-app", "--template", "hello-world"]);
    expect(parsed).toEqual({ name: "my-app", template: "hello-world" });
    expect(warn).not.toHaveBeenCalled();
  });

  // `npm create @tailor-platform/sdk my-app --template hello-world` (without `--`):
  // npm consumes `--template` and forwards `my-app hello-world`.
  test("accepts the template as the second positional argument", async () => {
    const { result, parsed, warn } = await parse(["my-app", "hello-world"]);
    expect(result.success).toBe(true);
    expect(parsed).toEqual({ name: "my-app", template: "hello-world" });
    expect(warn).not.toHaveBeenCalled();
  });

  test("leaves template unset when only the name is given", async () => {
    const { parsed } = await parse(["my-app"]);
    expect(parsed).toEqual({ name: "my-app", template: undefined });
  });
});
