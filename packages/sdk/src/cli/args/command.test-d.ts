import { runCommand, type Deps } from "@politty/zod";
import { assertType, describe, expectTypeOf, test } from "vitest";
import { z } from "zod";
import { defineAppCommand, definePublicAppCommand } from "./command";
import type { CliDeps } from "#/cli/platform/deps";

const ownArgs = z.strictObject({ name: z.string() });

describe("defineAppCommand", () => {
  test("leaves --json out of run's arguments, so commands read logger.jsonMode", () => {
    defineAppCommand({
      name: "probe",
      args: ownArgs,
      run: (args) => {
        expectTypeOf(args.verbose).toEqualTypeOf<boolean>();
        // @ts-expect-error -- JSON mode is read from logger.jsonMode
        void args.json;
      },
    });
  });

  test("types args.$deps as the CLI deps", () => {
    defineAppCommand({
      name: "probe",
      args: z.strictObject({}),
      run: (args) => {
        expectTypeOf(args.$deps).toEqualTypeOf<CliDeps | undefined>();
      },
    });
  });

  test("checks the deps a test passes to runCommand", () => {
    const command = defineAppCommand({ name: "probe", args: z.strictObject({}), run: () => {} });

    // @ts-expect-error Deps without the CLI deps members
    assertType(runCommand(command, [], { deps: {} }));
  });
});

describe("definePublicAppCommand", () => {
  test("keeps --json in run's arguments for CLI plugins", () => {
    definePublicAppCommand({
      name: "probe",
      args: ownArgs,
      run: (args) => {
        expectTypeOf(args.json).toEqualTypeOf<boolean>();
      },
    });
  });

  test("leaves args.$deps to the plugin's own deps", () => {
    definePublicAppCommand({
      name: "probe",
      args: z.strictObject({}),
      run: (args) => {
        expectTypeOf(args.$deps).toEqualTypeOf<Deps | undefined>();
      },
    });
  });
});
