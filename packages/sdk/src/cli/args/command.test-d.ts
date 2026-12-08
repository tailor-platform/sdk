import { describe, expectTypeOf, test } from "vitest";
import { z } from "zod";
import { defineAppCommand, definePublicAppCommand } from "./command";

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
});
